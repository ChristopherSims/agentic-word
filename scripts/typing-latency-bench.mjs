/**
 * Typing-latency benchmark (OOXML migration regression harness).
 *
 * Launches the current dev build (`out/main/index.js`) via the installed
 * Electron binary in a fully isolated profile (fresh LEXICON_USER_DATA_DIR),
 * then types real keystrokes into the real renderer and measures per-key
 * event-to-paint latency with the Event Timing API (PerformanceEventTiming):
 * real DOM, real ProseMirror dispatch, real React commit — no fake DOM.
 *
 * Phases:
 *   1. small       — empty default document
 *   2. large-html  — large pasted document (~1200 paragraphs + table)
 *   3. large-ooxml — generated .docx fixture (2 sections, header/footer
 *                    stories, styles, table) imported through the real
 *                    docx-import pipeline so root wordSections/wordStories/
 *                    styles attrs are populated
 *
 * Usage:
 *   node scripts/typing-latency-bench.mjs [--label before] [--keys 90]
 *                                         [--delay 70] [--out <file>] [--soft]
 *
 * Requires `npm run build` to have produced out/ matching the sources under
 * test. Compare runs: run with --label before, rebuild, run --label after.
 */

import { _electron as electron } from 'playwright-core'
import AdmZip from 'adm-zip'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function argValue(name) {
  const idx = process.argv.indexOf(name)
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null
}
const LABEL = argValue('--label') ?? 'run'
const KEYS = Number(argValue('--keys') ?? 90)
const DELAY = Number(argValue('--delay') ?? 70)
const SOFT = process.argv.includes('--soft')
const TIMEOUT = 180_000

function percentile(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return Math.round(sorted[idx] * 100) / 100
}
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    n: values.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : null,
    mean: sorted.length ? Math.round((sorted.reduce((a, b) => a + b, 0) / sorted.length) * 100) / 100 : null
  }
}

// ─── OOXML fixture generation ───────────────────────────────────────────────

function escapeXml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function buildFixtureDocx(filePath, paragraphCount) {
  const zip = new AdmZip()
  const paragraphs = []
  for (let i = 0; i < paragraphCount; i++) {
    const text = `Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog while the editor serializes canonical content for every keystroke.`
    if (i === Math.floor(paragraphCount / 2)) {
      // Section break: first section ends here, second section starts.
      paragraphs.push(`<w:p><w:pPr><w:sectPr>
        <w:headerReference w:type="default" r:id="rIdHeader1"/>
        <w:footerReference w:type="default" r:id="rIdFooter1"/>
        <w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
      </w:sectPr></w:pPr><w:r><w:t>${escapeXml(text)}</w:t></w:r></w:p>`)
    } else if (i % 7 === 3) {
      paragraphs.push(`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${escapeXml(`Heading ${i + 1}`)}</w:t></w:r></w:p>`)
    } else {
      paragraphs.push(`<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${escapeXml(text)}</w:t></w:r><w:r><w:rPr><w:i/><w:color w:val="336699"/></w:rPr><w:t xml:space="preserve"> continued with an italic colored run.</w:t></w:r></w:p>`)
    }
  }
  const tableRows = Array.from({ length: 25 }, (_, r) =>
    `<w:tr>${Array.from({ length: 4 }, (_, c) => `<w:tc><w:p><w:r><w:t>Cell ${r + 1}.${c + 1}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${paragraphs.join('\n')}
    <w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>${tableRows}</w:tbl>
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rIdHeader1"/>
      <w:footerReference w:type="default" r:id="rIdFooter1"/>
      <w:titlePg/>
      <w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
    </w:sectPr>
  </w:body>
</w:document>`
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
</w:styles>`
  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Benchmark header</w:t></w:r></w:p></w:hdr>`
  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Benchmark footer</w:t></w:r></w:p></w:ftr>`
  zip.addFile('[Content_Types].xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`))
  zip.addFile('_rels/.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`))
  zip.addFile('word/_rels/document.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdHeader1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rIdFooter1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`))
  zip.addFile('word/document.xml', Buffer.from(documentXml))
  zip.addFile('word/styles.xml', Buffer.from(stylesXml))
  zip.addFile('word/header1.xml', Buffer.from(headerXml))
  zip.addFile('word/footer1.xml', Buffer.from(footerXml))
  zip.writeZip(filePath)
  return filePath
}

// ─── Page instrumentation ───────────────────────────────────────────────────

async function installProbe(page) {
  await page.evaluate(() => {
    const entries = []
    const longTasks = []
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          entries.push({
            name: entry.name,
            startTime: entry.startTime,
            duration: entry.duration,
            processingStart: entry.processingStart ?? 0,
            processingEnd: entry.processingEnd ?? 0
          })
        }
      })
      observer.observe({ type: 'event', durationThreshold: 1 })
      const ltObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTasks.push({ startTime: entry.startTime, duration: entry.duration })
      })
      ltObserver.observe({ type: 'longtask' })
      window.__typingProbe = { entries, longTasks, observers: [observer, ltObserver] }
    } catch (error) {
      window.__typingProbe = { entries, longTasks, observers: [], error: String(error) }
    }
  })
}

async function collectProbe(page) {
  return page.evaluate(() => {
    const probe = window.__typingProbe
    if (!probe) return { entries: [], longTasks: [] }
    for (const observer of probe.observers) observer.disconnect()
    return { entries: probe.entries.splice(0), longTasks: probe.longTasks.splice(0), error: probe.error }
  })
}

