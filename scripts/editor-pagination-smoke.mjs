// Real editable overflow/manual pages, without changing canonical content.
import { _electron } from 'playwright-core'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import AdmZip from 'adm-zip'
const root = mkdtempSync(resolve('tmp/editor-pagination-')), profile = join(root, 'profile')
mkdirSync(profile)
const app = await _electron.launch({
  executablePath: resolve('node_modules/electron/dist/electron.exe'),
  args: [resolve('out/main/index.js')], env: { ...process.env, LEXICON_USER_DATA_DIR: profile }, timeout: 60000
})
const report = { artifacts: root, checks: [] }
let page
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
try {
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor &&
    document.querySelector('.tiptap').dataset.editorPageCount === '1')
  const editor = page.locator('.tiptap').first()
  await editor.click()
  const text = 'A long editable paragraph must continue onto another visible sheet. '.repeat(180)
  await page.keyboard.insertText(text)
  const canonical = await editor.evaluate(el => JSON.stringify(el.editor.getJSON()))
  await page.waitForFunction(() => Number(document.querySelector('.tiptap').dataset.editorPageCount) >= 2)
  await page.waitForTimeout(500)
  assert.equal(await editor.evaluate(el => JSON.stringify(el.editor.getJSON())), canonical)
  const layout = await editor.evaluate(el => {
    const box = el.getBoundingClientRect()
    return {
      pages: Number(el.dataset.editorPageCount), height: box.height,
      gaps: [...el.querySelectorAll('[data-editor-page-gap]')].map(gap => ({
        top: gap.getBoundingClientRect().top - box.top, height: gap.getBoundingClientRect().height
      })),
      background: getComputedStyle(el).backgroundImage,
      html: el.editor.getHTML()
    }
  })
  report.layout = { ...layout, html: undefined }
  assert(layout.gaps.length > 0 && layout.gaps.every(gap => gap.height >= 24))
  assert(layout.background.includes('repeating-linear-gradient'))
  assert(!layout.html.includes('editor-page-gap') && !canonical.includes('editorPageGap'))
  assert.match(await page.locator('.editor-footer-center').innerText(), new RegExp(`${layout.pages} pages`))
  pass('Actual typed overflow creates page sheets/gaps and measured footer count without canonical or HTML changes')
  await page.locator('.editor-content').evaluate(el => { el.scrollTop = 800 })
  await page.screenshot({ path: join(root, 'overflow-gap.png') })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 800))
  await page.waitForTimeout(400)
  assert.equal(await editor.evaluate(el => JSON.stringify(el.editor.getJSON())), canonical)
  pass('Window resize leaves the canonical long paragraph unchanged')
  const target = join(root, 'overflow.docx')
  await app.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
  }, target)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As/ }).click()
  await page.waitForFunction(() => document.querySelector('.editor-footer').innerText.includes('Saved'))
  assert(existsSync(target))
  const xml = new AdmZip(readFileSync(target)).getEntry('word/document.xml').getData().toString()
  assert(!/<w:br[^>]*w:type="page"/.test(xml) && !xml.includes('editor-page-gap'))
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => Number(document.querySelector('.tiptap').dataset.editorPageCount) >= 2)
  await page.waitForTimeout(400)
  assert.equal((await editor.evaluate(el => el.editor.getText())).trim(), text.trim())
  assert(!(await editor.evaluate(el => el.editor.getJSON())).content.some(node => node.type === 'pageBreak'))
  pass('Actual Save As/reopen retains long text and repaginates without storing artificial Word page breaks')
  await editor.click()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.insertText('Measured first page')
  await page.waitForFunction(() => document.querySelector('.tiptap').dataset.editorPageCount === '1')
  pass('Deleting overflowing content removes excess pages')
  await page.keyboard.press('Control+Enter')
  await page.keyboard.insertText('Measured second page')
  await page.waitForFunction(() => document.querySelector('.tiptap').dataset.editorPageCount === '2')
  const manual = await editor.evaluate(el => ({ json: el.editor.getJSON(), text: el.editor.getText(),
    gaps: el.querySelectorAll('[data-editor-page-gap]').length }))
  assert(manual.text.includes('Measured first page') && manual.text.includes('Measured second page'))
  assert(manual.json.content.some(node => node.type === 'pageBreak') && manual.gaps === 1)
  pass('Actual Ctrl+Enter places the second paragraph on a separate sheet with one visible gap')
  await page.locator('.editor-content').evaluate(el => { el.scrollTop = 800 })
  await page.screenshot({ path: join(root, 'manual-gap.png') })
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(200)
  assert(!(await editor.evaluate(el => el.editor.getText())).includes('Measured second page'))
  pass('Undo operates on user text, not pagination decoration transactions')
  // Long editable table: real page breaks at measured row boundaries.
  await page.evaluate(() => {
    const el = document.querySelector('.tiptap')
    const rows = Array.from({ length: 70 }, (_, row) => ({
      type: 'tableRow',
      content: Array.from({ length: 3 }, (_, column) => ({
        type: 'tableCell',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `Row ${row + 1} cell ${column + 1} measured content` }] }]
      }))
    }))
    el.editor.commands.setContent({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Table pagination' }] },
      { type: 'table', content: rows }
    ] })
  })
  await page.waitForFunction(() => Number(document.querySelector('.tiptap').dataset.editorPageCount) >= 2)
  await page.waitForTimeout(500)
  const tableCanonical = await editor.evaluate(el => JSON.stringify(el.editor.getJSON()))
  const tableLayout = await editor.evaluate(el => {
    const box = el.getBoundingClientRect()
    const relative = element => {
      const rect = element.getBoundingClientRect()
      return { top: rect.top - box.top, bottom: rect.bottom - box.top, height: rect.height }
    }
    return {
      pages: Number(el.dataset.editorPageCount),
      oversized: Number(el.dataset.editorPageOversized),
      gaps: [...el.querySelectorAll('[data-editor-page-gap]')].map(gap => ({
        tag: gap.tagName, kind: gap.dataset.editorPageGapKind ?? 'page', inTable: !!gap.closest('table'), ...relative(gap)
      })),
      rows: [...el.querySelectorAll('table tbody > tr')]
        .filter(row => !row.classList.contains('lexicon-editor-page-gap'))
        .map(relative),
      html: el.editor.getHTML()
    }
  })
  report.tableLayout = { ...tableLayout, html: undefined }
  assert(tableLayout.pages >= 2 && tableLayout.gaps.length > 0)
  assert(tableLayout.gaps.every(gap => gap.tag === 'TR' && gap.kind === 'row' && gap.inTable && gap.height >= 24))
  for (const gap of tableLayout.gaps) {
    assert(!tableLayout.rows.some(row => row.top < gap.bottom - 1 && row.bottom > gap.top + 1),
      'no measured table row may cross a painted page gap')
  }
  assert.equal(tableLayout.oversized, 0)
  assert.equal(await editor.evaluate(el => JSON.stringify(el.editor.getJSON())), tableCanonical)
  assert(!tableLayout.html.includes('editor-page-gap'))
  assert.match(await page.locator('.editor-footer-center').innerText(), new RegExp(`${tableLayout.pages} pages`))
  await page.locator('.editor-content').evaluate(el => { el.scrollTop = 900 })
  await page.screenshot({ path: join(root, 'table-row-gap.png') })
  pass('Long editable tables paginate at measured row boundaries with no row crossing a painted page gap')
  // Captured multi-section margins: per-section page bands, no uniform gradient.
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    const portrait = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
    editor.commands.setContent({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Section one measured text' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Section two measured text' }] }
    ] })
    editor.commands.command(({ tr, state }) => {
      let block = 0
      state.doc.forEach((node, offset) => {
        if (node.type.name === 'paragraph') tr.setNodeMarkup(offset, undefined, { ...node.attrs, wordBlock: block++ })
      })
      tr.setDocAttribute('wordSections', { version: 1, sections: [
        { version: 1, anchor: 0, layout: portrait },
        { version: 1, anchor: -1, layout: { ...portrait, top: 2880 } }
      ] })
      return true
    })
  })
  await page.waitForFunction(() => document.querySelector('.tiptap').dataset.editorPageHeterogeneous === 'true')
  await page.waitForTimeout(400)
  const sectionLayout = await editor.evaluate(el => ({
    pages: Number(el.dataset.editorPageCount),
    sections: Number(el.dataset.editorPageSections),
    limitations: el.dataset.editorPageLimitations ?? '',
    background: getComputedStyle(el).backgroundImage,
    gaps: el.querySelectorAll('[data-editor-page-gap]').length,
    bands: [...el.querySelectorAll('.lexicon-editor-page-gap-band')]
      .map(band => band.getBoundingClientRect().height)
  }))
  report.sectionLayout = sectionLayout
  assert.equal(sectionLayout.sections, 2)
  assert(sectionLayout.pages >= 2 && sectionLayout.gaps >= 1)
  assert(sectionLayout.bands.length >= 1 && sectionLayout.bands.every(height => height >= 1))
  assert.equal(sectionLayout.background, 'none')
  assert(!sectionLayout.limitations.includes('sectionWidthUnsupported'))
  await page.screenshot({ path: join(root, 'section-gap.png') })
  pass('Captured multi-section margins display per-section page bands without a uniform sheet gradient')
  // Long editable table with a repeated header row: display-only clones at
  // every row gap, strictly aria-hidden and outside the canonical model.
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    const rows = Array.from({ length: 70 }, (_, row) => ({
      type: 'tableRow',
      ...(row === 0 ? { attrs: { wordRepeatHeader: true } } : {}),
      content: Array.from({ length: 3 }, (_, column) => ({
        type: 'tableCell',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: row === 0 ? `Header ${column + 1}` : `Row ${row + 1} cell ${column + 1} measured content` }] }]
      }))
    }))
    editor.commands.setContent({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Repeated header table' }] },
      { type: 'table', content: rows }
    ] })
  })
  await page.waitForFunction(() => Number(document.querySelector('.tiptap').dataset.editorPageRepeatHeaders) >= 1)
  await page.waitForTimeout(500)
  const headerCanonical = await editor.evaluate(el => JSON.stringify(el.editor.getJSON()))
  const headerLayout = await editor.evaluate(el => ({
    repeats: Number(el.dataset.editorPageRepeatHeaders),
    limitations: el.dataset.editorPageLimitations ?? '',
    clones: [...el.querySelectorAll('[data-editor-page-repeat-header]')].map(clone => ({
      ariaHidden: clone.getAttribute('aria-hidden'),
      editable: clone.getAttribute('contenteditable'),
      rows: clone.querySelectorAll('tr').length,
      text: clone.textContent,
      inGap: !!(clone.closest('tr.lexicon-editor-page-gap') && clone.closest('td.lexicon-editor-page-gap-cell'))
    })),
    html: el.editor.getHTML()
  }))
  report.headerLayout = { ...headerLayout, html: undefined }
  assert(headerLayout.repeats >= 1 && headerLayout.clones.length === headerLayout.repeats)
  for (const clone of headerLayout.clones) {
    assert.equal(clone.ariaHidden, 'true')
    assert.equal(clone.editable, 'false')
    assert.equal(clone.rows, 1)
    assert(clone.text.includes('Header 1') && clone.inGap)
  }
  assert(headerLayout.limitations.includes('tableHeaderRepeatOverlay'))
  assert(!headerLayout.limitations.includes('tableHeaderRepeatUnsupported'))
  assert.equal(await editor.evaluate(el => JSON.stringify(el.editor.getJSON())), headerCanonical)
  assert(!headerLayout.html.includes('lexicon-editor-repeat-header'))
  await page.locator('.editor-content').evaluate(el => { el.scrollTop = 900 })
  await page.screenshot({ path: join(root, 'repeat-header-gap.png') })
  pass('Repeated table headers clone aria-hidden, non-editable header rows into row gaps without canonical changes')
  // Oversized single table row without cantSplit: splits mid-cell across page sheets
  // with companion cell spacers and zero canonical changes.
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    const leftParagraphs = Array.from({ length: 45 }, (_, idx) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `Mid-cell left paragraph ${idx + 1} with measured multi-page vertical height.` }]
    }))
    const rightParagraphs = Array.from({ length: 45 }, (_, idx) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `Mid-cell right paragraph ${idx + 1} aligned across the same split boundary.` }]
    }))
    editor.commands.setContent({
      type: 'doc',
      content: [{
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [
            { type: 'tableCell', content: leftParagraphs },
            { type: 'tableCell', content: rightParagraphs }
          ]
        }]
      }]
    })
  })
  await page.waitForFunction(() =>
    document.querySelectorAll('span.lexicon-editor-page-gap[data-editor-page-gap-kind="cell"]').length >= 1)
  await page.waitForTimeout(400)
  const cellSplitCanonical = await editor.evaluate(el => JSON.stringify(el.editor.getJSON()))
  const cellSplitLayout = await editor.evaluate(el => ({
    pages: Number(el.dataset.editorPageCount),
    oversized: Number(el.dataset.editorPageOversized),
    limitations: el.dataset.editorPageLimitations ?? '',
    cellGaps: el.querySelectorAll('span.lexicon-editor-page-gap[data-editor-page-gap-kind="cell"]').length,
    companions: el.querySelectorAll('[data-editor-page-gap-companion]').length,
    html: el.editor.getHTML()
  }))
  report.cellSplitLayout = { ...cellSplitLayout, html: undefined }
  assert(cellSplitLayout.pages >= 2 && cellSplitLayout.cellGaps >= 2 && cellSplitLayout.companions >= 1)
  assert.equal(cellSplitLayout.oversized, 0)
  assert(!cellSplitLayout.limitations.includes('tableRowOversized'))
  assert(!cellSplitLayout.limitations.includes('tableCellSplitUnsupported'))
  assert.equal(await editor.evaluate(el => JSON.stringify(el.editor.getJSON())), cellSplitCanonical)
  assert(!cellSplitLayout.html.includes('editor-page-gap'))
  pass('Oversized non-cantSplit table rows split mid-cell across page sheets with companion spacers and no canonical drift')
  // Unequal-width multi-column section: resolves w:col widths/spaces and applies
  // display-only column geometry without reporting sectionUnequalColumnsUnsupported.
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    const portrait = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Unequal multi-column section first paragraph.' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Unequal multi-column section second paragraph.' }] }
      ]
    })
    editor.commands.command(({ tr }) => {
      tr.setDocAttribute('wordSections', {
        version: 1,
        sections: [{
          version: 1,
          anchor: -1,
          layout: portrait,
          columns: {
            count: 2,
            equalWidth: false,
            separator: true,
            widths: [{ width: 3600, space: 720 }, { width: 5040 }]
          }
        }]
      })
      return true
    })
  })
  await page.waitForFunction(() =>
    document.querySelector('[data-editor-column-widths="240,336"]') !== null)
  await page.waitForTimeout(300)
  const unequalColLayout = await editor.evaluate(el => {
    const block = el.querySelector('[data-editor-columns="2"]')
    return {
      columnedSections: Number(el.dataset.editorPageColumnedSections),
      limitations: el.dataset.editorPageLimitations ?? '',
      widths: block?.getAttribute('data-editor-column-widths') ?? '',
      gaps: block?.getAttribute('data-editor-column-gaps') ?? '',
      offsets: block?.getAttribute('data-editor-column-offsets') ?? '',
      html: el.editor.getHTML()
    }
  })
  report.unequalColLayout = { ...unequalColLayout, html: undefined }
  assert.equal(unequalColLayout.columnedSections, 1)
  assert(!unequalColLayout.limitations.includes('sectionUnequalColumnsUnsupported'))
  assert.equal(unequalColLayout.widths, '240,336')
  assert.equal(unequalColLayout.gaps, '48')
  assert.equal(unequalColLayout.offsets, '0,288')
  assert(!unequalColLayout.html.includes('data-editor-column-widths'))
  pass('Unequal-width multi-column sections apply modeled w:col widths and gaps without canonical changes')
  // Exercise the exit prompt even when the last reopened fixture was clean.
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.insertContent('Unsaved close probe'))
  await page.waitForFunction(() => document.body.innerText.includes('Unsaved changes'))
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`Artifacts: ${root}`)
  const pid = app.process().pid
  // Closing the dirty test document opens the native unsaved-changes guard.
  // Select its explicit discard option instead of leaving the app at the prompt.
  await app.evaluate(({ dialog }) => {
    const showMessageBox = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0]
      const discard = options?.buttons?.indexOf("Don't Save") ?? -1
      if (options?.title === 'Unsaved changes' && discard >= 0) {
        return { response: discard, checkboxChecked: false }
      }
      return showMessageBox(...args)
    }
  })
  const closed = await Promise.race([
    app.close().then(() => true).catch(() => false),
    new Promise(resolve => setTimeout(() => resolve(false), 8000))
  ])
  if (!closed && pid) spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  assert(closed, 'Pagination smoke must exit normally after choosing Don’t Save')
}
