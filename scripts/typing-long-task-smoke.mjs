/**
 * Typing long-task smoke — isolated Electron keyboard-to-paint / long-task
 * benchmark for large-document typing (typing hot-path performance harness).
 *
 * Launches the CURRENT build (`out/main/index.js`) with the installed Electron
 * binary in a fully isolated profile (fresh LEXICON_USER_DATA_DIR +
 * APPDATA/LOCALAPPDATA, refused unless the app confirms that userData), then
 * types real keystrokes into the real renderer and measures, per phase:
 *
 *   - keydown → paint latency (Event Timing API, PerformanceEventTiming)
 *   - beforeinput/input → paint latency
 *   - long tasks: count, total ms, max ms
 *   - optional CDP CPU profile: non-idle CPU ms during the burst, top self-time
 *     functions and top stacks (leaf → root, with bundle line numbers)
 *
 * Phases (real fixtures, no fake DOM):
 *   1. small       — empty default document
 *   2. large-html  — ~1200 paragraphs + tables pasted through the real paste path
 *   3. large-ooxml — generated native .docx (2 sections, header/footer stories,
 *                    styles, table, mixed runs) imported through the real
 *                    Open-document pipeline
 *
 * Optional evidence modes:
 *   --autobackup   enables the app's ordered recovery-journal path (the
 *                  `aw-autoBackupEnabled` setting) before typing, and reports
 *                  journal activity, so per-keystroke journal cost is visible.
 *   --profile      records a CDP CPU profile per phase (attribution).
 *   --ab           mechanism A/B on the large-html phase: burst A unmodified,
 *                  burst B with the redundant inline-suggestion clear
 *                  neutralized at runtime (mirrors the guarded dispatch), so
 *                  the per-keystroke no-op transaction cost is measured in one
 *                  build instead of across two.
 *   --compare f    prints the delta against a previously written result file.
 *
 * Usage:
 *   node scripts/typing-long-task-smoke.mjs [--label before] [--keys 90]
 *       [--delay 70] [--out tmp/typing-latency/before.json] [--autobackup]
 *       [--profile] [--ab] [--compare tmp/typing-latency/before.json] [--soft]
 *
 * Post-change verification (after `npm run build`):
 *   node scripts/typing-long-task-smoke.mjs --label after --keys 90 --delay 70 \
 *     --out tmp/typing-latency/after.json --compare tmp/typing-latency/<baseline>.json
 *
 * Never touches the real user profile, printers, providers or the network.
 */

import { _electron as electron } from 'playwright-core'
import AdmZip from 'adm-zip'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

// ─── CLI ────────────────────────────────────────────────────────────────────

function argValue(name) {
  const idx = process.argv.indexOf(name)
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null
}
const has = (name) => process.argv.includes(name)
const LABEL = argValue('--label') ?? 'run'
const KEYS = Number(argValue('--keys') ?? 90)
const DELAY = Number(argValue('--delay') ?? 70)
const SOFT = has('--soft')
const AUTO_BACKUP = has('--autobackup')
const PROFILE = has('--profile')
const AB = has('--ab')
const COMPARE = argValue('--compare')
const PHASES = (argValue('--phases') ?? 'small,large-html,large-ooxml').split(',').map((p) => p.trim()).filter(Boolean)
const TIMEOUT = 240_000
const OUT = argValue('--out') ?? join('tmp', 'typing-latency', `${LABEL}-${Date.now()}.json`)

// ─── Stats ──────────────────────────────────────────────────────────────────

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
const round = (value) => Math.round(value * 100) / 100

// ─── OOXML fixture (mirrors the established typing-latency fixture) ─────────

