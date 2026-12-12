// Headless measured-tab smoke: the real shared renderer, the real main-process
// source-owned preview and the real renderer fit gate, driven with esbuild
// (already a devDependency) so no Electron build, native ABI or full suite is
// involved.
//
// The geometry section is the part unit tests cannot cover: it loads the HTML
// the main preview actually produced into a headless Chromium, runs the real
// `verifyWordStoryPreviewFit` gate inside that page, and then proves the gate is
// not vacuous by feeding it a deliberately drifted layout. If no Chromium is
// installed the harness reports `GEOMETRY MODE: unavailable` and exits 2 so the
// gap is visible instead of silently passing.
//
// Run: node scripts/rich-story-tab-layout-smoke.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const parts = () => [
  { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="png" ContentType="image/png"/></Types>') },
  { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body/></w:document>`) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="s" Type="${R}/styles" Target="styles.xml"/></Relationships>`) },
  { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:styleId="Tabs"><w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/>' +
    '<w:tab w:val="right" w:pos="5760"/><w:tab w:val="decimal" w:pos="8640"/></w:tabs></w:pPr></w:style>' +
    '</w:styles>') },
  { name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:pStyle w:val="Tabs"/></w:pPr>` +
    '<w:r><w:t>Left</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Middle</w:t></w:r><w:r><w:tab/></w:r>' +
    '<w:r><w:t>Right</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>1.5</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Plain</w:t></w:r></w:p></w:hdr>') }
]

/** Bound captured story whose model carries the same tab characters and stops. */
const story = () => ({
  version: 1,
  stories: [{
    kind: 'header', variant: 'default', partName: 'word/header1.xml', relationshipId: 'h',
    checksum: 'sha256:' + 'a'.repeat(64),
    model: { type: 'doc', content: [
      { type: 'paragraph', attrs: { styleId: 'Tabs', wordParagraphFormat: { version: 1, tabs: [
        { position: 1440, alignment: 'left' },
        { position: 5760, alignment: 'right' },
        { position: 8640, alignment: 'decimal' }
      ] } }, content: [{ type: 'text', text: 'Left\tMiddle\tRight\t1.5' }] },
      { type: 'paragraph', attrs: {}, content: [{ type: 'text', text: 'Plain' }] }
    ] }
  }]
})

const chromiumExecutable = () => {
  const candidates = []
  const cache = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : null
  if (cache && existsSync(cache)) {
    for (const entry of readdirSync(cache)) {
      for (const relative of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe',
        'chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-win/headless_shell.exe']) {
        candidates.push(join(cache, entry, relative))
      }
    }
  }
  for (const root of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (!root) continue
    candidates.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    candidates.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  }
  return candidates.find(candidate => existsSync(candidate)) || null
}

const root = mkdtempSync(join(tmpdir(), 'lexicon-story-tab-smoke-'))
const checks = []
const pass = (name) => { checks.push(name); console.log(`PASS: ${name}`) }

try {
  // ── Bundle the real modules for node.exe and for the measured page ──
  const nodeDir = join(root, 'node'), webDir = join(root, 'web')
  await build({
    entryPoints: [resolve('src/main/ooxml/story-preview.ts'), resolve('src/main/ooxml/story-rich-authoring.ts')],
    outdir: nodeDir, outbase: resolve('src'), outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm',
    target: 'node20', logLevel: 'silent', external: ['electron', 'better-sqlite3'],
    banner: { js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);" }
  })
  await build({
    entryPoints: [resolve('src/renderer/utils/word-story-preview-fit.ts')],
    outdir: webDir, outbase: resolve('src'), outExtension: { '.js': '.mjs' }, bundle: true, platform: 'browser',
    format: 'iife', globalName: 'LexiconStoryTab', target: 'chrome120', logLevel: 'silent'
  })
  const { renderSourceOwnedStoryPreview } =
    await import(pathToFileURL(join(nodeDir, 'main', 'ooxml', 'story-preview.mjs')).href)
  const rich = await import(pathToFileURL(join(nodeDir, 'main', 'ooxml', 'story-rich-authoring.mjs')).href)

  // ── Real main-process preview of a source-bound tabbed header ──
  const html = renderSourceOwnedStoryPreview(parts(), story(), 'a'.repeat(64)).html[0]
  assert.match(html, /grid-template-columns:96px 288px 192px auto/)
  assert.match(html, /data-word-tab-stops="96:left,384:right,576:decimal"/)
  assert.match(html, /data-word-tab-anchor="decimal-head" data-word-tab-stop="576"/)
  assert.match(html, /data-word-tab-anchor="decimal-tail" data-word-tab-stop="576"/)
  assert.match(html, /data-word-tab-anchor="end" data-word-tab-stop="384"/)
  pass('main preview measures style-inherited stops from the captured w:tab characters')

  // The captured tab characters stay pinned to the model text.
  const drifted = parts()
  drifted.find(part => part.name === 'word/header1.xml').data = Buffer.from(
    drifted.find(part => part.name === 'word/header1.xml').data.toString().replace('<w:r><w:tab/></w:r><w:r><w:t>Middle</w:t></w:r>', ''))
  assert.throws(() => renderSourceOwnedStoryPreview(drifted, story(), 'a'.repeat(64)), /run text changed/)
  pass('a dropped source tab refuses instead of re-flowing the measured line')

  // ── Authored round trip: w:tab serialization, proof and re-import ──
  const authoredParts = parts()
  const ctx = rich.wordStoryRichContext(authoredParts, W)
  const authored = rich.authorRichWordStoryPart(authoredParts, {
    kind: 'header', variant: 'default', model: { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-1', wordParagraphFormat: { version: 1, tabs: [
        { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right', leader: 'dot' }
      ] } }, content: [{ type: 'text', text: 'Left\tRight' }] },
      { type: 'paragraph', attrs: { blockId: 'p-2' }, content: [{ type: 'text', text: 'Plain' }] }
    ] }
  }, ctx)
  const authoredXml = authored.bytes.toString('utf8')
  assert.match(authoredXml, /<w:t>Left<\/w:t><w:tab\/><w:t>Right<\/w:t>/)
  assert.equal(authoredXml.includes('\t'), false)
  assert.match(authoredXml, /<w:tabs><w:tab w:pos="1440" w:val="left"\/><w:tab w:pos="4320" w:val="right" w:leader="dot"\/><\/w:tabs>/)
  assert.deepEqual(authored.proof.tabCharacters, [1, 0])
  const reimported = rich.importRichWordStoryPart(authored.bytes, null, ctx)
  assert.equal(reimported.content[0].content[0].text, 'Left\tRight')
  assert.deepEqual(reimported.content[0].attrs.wordParagraphFormat.tabs, [
    { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right', leader: 'dot' }
  ])
  assert.throws(() => rich.verifyRichStoryModelCorrespondence(
    { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p-1' }, content: [{ type: 'text', text: 'LeftRight' }] }] },
    authored.proof, []), /tab characters do not match/)
  pass('authored tabs serialize as w:tab, prove per paragraph and re-import exactly')

  // ── Expanded tab layout: bar rules, cleared stops and the package default interval ──
  const expandedParts = parts()
  expandedParts.push({ name: 'word/settings.xml', data: Buffer.from(
    `<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="1440"/></w:settings>`) })
  expandedParts.find(part => part.name === 'word/styles.xml').data = Buffer.from(
    expandedParts.find(part => part.name === 'word/styles.xml').data.toString().replace('</w:styles>',
      '<w:style w:type="paragraph" w:styleId="Barred"><w:pPr><w:tabs>' +
      '<w:tab w:val="bar" w:pos="720"/><w:tab w:val="left" w:pos="2160"/><w:tab w:val="right" w:pos="5760"/>' +
      '</w:tabs></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Cleared"><w:pPr><w:tabs>' +
      '<w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="5760"/></w:tabs></w:pPr></w:style></w:styles>'))
  expandedParts.push({ name: 'word/header2.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}">` +
    // Bar rule at 720 twips (48px), one tab to the 2160 left stop, one to the 5760 right stop.
    '<w:p><w:pPr><w:pStyle w:val="Barred"/></w:pPr>' +
    '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>C</w:t></w:r></w:p>' +
    // No modeled stops: both tabs advance by the package default interval (1440 twips = 96px).
    '<w:p><w:r><w:t>X</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Y</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Z</w:t></w:r></w:p>' +
    // The direct clear removes the inherited 1440 stop, so the tab lands on 5760.
    '<w:p><w:pPr><w:pStyle w:val="Cleared"/><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs></w:pPr>' +
    '<w:r><w:t>D</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>E</w:t></w:r></w:p>' +
    '</w:hdr>') })
  const expandedStory = { version: 1, stories: [{ kind: 'header', variant: 'default', partName: 'word/header2.xml',
    relationshipId: 'h2', checksum: 'sha256:' + 'b'.repeat(64), model: { type: 'doc', content: [
      { type: 'paragraph', attrs: { styleId: 'Barred' }, content: [{ type: 'text', text: 'A\tB\tC' }] },
      { type: 'paragraph', attrs: {}, content: [{ type: 'text', text: 'X\tY\tZ' }] },
      { type: 'paragraph', attrs: { styleId: 'Cleared', wordParagraphFormat: { version: 1, tabs: [
        { position: 1440, alignment: 'clear' }
      ] } }, content: [{ type: 'text', text: 'D\tE' }] }
    ] } }] }
  const expandedHtml = renderSourceOwnedStoryPreview(expandedParts, expandedStory, 'a'.repeat(64)).html[0]
  assert.match(expandedHtml, /data-word-tab-stops="144:left,384:right" data-word-tab-spans="3" data-word-tab-bars="48"/)
  assert.match(expandedHtml, /data-word-tab-bar="48" style="position:absolute;left:48px/)
  assert.match(expandedHtml, /data-word-tab-stops="96:left,192:left" data-word-tab-spans="3" data-word-tab-default-interval="96"/)
  assert.match(expandedHtml, /data-word-tab-stops="384:right"/)
  pass('bar rules, cleared stops and the package default tab interval render with provenance')

  // ── Measured geometry through the real print gate in a real browser ──
  const executablePath = chromiumExecutable()
  if (!executablePath) {
    console.log('GEOMETRY MODE: unavailable (no Chromium/Chrome/Edge executable found)')
    console.log(`STORY TAB SMOKE INCOMPLETE (${checks.length} checks, artifacts ${root})`)
    process.exitCode = 2
  } else {
    const browser = await chromium.launch({ headless: true, executablePath })
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
      await page.setContent('<!doctype html><html><body></body></html>')
      await page.addScriptTag({ path: join(webDir, 'renderer', 'utils', 'word-story-preview-fit.mjs') })
      const sheet = (storyHtml) => '<!doctype html><html><head><meta charset="utf-8"/><style>' +
        'body{margin:0;font-family:Arial,sans-serif;font-size:14.666666666666666px}' +
        '.sheet{position:relative;width:816px;height:1056px;background:#fff}' +
        '.lexicon-page-content{position:absolute;left:96px;top:96px;width:624px}' +
        '</style></head><body><div class="sheet"><div class="lexicon-page-content">' + storyHtml + '</div></div></body></html>'
      const verified = await page.evaluate(async (documentHtml) => {
        const gate = window.LexiconStoryTab.verifyWordStoryPreviewFit
        await gate(documentHtml, new AbortController().signal)
        const measured = await (async () => {
          const frame = document.createElement('iframe')
          frame.style.cssText = 'position:fixed;left:-100000px;width:1200px;height:1200px;border:0'
          await new Promise(resolve => { frame.onload = resolve; frame.srcdoc = documentHtml; document.body.appendChild(frame) })
          const doc = frame.contentDocument
          const paragraph = doc.querySelector('[data-word-tab-stops]')
          const box = paragraph.getBoundingClientRect()
          const spans = Array.from(paragraph.querySelectorAll('[data-word-tab-anchor]')).map(element => {
            const rect = element.getBoundingClientRect()
            return { anchor: element.getAttribute('data-word-tab-anchor'), position: Number(element.getAttribute('data-word-tab-stop')),
              left: rect.left - box.left, right: rect.right - box.left }
          })
          frame.remove()
          return spans
        })()
        return measured
      }, sheet(html))
      assert.equal(verified.length, 5)
      // Every placement sits on its modeled stop, which is what the gate proves.
      assert.ok(Math.abs(verified[0].left - 0) <= 1, JSON.stringify(verified[0]))
      assert.ok(Math.abs(verified[1].left - 96) <= 1, JSON.stringify(verified[1]))
      assert.ok(Math.abs(verified[2].right - 384) <= 1, JSON.stringify(verified[2]))
      assert.ok(Math.abs(verified[3].right - 576) <= 1, JSON.stringify(verified[3]))
      assert.ok(Math.abs(verified[4].left - 576) <= 1, JSON.stringify(verified[4]))
      assert.ok(verified[4].right > verified[4].left, JSON.stringify(verified[4]))
      pass(`real browser geometry matches every modeled stop (${verified.map(span => `${span.anchor}@${span.position}`).join(', ')})`)

      // The gate is not vacuous: a drifted interval must refuse.
      const driftedColumns = html.replace('grid-template-columns:96px 288px 192px auto',
        'grid-template-columns:96px 388px 192px auto')
      assert.notEqual(driftedColumns, html)
      const refusal = await page.evaluate(async (documentHtml) => {
        try {
          await window.LexiconStoryTab.verifyWordStoryPreviewFit(documentHtml, new AbortController().signal)
          return null
        } catch (error) { return String(error && error.message || error) }
      }, sheet(driftedColumns))
      assert.match(String(refusal), /not verified for printing|not at its modeled tab stop/)
      pass(`a drifted tab interval is refused by the real print gate (${refusal})`)

      // And a tabbed paragraph outside a measured page must refuse too.
      const outside = await page.evaluate(async (storyHtml) => {
        try {
          await window.LexiconStoryTab.verifyWordStoryPreviewFit('<!doctype html><html><body>' + storyHtml + '</body></html>',
            new AbortController().signal)
          return null
        } catch (error) { return String(error && error.message || error) }
      }, html)
      assert.match(String(outside), /outside a measured page/)
      pass('a tabbed paragraph outside a measured page is refused')

      // The expanded constructs pass the same gate with their real geometry.
      await page.evaluate(async (documentHtml) => {
        await window.LexiconStoryTab.verifyWordStoryPreviewFit(documentHtml, new AbortController().signal)
      }, sheet(expandedHtml))
      pass('bar rules, default-interval and cleared-stop geometry pass the real print gate')

      for (const rtl of [false, true]) {
        const source = parts()
        const side = rtl ? 'right' : 'left'
        source.find(part => part.name === 'word/header1.xml').data = Buffer.from(
          `<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="1080"/></w:tabs>` +
          `${rtl ? '<w:bidi/>' : ''}<w:ind w:${side}="720" w:hanging="360"/></w:pPr>` +
          '<w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t><w:tab/><w:t>D</w:t></w:r></w:p></w:hdr>')
        const heading = story()
        heading.stories[0].model.content = [{
          type: 'paragraph',
          attrs: { wordParagraphFormat: { version: 1, [side]: 720, hanging: 360, ...(rtl ? { bidi: true } : {}),
            tabs: [{ position: 1080, alignment: 'left' }] } },
          content: [{ type: 'text', text: 'A\tB' }, { type: 'hardBreak' }, { type: 'text', text: 'C\tD' }]
        }]
        const rendered = renderSourceOwnedStoryPreview(source, heading, 'a'.repeat(64)).html[0]
        const starts = await page.evaluate(async ({ markup, side }) => {
          await window.LexiconStoryTab.verifyWordStoryPreviewFit(markup, new AbortController().signal)
          const frame = document.createElement('iframe')
          frame.width = '1000'
          await new Promise(resolve => { frame.onload = resolve; frame.srcdoc = markup; document.body.appendChild(frame) })
          const content = frame.contentDocument.querySelector('.lexicon-page-content')
          const edge = content.getBoundingClientRect()[side]
          const offsets = Array.from(content.querySelectorAll('.word-story-tab-line'), line =>
            Math.round(Math.abs(line.getBoundingClientRect()[side] - edge)))
          frame.remove()
          return offsets
        }, { markup: sheet(rendered), side })
        assert.deepEqual(starts, [24, 48])
        pass(`${rtl ? 'RTL' : 'LTR'} hanging lines begin 360 and 720 twips from the ${side} edge`)
      }

      // A drifted bar rule is refused just like a drifted stop.
      const driftedBar = expandedHtml.replace('data-word-tab-bar="48" style="position:absolute;left:48px',
        'data-word-tab-bar="48" style="position:absolute;left:64px')
      assert.notEqual(driftedBar, expandedHtml)
      const barRefusal = await page.evaluate(async (documentHtml) => {
        try {
          await window.LexiconStoryTab.verifyWordStoryPreviewFit(documentHtml, new AbortController().signal)
          return null
        } catch (error) { return String(error && error.message || error) }
      }, sheet(driftedBar))
      assert.match(String(barRefusal), /bar tab rule is not verified/)
      pass(`a drifted bar rule is refused by the real print gate (${barRefusal})`)

      // Soft-wrapped multi-line tab paragraphs wrap within their tab interval and
      // pass the real browser geometry gate across multiple measured client rects.
      const wrappedParts = parts()
      wrappedParts.push({
        name: 'word/header3.xml',
        data: Buffer.from(`<w:hdr xmlns:w="${W}">` +
          '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>' +
          '<w:r><w:t>Summary</w:t></w:r><w:r><w:tab/></w:r>' +
          '<w:r><w:t>' + 'This tabbed header paragraph soft wraps across multiple lines inside the trailing tab column while staying bounded by the page margins. '.repeat(2).trim() + '</w:t></w:r>' +
          '</w:p></w:hdr>')
      })
      const wrappedStory = {
        version: 1,
        stories: [{
          kind: 'header',
          variant: 'default',
          partName: 'word/header3.xml',
          relationshipId: 'h3',
          checksum: 'sha256:' + 'c'.repeat(64),
          model: {
            type: 'doc',
            content: [{
              type: 'paragraph',
              attrs: {
                wordParagraphFormat: {
                  version: 1,
                  tabs: [{ position: 1440, alignment: 'left' }]
                }
              },
              content: [{
                type: 'text',
                text: 'Summary\t' + 'This tabbed header paragraph soft wraps across multiple lines inside the trailing tab column while staying bounded by the page margins. '.repeat(2).trim()
              }]
            }]
          }
        }]
      }
      const wrappedHtml = renderSourceOwnedStoryPreview(wrappedParts, wrappedStory, 'a'.repeat(64)).html[0]
      assert.match(wrappedHtml, /data-word-tab-wrappable="true"/)
      const wrappedMeasured = await page.evaluate(async (documentHtml) => {
        await window.LexiconStoryTab.verifyWordStoryPreviewFit(documentHtml, new AbortController().signal)
        const frame = document.createElement('iframe')
        frame.style.cssText = 'position:fixed;left:-100000px;width:1200px;height:1200px;border:0'
        await new Promise(resolve => { frame.onload = resolve; frame.srcdoc = documentHtml; document.body.appendChild(frame) })
        const doc = frame.contentDocument
        const paragraph = doc.querySelector('[data-word-tab-stops]')
        const box = paragraph.getBoundingClientRect()
        const spans = Array.from(paragraph.querySelectorAll('[data-word-tab-anchor]')).map(el => {
          const range = doc.createRange()
          range.selectNodeContents(el)
          return {
            anchor: el.getAttribute('data-word-tab-anchor'),
            stop: Number(el.getAttribute('data-word-tab-stop')),
            lines: Array.from(range.getClientRects()).map(r => ({ left: r.left - box.left, right: r.right - box.left }))
          }
        })
        frame.remove()
        return spans
      }, sheet(wrappedHtml))
      assert.equal(wrappedMeasured.length, 2)
      assert.ok(wrappedMeasured[1].lines.length >= 2, `Expected multi-line wrap, got ${JSON.stringify(wrappedMeasured[1])}`)
      assert.ok(wrappedMeasured[1].lines.every(line => line.left >= 95 && line.right <= 625), JSON.stringify(wrappedMeasured[1]))
      pass(`wrapped multi-line tab paragraph soft-wraps across ${wrappedMeasured[1].lines.length} lines and passes the real print gate`)
    } finally {
      await browser.close()
    }
    console.log(`STORY TAB SMOKE PASSED (${checks.length} checks, artifacts ${root})`)
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