function summarize(probe, phase) {
  const keydowns = probe.entries.filter((e) => e.name === 'keydown')
  const inputs = probe.entries.filter((e) => e.name === 'beforeinput' || e.name === 'input')
  const durations = keydowns.map((e) => e.duration)
  const processing = keydowns.filter((e) => e.processingEnd > 0).map((e) => e.processingEnd - e.processingStart)
  return {
    phase,
    keydownEventToPaint: stats(durations),
    keydownProcessing: stats(processing),
    inputEventToPaint: stats(inputs.map((e) => e.duration)),
    longTasks: probe.longTasks.length,
    longTaskTotalMs: Math.round(probe.longTasks.reduce((a, b) => a + b.duration, 0) * 100) / 100
  }
}

async function typeBurst(page, text, delay) {
  await page.evaluate(() => {
    const el = document.querySelector('.tiptap')
    if (el) {
      el.focus()
      // Place caret at the end of the document
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    }
  })
  await page.keyboard.type(text, { delay })
  // Let the final frame + debounced work settle before collecting entries
  await page.waitForTimeout(400)
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const electronBinary = resolve('node_modules/electron/dist/electron.exe')
  if (!existsSync(electronBinary)) throw new Error(`Electron binary not found at ${electronBinary}`)
  if (!existsSync('out/main/index.js')) throw new Error('out/main/index.js missing — run `npm run build` first')

  const userData = mkdtempSync(join(tmpdir(), 'lexicon-typing-bench-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lexicon-typing-fixture-'))
  const env = {
    ...process.env,
    LEXICON_USER_DATA_DIR: userData,
    ...(process.platform === 'win32'
      ? { APPDATA: userData, LOCALAPPDATA: userData }
      : { HOME: userData, XDG_CONFIG_HOME: userData }),
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
  }

  const results = { label: LABEL, keys: KEYS, delayMs: DELAY, startedAt: new Date().toISOString(), phases: [] }
  const outPath = argValue('--out') ?? join('tmp', 'typing-latency', `${LABEL}-${Date.now()}.json`)
  const flush = () => {
    mkdirSync(join(outPath, '..'), { recursive: true })
    writeFileSync(outPath, JSON.stringify(results, null, 2))
  }
  const report = () => {
    for (const phase of results.phases) {
      console.log(`  ${phase.phase}: keydown→paint p50=${phase.keydownEventToPaint.p50}ms p95=${phase.keydownEventToPaint.p95}ms max=${phase.keydownEventToPaint.max}ms | processing p50=${phase.keydownProcessing.p50}ms p95=${phase.keydownProcessing.p95}ms | longTasks=${phase.longTasks}`)
    }
  }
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

    const burstText = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. '

    // Phase 1: small (empty) document
    await installProbe(page)
    await typeBurst(page, burstText.slice(0, KEYS), DELAY)
    results.phases.push(summarize(await collectProbe(page), 'small'))
    flush()
    console.log(`✓ phase small: ${KEYS} keys`)

    // Phase 2: large pasted HTML document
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
    await page.waitForTimeout(2500) // let paste transaction + projection settle
    await installProbe(page)
    await typeBurst(page, burstText.slice(0, KEYS), DELAY)
    results.phases.push(summarize(await collectProbe(page), 'large-html'))
    flush()
    console.log(`✓ phase large-html: ${KEYS} keys`)

    // Phase 3: generated OOXML document (sections + header/footer stories + styles)
    const fixturePath = buildFixtureDocx(join(workDir, 'bench-fixture.docx'), 1200)
    // Stub the open dialog in the main process so the real Open flow imports it
    await app.evaluate(({ dialog }, fixture) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] })
    }, fixturePath)
    await page.click('button[aria-label="Open Document"]')
    await page.waitForFunction(() => {
      const text = document.querySelector('.tiptap')?.textContent ?? ''
      return text.length > 100000 && text.includes('continued with an italic colored run.') && text.includes('Cell 25.4')
    }, null, { timeout: TIMEOUT })
    await page.waitForTimeout(2500)
    await installProbe(page)
    await typeBurst(page, burstText.slice(0, KEYS), DELAY)
    results.phases.push(summarize(await collectProbe(page), 'large-ooxml'))
    results.finishedAt = new Date().toISOString()
    flush()
    console.log(`✓ phase large-ooxml: ${KEYS} keys`)
    console.log(`\nResults written to ${outPath}`)
    report()
  } catch (error) {
    if (SOFT) {
      console.log(`… typing-latency bench skipped: ${error.message}`)
      process.exitCode = 0
      return
    }
    console.error(`✗ typing-latency bench failed: ${error.message}`)
    process.exitCode = 1
    results.error = error.message
  } finally {
    // The bench dirties documents; the app may block a graceful close behind a
    // save prompt. Race a graceful close and fall back to killing the process.
    if (app) {
      try {
        await Promise.race([app.close(), new Promise((resolve) => setTimeout(resolve, 8000))])
      } catch { /* already gone */ }
      try { app.process()?.kill('SIGKILL') } catch { /* already gone */ }
    }
    try { rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* held briefly */ }
    try { rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* held briefly */ }
  }

  if (!results.finishedAt) {
    results.finishedAt = new Date().toISOString()
    flush()
    console.log(`\nPartial results written to ${outPath}`)
    report()
  }
  console.log(process.exitCode ? 'TYPING BENCH FAILED' : 'TYPING BENCH DONE')
  clearTimeout(bail)
}

const bail = setTimeout(() => {
  console.error(`✗ typing-latency bench exceeded ${TIMEOUT}ms`)
  process.exit(1)
}, TIMEOUT + 60_000)
bail.unref?.()

main().then(() => {
  // A dirty-document close can leave Playwright's transport alive even after
  // the isolated Electron process has been killed and temp files cleaned.
  process.stdout.write('', () => process.exit(process.exitCode ?? 0))
}).catch((error) => {
  console.error(`✗ typing-latency bench crashed: ${error.message}`)
  process.exit(1)
})