function escapeXml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function buildFixtureDocx(filePath, paragraphCount) {
  const zip = new AdmZip()
  const paragraphs = []
  for (let i = 0; i < paragraphCount; i++) {
    const text = `Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog while the editor serializes canonical content for every keystroke.`
    if (i === Math.floor(paragraphCount / 2)) {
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

function bigHtmlDocument(paragraphs = 1200) {
  return Array.from({ length: paragraphs }, (_, i) =>
    `<p>Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog while the editor serializes canonical content for every keystroke.</p>` +
    (i % 25 === 0 ? '<table><tr><td>cell</td><td>cell</td></tr><tr><td>cell</td><td>cell</td></tr></table>' : '')).join('')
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
    return {
      entries: probe.entries.splice(0),
      longTasks: probe.longTasks.splice(0),
      journalCalls: typeof window.__journalCalls === 'number' ? window.__journalCalls : null,
      error: probe.error
    }
  })
}

function summarize(probe, phase) {
  const keydowns = probe.entries.filter((e) => e.name === 'keydown')
  const inputs = probe.entries.filter((e) => e.name === 'beforeinput' || e.name === 'input')
  const processing = keydowns.filter((e) => e.processingEnd > 0).map((e) => e.processingEnd - e.processingStart)
  const longTaskMs = probe.longTasks.map((task) => task.duration)
  return {
    phase,
    keydownEventToPaint: stats(keydowns.map((e) => e.duration)),
    keydownProcessing: stats(processing),
    inputEventToPaint: stats(inputs.map((e) => e.duration)),
    longTasks: longTaskMs.length,
    longTaskTotalMs: round(longTaskMs.reduce((a, b) => a + b, 0)),
    longTaskMaxMs: longTaskMs.length ? round(Math.max(...longTaskMs)) : null,
    journalCalls: probe.journalCalls
  }
}

/**
 * Best-effort live-editor probe.
 *
 * Finds the running TipTap editor through the React fiber attached to the
 * editable element (no production code is touched), then reports the
 * per-keystroke work this harness cares about: transactions dispatched per key
 * (doc-changing vs no-op), and the cost of a full-document serialization /
 * top-level traversal on the loaded fixture. Degrades to `found: false`.
 */
async function installEditorProbe(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.tiptap')
    if (!el) return { found: false, reason: 'no editable element' }
    // The editable element itself is created by ProseMirror, not React, so walk
    // up to the nearest ancestor React rendered (the EditorContent wrapper).
    const isEditor = (value) => Boolean(value) && typeof value === 'object' &&
      typeof value.getHTML === 'function' && typeof value.getJSON === 'function' &&
      value.state && value.view && value.schema
    let host = el
    let fiberKey = null
    const ownReactKeys = []
    while (host && !fiberKey) {
      for (const key of Object.keys(host)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) { fiberKey = key; break }
      }
      if (!fiberKey) {
        if (host === el) ownReactKeys.push(...Object.keys(host).filter((key) => key.startsWith('__react')))
        host = host.parentElement
      }
    }
    if (!fiberKey) return { found: false, reason: `no react fiber on any ancestor (editable keys: ${ownReactKeys.join(',') || 'none'})` }
    let editor = null
    let fiber = host[fiberKey]
    let hops = 0
    while (fiber && !editor && hops++ < 500) {
      let hook = fiber.memoizedState
      let hookHops = 0
      while (hook && !editor && hookHops++ < 300) {
        const state = hook.memoizedState
        const candidates = [state]
        if (state && typeof state === 'object') {
          for (const key of Object.keys(state)) candidates.push(state[key])
        }
        for (const candidate of candidates) {
          if (isEditor(candidate)) { editor = candidate; break }
        }
        hook = hook.next
      }
      fiber = fiber.return
    }
    if (!editor) return { found: false, reason: 'editor instance not reachable from fiber hooks' }

    const state = { found: true, transactions: 0, docChangedTransactions: 0, noopTransactions: 0, keys: 0, noopStacks: [] }
    const suggestionKey = editor.state.plugins
      .map((plugin) => plugin.key)
      .find((key) => {
        if (!key || typeof key.getState !== 'function') return false
        try {
          const value = key.getState(editor.state)
          return value && typeof value.suggestion === 'string'
        } catch { return false }
      })
    const onTransaction = ({ transaction }) => {
      state.transactions += 1
      if (transaction.docChanged) state.docChangedTransactions += 1
      else {
        state.noopTransactions += 1
        // Who dispatches the redundant (no doc change) transactions per key.
        if (state.noopStacks.length < 3) {
          const stack = (new Error('noop-transaction').stack || '').split('\n').slice(1, 14)
            .map((frame) => frame.trim().replace(/^at\s+/, '').replace(/^.*assets\//, ''))
          state.noopStacks.push(stack.join(' | '))
        }
      }
    }
    editor.on('transaction', onTransaction)

    // Cost of one full-document walk / projection on the *current* fixture —
    // recomputed on every collection so each phase reports its own document.
    const timeIt = (run, iterations = 5) => {
      const samples = []
      for (let i = 0; i < iterations; i++) {
        const start = performance.now()
        run()
        samples.push(performance.now() - start)
      }
      samples.sort((a, b) => a - b)
      return Math.round(samples[Math.floor(samples.length / 2)] * 100) / 100
    }
    const measureMetrics = () => {
      const doc = editor.state.doc
      let topLevelBlocks = 0
      doc.forEach(() => { topLevelBlocks += 1 })
      const html = editor.getHTML()
      const model = editor.getJSON()
      return {
        topLevelBlocks,
        htmlChars: (html || '').length,
        fullGetHtmlMs: timeIt(() => editor.getHTML()),
        fullGetJsonMs: timeIt(() => editor.getJSON()),
        topLevelScanMs: timeIt(() => { let seen = 0; doc.forEach(() => { seen += 1 }); return seen }, 50),
        redundantInlineClearMs: timeIt(() => editor.commands.clearInlineSuggestion()),
        // Work the recovery-journal path performs per document-changing
        // transaction while the auto-backup setting is on: a full getHTML +
        // getJSON (removed when the caller passes its authoritative projection)
        // plus a deep clone of the journal payload (still required — it is the
        // detachment guarantee for the ordered journal).
        journalPayloadCloneMs: timeIt(() => structuredClone({
          id: 'probe', editorId: 'probe', documentId: 'probe', ordinal: 1,
          documents: [{ documentId: 'probe', title: 'probe', content: html, model }]
        }), 5)
      }
    }

    window.__editorProbe = {
      state,
      suggestionKey,
      onTransaction,
      editor,
      measureMetrics,
      // A/B helpers: drop the per-keystroke no-op inline-suggestion clear
      // transaction at dispatch time — exactly the transaction the guarded
      // dispatch in the fixed update handler no longer produces.
      setClearMode: (mode) => {
        const view = editor.view
        if (!view.__originalDispatch) view.__originalDispatch = view.dispatch.bind(view)
        if (mode === 'guarded') {
          view.dispatch = (tr) => {
            if (!tr.docChanged && suggestionMeta(tr) && !suggestionMeta(tr).suggestion) return
            return view.__originalDispatch(tr)
          }
        } else {
          view.dispatch = view.__originalDispatch
        }
        return true
      }
    }
    function suggestionMeta(tr) {
      for (const plugin of editor.state.plugins) {
        const meta = tr.getMeta(plugin.key)
        if (meta && typeof meta === 'object' && typeof meta.suggestion === 'string') return meta
      }
      return null
    }
    return { found: true }
  })
}

