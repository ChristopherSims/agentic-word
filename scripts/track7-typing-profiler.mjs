/**
 * Track-7 typing hot-path CPU profiler (independent evidence harness).
 *
 * Launches the current prebuilt app (`out/main/index.js`) in a fully isolated
 * profile (fresh LEXICON_USER_DATA_DIR + temp fixture dir), loads a large
 * document, samples the renderer with the CDP Profiler while typing a real
 * keystroke burst, and attributes self time per function so the next dominant
 * cost can be identified from measured data rather than guesses.
 *
 * Usage:
 *   node scripts/track7-typing-profiler.mjs [--keys 120] [--delay 70]
 *                                           [--out tmp/typing-latency/track7-profile.json]
 *
 * Never touches the real user profile, printers, or AI providers.
 */

import { _electron as electron } from 'playwright-core'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function argValue(name) {
  const idx = process.argv.indexOf(name)
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null
}
const KEYS = Number(argValue('--keys') ?? 120)
const DELAY = Number(argValue('--delay') ?? 70)
const TIMEOUT = 180_000
const OUT = argValue('--out') ?? join('tmp', 'typing-latency', `track7-profile-${Date.now()}.json`)

function aggregate(profile) {
  const nodes = new Map()
  for (const node of profile.nodes) {
    nodes.set(node.id, {
      functionName: node.callFrame.functionName || '(anonymous)',
      url: node.callFrame.url.replace(/^.*\//, ''),
      line: node.callFrame.lineNumber,
      self: 0,
      total: 0
    })
  }
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  const totalById = new Map()
  for (let i = 0; i < samples.length; i++) {
    const hit = nodes.get(samples[i])
    if (hit) hit.self += deltas[i] ?? 0
    // Attribute total time up the stack via parent links
  }
  // Compute totals from the tree structure
  const childrenOf = new Map()
  for (const node of profile.nodes) childrenOf.set(node.id, node.children ?? [])
  const computeTotal = (id) => {
    if (totalById.has(id)) return totalById.get(id)
    let total = 0
    for (let i = 0; i < samples.length; i++) if (samples[i] === id) total += deltas[i] ?? 0
    for (const child of childrenOf.get(id) ?? []) total += computeTotal(child)
    totalById.set(id, total)
    return total
  }
  for (const node of profile.nodes) {
    const agg = nodes.get(node.id)
    if (agg) agg.total = computeTotal(node.id)
  }
  const rows = [...nodes.values()]
  const bySelf = [...rows].sort((a, b) => b.self - a.self).slice(0, 40)
    .map((r) => ({ fn: r.functionName, file: `${r.url}:${r.line}`, selfMs: Math.round(r.self / 100) / 10 }))
  // Merge by function+file for a coarse bucket view
  const buckets = new Map()
  for (const r of rows) {
    const key = `${r.functionName} @ ${r.url}`
    const bucket = buckets.get(key) ?? { fn: r.functionName, file: r.url, selfUs: 0, totalUs: 0 }
    bucket.selfUs += r.self
    bucket.totalUs += r.total
    buckets.set(key, bucket)
  }
  const byBucketTotal = [...buckets.values()].sort((a, b) => b.totalUs - a.totalUs).slice(0, 40)
    .map((b) => ({ fn: b.fn, file: b.file, totalMs: Math.round(b.totalUs / 100) / 10, selfMs: Math.round(b.selfUs / 100) / 10 }))
  return { bySelf, byBucketTotal, sampleCount: samples.length }
}

async function typeBurst(page, text, delay) {
  await page.evaluate(() => {
    const el = document.querySelector('.tiptap')
    if (el) {
      el.focus()
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    }
  })
  await page.keyboard.type(text, { delay })
  await page.waitForTimeout(400)
}

async function main() {
  const electronBinary = resolve('node_modules/electron/dist/electron.exe')
  if (!existsSync(electronBinary)) throw new Error(`Electron binary not found at ${electronBinary}`)
  if (!existsSync('out/main/index.js')) throw new Error('out/main/index.js missing — needs the prebuilt app')

  const userData = mkdtempSync(join(tmpdir(), 'lexicon-track7-prof-'))
  const env = {
    ...process.env,
    LEXICON_USER_DATA_DIR: userData,
    ...(process.platform === 'win32'
      ? { APPDATA: userData, LOCALAPPDATA: userData }
      : { HOME: userData, XDG_CONFIG_HOME: userData }),
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
  }

  const results = { startedAt: new Date().toISOString(), keys: KEYS, delayMs: DELAY, phases: [] }
  let app
  try {
    app = await electron.launch({ executablePath: electronBinary, args: [resolve('out/main/index.js')], env, timeout: TIMEOUT })
    const actualUserData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    if (actualUserData !== userData) throw new Error('Build does not support isolated userData; refusing to touch the default profile')
    results.electronVersion = await app.evaluate(() => process.versions.electron)
    const page = await app.firstWindow({ timeout: TIMEOUT })
    await page.waitForSelector('.tiptap', { timeout: TIMEOUT })
    await page.waitForFunction(() => Boolean(window.wordapp?.agent), null, { timeout: TIMEOUT })
    await page.click('.tiptap')

    // Large document via the same paste path as the latency bench
    const bigHtml = Array.from({ length: 1200 }, (_, i) =>
      `<p>Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog while the editor serializes canonical content for every keystroke.</p>` +
      (i % 25 === 0 ? '<table><tr><td>cell</td><td>cell</td></tr><tr><td>cell</td><td>cell</td></tr></table>' : '')).join('')
    await page.evaluate((html) => {
      const el = document.querySelector('.tiptap')
      const data = new DataTransfer()
      data.setData('text/html', html)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, bigHtml)
    await page.waitForFunction(() => (document.querySelector('.tiptap')?.textContent?.length ?? 0) > 100000, null, { timeout: TIMEOUT })
    await page.waitForTimeout(2500)

    // CDP CPU profile across a real keystroke burst
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 100 })
    await cdp.send('Profiler.start')
    const burstText = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. '
    const text = burstText.repeat(Math.ceil(KEYS / burstText.length)).slice(0, KEYS)
    await typeBurst(page, text, DELAY)
    const { profile } = await cdp.send('Profiler.stop')
    await cdp.detach()

    const aggregated = aggregate(profile)
    results.phases.push({ phase: 'large-html', ...aggregated })
    mkdirSync(join(OUT, '..'), { recursive: true })
    writeFileSync(OUT, JSON.stringify(results, null, 2))

    console.log(`✓ sampled ${aggregated.sampleCount} CPU samples over ${KEYS} keys`)
    console.log('\nTop self time:')
    for (const row of aggregated.bySelf.slice(0, 20)) {
      if (row.selfMs > 0) console.log(`  ${String(row.selfMs).padStart(8)}ms  ${row.fn}  (${row.file})`)
    }
    console.log('\nTop total time (merged buckets):')
    for (const row of aggregated.byBucketTotal.slice(0, 25)) {
      if (row.totalMs > 0) console.log(`  ${String(row.totalMs).padStart(8)}ms total  ${String(row.selfMs).padStart(8)}ms self  ${row.fn}  (${row.file})`)
    }
    console.log(`\nProfile written to ${OUT}`)
  } finally {
    if (app) {
      try { await Promise.race([app.close(), new Promise((r) => setTimeout(r, 8000))]) } catch { /* gone */ }
      try { app.process()?.kill('SIGKILL') } catch { /* gone */ }
    }
    try { rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* held */ }
  }
}

main().then(() => {
  // Dirty-document close can leave Playwright's transport alive after the
  // isolated Electron process is gone (same workaround as the latency bench).
  process.stdout.write('', () => process.exit(process.exitCode ?? 0))
}).catch((error) => {
  console.error(`✗ track7 profiler failed: ${error.message}`)
  process.exit(1)
})