async function collectEditorProbe(page) {
  return page.evaluate(() => {
    const probe = window.__editorProbe
    if (!probe) return { found: false }
    const { state } = probe
    return {
      found: true,
      ...probe.measureMetrics(),
      transactions: state.transactions,
      docChangedTransactions: state.docChangedTransactions,
      noopTransactions: state.noopTransactions,
      transactionsPerKey: state.keys ? Math.round((state.transactions / state.keys) * 1000) / 1000 : null,
      noopTransactionsPerKey: state.keys ? Math.round((state.noopTransactions / state.keys) * 1000) / 1000 : null,
      noopStacks: state.noopStacks,
      hasInlineSuggestionPlugin: Boolean(probe.suggestionKey)
    }
  })
}

async function resetEditorProbeCounters(page) {
  await page.evaluate(() => {
    const probe = window.__editorProbe
    if (!probe) return
    probe.state.transactions = 0
    probe.state.docChangedTransactions = 0
    probe.state.noopTransactions = 0
    probe.state.keys = 0
  })
}

// ─── CDP CPU profile ────────────────────────────────────────────────────────

async function startProfile(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 })
  await cdp.send('Profiler.start')
  return cdp
}

async function stopProfile(cdp, page, topN = 12) {
  const { profile } = await cdp.send('Profiler.stop')
  await cdp.detach()
  return aggregateProfile(profile, topN)
}

function aggregateProfile(profile, topN) {
  const nodes = new Map()
  const parentOf = new Map()
  for (const node of profile.nodes) {
    nodes.set(node.id, {
      functionName: node.callFrame.functionName || '(anonymous)',
      file: (node.callFrame.url || '').replace(/^.*\//, ''),
      line: node.callFrame.lineNumber,
      self: 0
    })
    for (const child of node.children ?? []) parentOf.set(child, node.id)
  }
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  let totalUs = 0
  let idleUs = 0
  for (let i = 0; i < samples.length; i++) {
    const hit = nodes.get(samples[i])
    const delta = deltas[i] ?? 0
    totalUs += delta
    if (!hit) continue
    if (hit.functionName === '(idle)') idleUs += delta
    hit.self += delta
  }
  const stackOf = (id) => {
    const frames = []
    let current = id
    let guard = 0
    while (current !== undefined && guard++ < 40) {
      const node = nodes.get(current)
      if (!node) break
      frames.push(`${node.functionName}@${node.file}:${node.line}`)
      current = parentOf.get(current)
    }
    return frames.reverse().join(' > ')
  }
  const rows = [...nodes.entries()].map(([id, node]) => ({ id, ...node }))
  const bySelf = rows.filter((row) => row.self > 0).sort((a, b) => b.self - a.self).slice(0, topN)
    .map((row) => ({ fn: row.functionName, file: `${row.file}:${row.line}`, selfMs: round(row.self / 1000), stack: stackOf(row.id) }))
  return {
    sampleCount: samples.length,
    burstCpuMs: round((totalUs - idleUs) / 1000),
    idleMs: round(idleUs / 1000),
    bySelf
  }
}

// ─── Typing ─────────────────────────────────────────────────────────────────

const BURST_TEXT = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. '
const burstOf = (keys) => BURST_TEXT.repeat(Math.ceil(keys / BURST_TEXT.length)).slice(0, keys)

async function focusEnd(page) {
  await page.evaluate(() => {
    const el = document.querySelector('.tiptap')
    if (!el) return
    el.focus()
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    selection.removeAllRanges()
    selection.addRange(range)
  })
}

async function typeBurst(page, text, delay, keys) {
  await focusEnd(page)
  await page.evaluate((count) => {
    if (window.__editorProbe) window.__editorProbe.state.keys += count
  }, keys)
  await page.keyboard.type(text, { delay })
  await page.waitForTimeout(400)
}

/** One measured burst for a phase, with optional CPU profiling and probe counters. */
async function measureBurst(page, { keys, delay, profile }) {
  await installProbe(page)
  await resetEditorProbeCounters(page).catch(() => {})
  const cdp = profile ? await startProfile(page) : null
  await typeBurst(page, burstOf(keys), delay, keys)
  const cpu = cdp ? await stopProfile(cdp, page) : null
  const probe = await collectProbe(page)
  const editorProbe = await collectEditorProbe(page).catch((error) => ({ found: false, reason: String(error.message ?? error) }))
  return { ...summarize(probe, 'burst'), cpu, editor: editorProbe }
}

// ─── A/B: redundant inline-suggestion clear ─────────────────────────────────

async function abInlineClear(page, { keys, delay, rounds = 2 }) {
  const setMode = async (mode) => page.evaluate((next) => Boolean(window.__editorProbe?.setClearMode?.(next)), mode)
  const available = await setMode('unconditional').catch(() => false)
  if (!available) return { available: false, reason: 'editor probe not reachable' }
  const results = []
  for (let round = 0; round < rounds; round++) {
    // A: the build as shipped — the update handler dispatches the unconditional
    // inline-suggestion clear, i.e. a second, no-op transaction per keystroke.
    await setMode('unconditional')
    const a = await measureBurst(page, { keys, delay, profile: false })
    // B: that no-op transaction dropped at dispatch time — the exact effect of
    // the guarded dispatch in the fixed update handler.
    await setMode('guarded')
    const b = await measureBurst(page, { keys, delay, profile: false })
    results.push({
      round,
      unconditional: {
        keydownEventToPaint: a.keydownEventToPaint,
        longTasks: a.longTasks,
        longTaskTotalMs: a.longTaskTotalMs,
        transactions: a.editor?.transactions,
        noopTransactions: a.editor?.noopTransactions,
        transactionsPerKey: a.editor?.transactionsPerKey,
        noopTransactionsPerKey: a.editor?.noopTransactionsPerKey
      },
      guarded: {
        keydownEventToPaint: b.keydownEventToPaint,
        longTasks: b.longTasks,
        longTaskTotalMs: b.longTaskTotalMs,
        transactions: b.editor?.transactions,
        noopTransactions: b.editor?.noopTransactions,
        transactionsPerKey: b.editor?.transactionsPerKey,
        noopTransactionsPerKey: b.editor?.noopTransactionsPerKey
      }
    })
  }
  await setMode('unconditional').catch(() => {})
  return {
    available: true,
    note: 'mechanism A/B in one build: burst B drops the redundant inline-suggestion clear transaction at dispatch time',
    rounds: results
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

function reportPhase(phase) {
  const latency = phase.keydownEventToPaint
  const line = `  ${phase.phase}: keydown→paint p50=${latency.p50}ms p95=${latency.p95}ms max=${latency.max}ms | longTasks=${phase.longTasks} (total ${phase.longTaskTotalMs}ms)`
  console.log(phase.cpu ? `${line} | burst CPU ${phase.cpu.burstCpuMs}ms` : line)
  if (phase.editor?.found) {
    console.log(`      editor probe: ${phase.editor.topLevelBlocks} blocks, ${phase.editor.htmlChars} html chars | full getHTML ${phase.editor.fullGetHtmlMs}ms, getJSON ${phase.editor.fullGetJsonMs}ms, journal payload clone ${phase.editor.journalPayloadCloneMs}ms, top-level scan ${phase.editor.topLevelScanMs}ms, no-op clear ${phase.editor.redundantInlineClearMs}ms`)
    if (phase.editor.transactions !== undefined) {
      console.log(`      transactions: ${phase.editor.transactions} total (${phase.editor.transactionsPerKey}/key), ${phase.editor.noopTransactions} no-op (${phase.editor.noopTransactionsPerKey}/key)`)
    }
  }
}

function reportComparison(baseline, current) {
  const byPhase = new Map(baseline.phases.map((phase) => [phase.phase, phase]))
  console.log('\nDelta vs baseline:')
  for (const phase of current.phases) {
    const before = byPhase.get(phase.phase)
    if (!before) continue
    const delta = (a, b) => (a === null || a === undefined || b === null || b === undefined ? 'n/a' : `${round(b - a) > 0 ? '+' : ''}${round(b - a)}`)
    console.log(`  ${phase.phase}: keydown p50 ${before.keydownEventToPaint.p50} → ${phase.keydownEventToPaint.p50} (${delta(before.keydownEventToPaint.p50, phase.keydownEventToPaint.p50)}ms), p95 ${before.keydownEventToPaint.p95} → ${phase.keydownEventToPaint.p95} (${delta(before.keydownEventToPaint.p95, phase.keydownEventToPaint.p95)}ms)`)
    console.log(`      longTasks ${before.longTasks} → ${phase.longTasks} (${delta(before.longTasks, phase.longTasks)}), longTaskTotalMs ${before.longTaskTotalMs} → ${phase.longTaskTotalMs} (${delta(before.longTaskTotalMs, phase.longTaskTotalMs)}ms)`)
    const cpuBefore = before.cpu?.burstCpuMs
    const cpuAfter = phase.cpu?.burstCpuMs
    if (cpuBefore !== undefined || cpuAfter !== undefined) {
      console.log(`      burst CPU ${cpuBefore ?? 'n/a'} → ${cpuAfter ?? 'n/a'} (${delta(cpuBefore, cpuAfter)}ms)`)
    }
  }
}

async function main() {
  const electronBinary = resolve('node_modules/electron/dist/electron.exe')
  if (!existsSync(electronBinary)) throw new Error(`Electron binary not found at ${electronBinary}`)
  if (!existsSync('out/main/index.js')) throw new Error('out/main/index.js missing — the parent must build the app first')

  const userData = mkdtempSync(join(tmpdir(), 'lexicon-typing-longtask-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lexicon-typing-longtask-fixture-'))
  const env = {
    ...process.env,
    LEXICON_USER_DATA_DIR: userData,
    ...(process.platform === 'win32'
      ? { APPDATA: userData, LOCALAPPDATA: userData }
      : { HOME: userData, XDG_CONFIG_HOME: userData }),
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
  }

  const results = {
    label: LABEL,
    keys: KEYS,
    delayMs: DELAY,
    autoBackup: AUTO_BACKUP,
    profile: PROFILE,
    startedAt: new Date().toISOString(),
    build: {},
    phases: []
  }
  const flush = () => {
    mkdirSync(join(OUT, '..'), { recursive: true })
    writeFileSync(OUT, JSON.stringify(results, null, 2))
  }

  let app
  try {
    app = await electron.launch({ executablePath: electronBinary, args: [resolve('out/main/index.js')], env, timeout: TIMEOUT })
    const actualUserData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    if (actualUserData !== userData) throw new Error('Build does not support isolated userData; refusing to touch the default profile')
    results.electronVersion = await app.evaluate(() => process.versions.electron)
    results.build = {
      outMainIndexMtime: new Date(statSync('out/main/index.js').mtimeMs).toISOString(),
      outRendererIndexMtime: existsSync('out/renderer/index.html')
        ? new Date(statSync('out/renderer/index.html').mtimeMs).toISOString() : null
    }

    const page = await app.firstWindow({ timeout: TIMEOUT })
    await page.waitForSelector('.tiptap', { timeout: TIMEOUT })
    await page.waitForFunction(() => Boolean(window.wordapp?.agent), null, { timeout: TIMEOUT })

    if (AUTO_BACKUP) {
      // The store reads `aw-autoBackupEnabled` from localStorage at module load,
      // so set it and reload before typing anything.
      await page.evaluate(() => { try { localStorage.setItem('aw-autoBackupEnabled', 'true') } catch { /* ignore */ } })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForSelector('.tiptap', { timeout: TIMEOUT })
      await page.waitForFunction(() => Boolean(window.wordapp?.agent), null, { timeout: TIMEOUT })
      results.autoBackupPersisted = await page.evaluate(() => {
        try { return localStorage.getItem('aw-autoBackupEnabled') === 'true' } catch { return false }
      })
      // Best-effort journal activity counter (contextBridge objects may be
      // read-only; a null result is reported instead of assumed).
      results.journalCounterInstalled = await page.evaluate(() => {
        try {
          const recovery = window.wordapp?.recovery
          if (!recovery || typeof recovery.recordEdit !== 'function') return false
          const original = recovery.recordEdit
          window.__journalCalls = null
          recovery.recordEdit = (edit) => { window.__journalCalls += 1; return original(edit) }
          const installed = typeof recovery.recordEdit === 'function' && recovery.recordEdit !== original
          if (installed) window.__journalCalls = 0
          return installed
        } catch { return false }
      })
    }

    await page.click('.tiptap')
    const probeInstalled = await installEditorProbe(page)
      .catch((error) => ({ found: false, reason: `probe error: ${error.message}` }))
    results.editorProbe = probeInstalled

    // Phase 1: small (empty) document
    if (PHASES.includes('small')) {
      const phase = await measureBurst(page, { keys: KEYS, delay: DELAY, profile: PROFILE })
      phase.phase = 'small'
      results.phases.push(phase)
      flush()
      reportPhase(phase)
    }

    // Phase 2: large pasted HTML document
    if (PHASES.includes('large-html')) {
      await page.evaluate((html) => {
        const el = document.querySelector('.tiptap')
        const data = new DataTransfer()
        data.setData('text/html', html)
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, bigHtmlDocument())
      await page.waitForFunction(() => (document.querySelector('.tiptap')?.textContent?.length ?? 0) > 100000, null, { timeout: TIMEOUT })
      await page.waitForTimeout(2500)
      const phase = await measureBurst(page, { keys: KEYS, delay: DELAY, profile: PROFILE })
      phase.phase = 'large-html'
      results.phases.push(phase)
      flush()
      reportPhase(phase)

      if (AB) {
        results.ab = await abInlineClear(page, { keys: KEYS, delay: DELAY })
        flush()
        console.log('\n  A/B (redundant inline-suggestion clear, current build):')
        for (const round of results.ab.rounds ?? []) {
          console.log(`    round ${round.round}: keydown p50 ${round.unconditional.keydownEventToPaint.p50}ms → ${round.guarded.keydownEventToPaint.p50}ms | p95 ${round.unconditional.keydownEventToPaint.p95}ms → ${round.guarded.keydownEventToPaint.p95}ms | longTasks ${round.unconditional.longTasks} → ${round.guarded.longTasks} | tx/key ${round.unconditional.transactionsPerKey} → ${round.guarded.transactionsPerKey}`)
        }
        if (results.ab.available === false) console.log(`    unavailable: ${results.ab.reason}`)
      }
    }

    // Phase 3: native DOCX (sections + header/footer stories + styles + table)
    if (PHASES.includes('large-ooxml')) {
      const fixturePath = buildFixtureDocx(join(workDir, 'typing-long-task-fixture.docx'), 1200)
      await app.evaluate(({ dialog }, fixture) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] })
      }, fixturePath)
      await page.click('button[aria-label="Open Document"]')
      await page.waitForFunction(() => {
        const text = document.querySelector('.tiptap')?.textContent ?? ''
        return text.length > 100000 && text.includes('continued with an italic colored run.') && text.includes('Cell 25.4')
      }, null, { timeout: TIMEOUT })
      await page.waitForTimeout(2500)
      const phase = await measureBurst(page, { keys: KEYS, delay: DELAY, profile: PROFILE })
      phase.phase = 'large-ooxml'
      results.phases.push(phase)
      flush()
      reportPhase(phase)
    }

    results.finishedAt = new Date().toISOString()
    // Proof that the ordered recovery-journal path was exercised when enabled.
    try {
      results.recoveryArtifacts = readdirSync(userData).filter((name) => /recover|journal|backup/i.test(name)).slice(0, 20)
    } catch { results.recoveryArtifacts = [] }
    flush()
    console.log(`\nResults written to ${OUT}`)

    if (COMPARE) {
      if (!existsSync(COMPARE)) {
        console.log(`\n… compare skipped: ${COMPARE} does not exist`)
      } else {
        reportComparison(JSON.parse(readFileSync(COMPARE, 'utf8')), results)
      }
    }

    console.log('\nPost-build verification:')
    console.log(`  npm run build && node scripts/typing-long-task-smoke.mjs --label after --keys ${KEYS} --delay ${DELAY} --out tmp/typing-latency/after.json --compare ${OUT}${AUTO_BACKUP ? ' --autobackup' : ''}${PROFILE ? ' --profile' : ''}`)
  } catch (error) {
    if (SOFT) {
      console.log(`… typing long-task smoke skipped: ${error.message}`)
      process.exitCode = 0
      return
    }
    console.error(`✗ typing long-task smoke failed: ${error.message}`)
    process.exitCode = 1
    results.error = error.message
    flush()
  } finally {
    if (app) {
      try {
        await closeTestElectronWithoutSaving(app)
        results.teardown = { closedNormally: true, unsavedChangesPolicy: "Don't Save" }
      } catch (error) {
        results.teardown = { closedNormally: false, error: String(error) }
        process.exitCode = 1
        console.error(`✗ typing test close failed: ${error.message}`)
        try { app.process()?.kill('SIGKILL') } catch { /* already gone */ }
      }
      flush()
    }
    try { rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* held briefly */ }
    try { rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* held briefly */ }
  }

  if (!results.finishedAt && !results.error) {
    results.finishedAt = new Date().toISOString()
    flush()
  }
  console.log(process.exitCode ? 'TYPING LONG-TASK SMOKE FAILED' : 'TYPING LONG-TASK SMOKE DONE')
  clearTimeout(bail)
}

const bail = setTimeout(() => {
  console.error(`✗ typing long-task smoke exceeded ${TIMEOUT + 60_000}ms`)
  process.exit(1)
}, TIMEOUT + 60_000)
bail.unref?.()

main().then(() => {
  // A dirty-document close can leave Playwright's transport alive after the
  // isolated Electron process is killed and temp files are cleaned.
  process.stdout.write('', () => process.exit(process.exitCode ?? 0))
}).catch((error) => {
  console.error(`✗ typing long-task smoke crashed: ${error.message}`)
  process.exit(1)
})
