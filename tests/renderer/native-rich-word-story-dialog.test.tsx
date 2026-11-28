// @vitest-environment jsdom
/**
 * Component tests for NativeRichWordStoryDialog: real React component, real
 * shared validators. Controls must select captured catalog identities (style
 * ids, numbering ids, trusted media checksums) and bounded table geometry —
 * never raw JSON — and submit a validated `wordRichStory` request.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import {
  buildRichStoryModel, NativeRichWordStoryDialog, richStoryDraftsFromModel
} from '../../src/renderer/components/NativeRichWordStoryDialog'
import { isWordStoryRichModel, WORD_STORY_IMAGE_NODE, WORD_STORY_TABLE_NODE } from '../../src/shared/word-story-rich'
import { isWordRichStoryRequest, type WordRichStoryCatalogs, type WordRichStoryRequest } from '../../src/shared/word-story-rich-request'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PNG_SHA = 'sha256:' + 'cd'.repeat(32)
function requestModel(request: WordRichStoryRequest): Record<string, unknown> {
  if (!('model' in request.operation)) throw new Error('Expected a rich content operation')
  return request.operation.model
}

const catalogs = (): WordRichStoryCatalogs => ({
  styles: [
    { styleId: 'Normal', type: 'paragraph', name: 'Normal' },
    { styleId: 'Heading1', type: 'paragraph', name: 'heading 1' },
    { styleId: 'Emphasis', type: 'character', name: 'Emphasis' },
    { styleId: 'TableGrid', type: 'table', name: 'Table Grid' }
  ],
  numbering: [{ numId: 1, levels: 3 }],
  media: [{ checksum: PNG_SHA, mediaType: 'image/png', label: 'Logo (PNG)' }]
})

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

const testInput = (testid: string, scope: ParentNode = document): HTMLInputElement | HTMLTextAreaElement =>
  scope.querySelector(`[data-testid="${testid}"]`) as HTMLInputElement

async function setText(testid: string, value: string, scope: ParentNode = document): Promise<void> {
  const input = testInput(testid, scope)
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function choose(testid: string, optionText: string, scope: ParentNode = document): Promise<void> {
  const hidden = testInput(testid, scope)
  const combobox = hidden.closest('.MuiTextField-root')!.querySelector('[role="combobox"]') as HTMLElement
  await act(async () => { combobox.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  await act(async () => {
    const option = Array.from(document.querySelectorAll('[role="option"]'))
      .find(candidate => candidate.textContent === optionText) as HTMLElement
    expect(option, `option "${optionText}"`).toBeTruthy()
    option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

async function click(testid: string, scope: ParentNode = document): Promise<void> {
  await act(async () => {
    testInput(testid, scope).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('NativeRichWordStoryDialog real controls', () => {
  it('edits and inserts text around protected breaks, fields and images without moving the atoms', async () => {
    const field = { type: 'wordField', attrs: { kind: 'page', cached: '4' } }
    const image = { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: PNG_SHA, mediaType: 'image/png', width: 32, height: 16 } }
    const lineBreak = { type: 'hardBreak', marks: [{ type: 'bold' }] }
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open catalogs={catalogs()} onClose={() => {}}
      captured={{ kind: 'header', variant: 'default', model: { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'A', marks: [{ type: 'bold' }] }, lineBreak, { type: 'text', text: 'B' },
        field, { type: 'text', text: 'C' }, image
      ] }] } }} onSubmit={request => submitted.push(request)} />))
    await setText('rich-story-inline-0-text-2', 'Edited')
    await click('rich-story-inline-0-insert-3')
    await setText('rich-story-inline-0-text-3', 'Inserted')
    await click('rich-story-inline-0-up-3')
    expect(testInput('rich-story-inline-0-up-2').disabled).toBe(true)
    await setText('rich-story-inline-0-from', '0')
    await setText('rich-story-inline-0-to', '1')
    await click('rich-story-inline-0-clear')
    await click('rich-story-submit')
    expect((requestModel(submitted[0]).content as any[])[0].content).toEqual([
      { type: 'text', text: 'A' }, lineBreak, { type: 'text', text: 'Inserted' },
      { type: 'text', text: 'Edited' }, field, { type: 'text', text: 'C' }, image
    ])
  })
  it('exposes insertion, adjacent reordering and partial-range formatting on ordinary text', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open catalogs={catalogs()} onClose={() => {}}
      captured={{ kind: 'header', variant: 'default', model: { type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AB' }] }] } }}
      onSubmit={request => submitted.push(request)} />))
    await click('rich-story-advanced-0')
    await click('rich-story-inline-0-append')
    await setText('rich-story-inline-0-text-1', 'CD')
    await click('rich-story-inline-0-up-1')
    await choose('rich-story-inline-0-format', 'italic')
    await click('rich-story-inline-0-apply')
    await click('rich-story-submit')
    expect((requestModel(submitted[0]).content as any[])[0].content).toEqual([
      { type: 'text', text: 'C', marks: [{ type: 'italic' }] },
      { type: 'text', text: 'D' }, { type: 'text', text: 'AB' }
    ])
  })
  it('authors range color, verified images and typed fields with explicit object movement', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open catalogs={catalogs()} onClose={() => {}}
      onSubmit={request => submitted.push(request)} />))
    await setText('rich-story-text-0', 'AB')
    await click('rich-story-advanced-0')
    await choose('rich-story-inline-0-format', 'color')
    await setText('rich-story-inline-0-value', '#123456')
    await click('rich-story-inline-0-apply')
    await choose('rich-story-inline-0-object-image', 'Logo (PNG)')
    await click('rich-story-inline-0-object-insert')
    await click('rich-story-inline-0-object-down-0')
    await choose('rich-story-inline-0-object-kind', 'NUMPAGES')
    await click('rich-story-inline-0-object-insert')
    await click('rich-story-submit')
    const content = (requestModel(submitted[0]).content as any[])[0].content
    expect(content[0]).toEqual({ type: 'wordField', attrs: { kind: 'numPages', cached: '1' } })
    expect(content[1].marks).toContainEqual({ type: 'textStyle', attrs: { color: '#123456' } })
    expect(content[2].type).toBe('wordStoryImage')
  })
  it('authors a combined rectangular merge with cell borders/shading and can split without losing paragraphs', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open catalogs={catalogs()} onClose={() => {}}
      onSubmit={request => submitted.push(request)} />))
    await click('rich-story-add-table')
    await setText('rich-story-cell-1-0-0', 'A')
    await setText('rich-story-cell-1-0-1', 'B')
    await setText('rich-story-cell-1-1-0', 'C')
    await setText('rich-story-cell-1-1-1', 'D')
    await setText('rich-story-cells-1-end-row', '1')
    await click('rich-story-cells-1-merge')
    expect(testInput('rich-story-table-columns-1').disabled).toBe(true)
    await click('rich-story-cells-1-shade')
    await click('rich-story-cells-1-border')
    await click('rich-story-submit')
    const table = (requestModel(submitted[0]).content as any[])[1]
    expect(table.content[0].content[0].attrs).toMatchObject({ colSpan: 2, verticalMerge: 'restart',
      shading: { fill: '#FFFF00' }, borders: { top: { style: 'single', size: 4 } } })
    expect(table.content[1].content[0].attrs).toMatchObject({ colSpan: 2, verticalMerge: 'continue',
      shading: { fill: '#FFFF00' }, borders: { bottom: { size: 4 } } })
    expect(table.content[0].content[0].content.map((p: any) => p.content?.[0]?.text)).toEqual(['A', 'B', 'C', 'D'])
    await click('rich-story-cells-1-split')
    await click('rich-story-submit')
    expect((requestModel(submitted[1]).content as any[])[1].content[0].content).toHaveLength(2)
  })
  it('edits styled multi-paragraph cells locally, preserving marks and identities until the outer review', async () => {
    const submitted: WordRichStoryRequest[] = []
    const layout = { width: { type: 'pct', value: '3750' }, grid: ['3000'],
      cells: [[{ type: 'dxa', value: '3000' }]], rows: [{ height: { value: '480', rule: 'exact' }, cantSplit: true }] }
    const captured = { type: 'doc', content: [{ type: WORD_STORY_TABLE_NODE, attrs: { blockId: 'table', layout },
      content: [{ type: 'wordStoryTableRow', content: [{ type: 'wordStoryTableCell', content: [
        { type: 'paragraph', attrs: { blockId: 'c1', styleId: 'Heading1' },
          content: [{ type: 'text', text: 'Cell', marks: [{ type: 'bold' }] }] },
        { type: 'paragraph', attrs: { blockId: 'c2' }, content: [{ type: 'text', text: 'Second' }] }
      ] }] }] }] }
    await act(async () => root.render(<NativeRichWordStoryDialog open catalogs={catalogs()} onClose={() => {}}
      captured={{ kind: 'header', variant: 'default', model: captured }} onSubmit={request => submitted.push(request)} />))
    expect(testInput('rich-story-table-rows-0').disabled).toBe(true)
    expect(testInput('rich-story-table-columns-0').disabled).toBe(true)
    expect(testInput('rich-story-remove-0').disabled).toBe(true)
    await click('rich-story-edit-cell-0-0-0')
    const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).at(-1)!
    expect(testInput('rich-story-add-table', dialog).disabled).toBe(true)
    expect((testInput('rich-story-pagefield-0', dialog) as HTMLInputElement).disabled).toBe(true)
    await setText('rich-story-text-0', 'Edited cell', dialog)
    await choose('rich-story-align-0', 'right', dialog)
    await choose('rich-story-style-1', 'heading 1', dialog)
    await click('rich-story-submit', dialog)
    expect(submitted).toHaveLength(0)
    await click('rich-story-edit-cell-0-0-0')
    const reopened = Array.from(document.querySelectorAll('[role="dialog"]')).at(-1)!
    await setText('rich-story-text-0', 'Discard me', reopened)
    await click('rich-story-cancel', reopened)
    await click('rich-story-submit')
    const cell = (requestModel(submitted[0]).content as any[])[0].content[0].content[0]
    expect((requestModel(submitted[0]).content as any[])[0].attrs.layout).toEqual(layout)
    expect(cell.content).toEqual([
      { type: 'paragraph', attrs: { blockId: 'c1', styleId: 'Heading1', textAlign: 'right' },
        content: [{ type: 'text', text: 'Edited cell', marks: [{ type: 'bold' }] }] },
      { type: 'paragraph', attrs: { blockId: 'c2', styleId: 'Heading1' }, content: [{ type: 'text', text: 'Second' }] }
    ])
  })
  it('builds a typed create request from style/list/media/table controls', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => {
      root.render(<NativeRichWordStoryDialog open onClose={() => undefined} catalogs={catalogs()}
        onSubmit={request => submitted.push(request)} />)
    })
    await setText('rich-story-text-0', 'Quarterly report')
    await choose('rich-story-style-0', 'heading 1')
    await choose('rich-story-list-0', 'List 1')
    await choose('rich-story-ilvl-0', '1')
    await choose('rich-story-align-0', 'center')
    await choose('rich-story-image-0', 'Logo (PNG)')
    await setText('rich-story-image-width-0', '32')
    await setText('rich-story-image-height-0', '16')
    await setText('rich-story-image-alt-0', 'Logo')
    await click('rich-story-pagefield-0')
    await click('rich-story-add-table')
    await choose('rich-story-table-style-1', 'Table Grid')
    await setText('rich-story-table-rows-1', '2')
    await setText('rich-story-table-columns-1', '3')
    await setText('rich-story-cell-1-0-1', 'Cell B1')
    expect(document.querySelector('[data-testid="rich-story-summary"]')!.textContent).toContain('1 table(s)')
    await click('rich-story-submit')
    expect(submitted).toHaveLength(1)
    const request = submitted[0]
    expect(isWordRichStoryRequest(request)).toBe(true)
    expect(request.operation).toMatchObject({ op: 'create', kind: 'header', variant: 'default' })
    const model = requestModel(request)
    expect(isWordStoryRichModel(model)).toBe(true)
    const [paragraph, table] = model.content as Array<Record<string, unknown>>
    expect(paragraph.attrs).toMatchObject({ styleId: 'Heading1', textAlign: 'center',
      wordNumbering: { numId: 1, ilvl: 1 } })
    const inline = paragraph.content as Array<Record<string, unknown>>
    expect(inline[0]).toEqual({ type: 'text', text: 'Quarterly report' })
    expect(inline[1]).toEqual({ type: WORD_STORY_IMAGE_NODE,
      attrs: { checksum: PNG_SHA, mediaType: 'image/png', width: 32, height: 16, alt: 'Logo' } })
    expect(inline[2]).toEqual({ type: 'wordField', attrs: { kind: 'page', cached: '1' } })
    expect(table.type).toBe(WORD_STORY_TABLE_NODE)
    expect(table.attrs).toMatchObject({ styleId: 'TableGrid' })
    const rows = table.content as Array<{ content: Array<{ content: Array<Record<string, unknown>> }> }>
    expect(rows).toHaveLength(2)
    expect(rows[0].content).toHaveLength(3)
    expect(rows[0].content[1].content[0].content).toEqual([{ type: 'text', text: 'Cell B1' }])
    expect(rows[1].content[2].content[0]).toEqual({ type: 'paragraph' })
  })

  it('builds an update request bound to the captured slot', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => {
      root.render(<NativeRichWordStoryDialog open onClose={() => undefined} catalogs={catalogs()}
        captured={{ kind: 'footer', variant: 'even' }} onSubmit={request => submitted.push(request)} />)
    })
    // Captured slot is fixed: kind/variant selects are disabled in update mode.
    expect((testInput('rich-story-op') as HTMLInputElement).value).toBe('update')
    const kindCombobox = testInput('rich-story-kind').closest('.MuiTextField-root')!
      .querySelector('[role="combobox"]')!
    expect(kindCombobox.getAttribute('aria-disabled')).toBe('true')
    await setText('rich-story-text-0', 'Footer text')
    await click('rich-story-submit')
    expect(submitted).toHaveLength(1)
    expect(submitted[0].operation).toMatchObject({ op: 'update', kind: 'footer', variant: 'even' })
    expect(isWordRichStoryRequest(submitted[0])).toBe(true)
  })

  it('keeps section-selected editing targeted and cannot switch it to global creation', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open onClose={() => undefined}
      catalogs={catalogs()} section={2} captured={{ kind: 'header', variant: 'default',
        model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Selected' }] }] } }}
      onSubmit={request => submitted.push(request)} />))
    expect(testInput('rich-story-op').closest('.MuiTextField-root')!.querySelector('[role="combobox"]')!
      .getAttribute('aria-disabled')).toBe('true')
    await setText('rich-story-text-0', 'Edited selected')
    await click('rich-story-submit')
    expect(submitted[0].operation).toMatchObject({ op: 'update', section: 2, kind: 'header', variant: 'default' })
    expect(isWordRichStoryRequest(submitted[0])).toBe(true)
  })

  it('preloads a captured model into the controls and round-trips it unchanged', async () => {
    const capturedModel = { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-1', styleId: 'Heading1', wordNumbering: { numId: 1, ilvl: 1 },
        textAlign: 'center' }, content: [
        { type: 'text', text: 'Captured heading' },
        { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: PNG_SHA, mediaType: 'image/png', width: 32, height: 16,
          alt: 'Logo' } },
        { type: 'wordField', attrs: { kind: 'page', cached: '4' } }
      ] },
      { type: WORD_STORY_TABLE_NODE, attrs: { blockId: 't-1', styleId: 'TableGrid' }, content: [
        { type: 'wordStoryTableRow', content: [
          { type: 'wordStoryTableCell', content: [
            { type: 'paragraph', attrs: { blockId: 'c-1' }, content: [{ type: 'text', text: 'Cell A' }] }] },
          { type: 'wordStoryTableCell', content: [{ type: 'paragraph', attrs: { blockId: 'c-2' } }] }
        ] }
      ] }
    ] }
    const submitted: WordRichStoryRequest[] = []
    await act(async () => {
      root.render(<NativeRichWordStoryDialog open onClose={() => undefined} catalogs={catalogs()}
        captured={{ kind: 'header', variant: 'default', model: capturedModel }}
        onSubmit={request => submitted.push(request)} />)
    })
    // Controls show the captured values.
    expect(testInput('rich-story-text-0').value).toBe('Captured heading')
    expect(testInput('rich-story-style-0').value).toBe('Heading1')
    expect(testInput('rich-story-list-0').value).toBe('1')
    expect(testInput('rich-story-ilvl-0').value).toBe('1')
    expect(testInput('rich-story-align-0').value).toBe('center')
    expect(testInput('rich-story-image-0').value).toBe(PNG_SHA)
    expect(testInput('rich-story-image-width-0').value).toBe('32')
    expect(testInput('rich-story-image-alt-0').value).toBe('Logo')
    expect((testInput('rich-story-pagefield-0') as HTMLInputElement).checked).toBe(true)
    expect(testInput('rich-story-table-style-1').value).toBe('TableGrid')
    expect(testInput('rich-story-table-rows-1').value).toBe('1')
    expect(testInput('rich-story-cell-1-0-0').value).toBe('Cell A')
    // Submitting without edits reproduces the captured model exactly.
    await click('rich-story-submit')
    expect(submitted).toHaveLength(1)
    expect(submitted[0].operation).toMatchObject({ op: 'update', kind: 'header', variant: 'default' })
    expect(requestModel(submitted[0])).toEqual(capturedModel)
  })

  it('edits uniformly marked text through real controls without losing captured formatting', async () => {
    const marks = [{ type: 'bold' }, { type: 'italic' },
      { type: 'textStyle', attrs: { characterStyleId: 'Emphasis', color: '#123456' } }]
    const capturedModel = { type: 'doc', content: [{ type: 'paragraph',
      attrs: { blockId: 'marked', wordParagraphFormat: { version: 1, before: 120 } },
      content: [{ type: 'text', text: 'First ', marks }, { type: 'text', text: 'second', marks }] }] }
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open onClose={() => undefined}
      catalogs={catalogs()} captured={{ kind: 'footer', variant: 'first', model: capturedModel }}
      onSubmit={request => submitted.push(request)} />))
    expect(testInput('rich-story-text-0').disabled).toBe(false)
    expect(testInput('rich-story-text-0').value).toBe('First second')
    expect(document.querySelector('[data-testid="rich-story-formatting-0"]')).toBeTruthy()
    await click('rich-story-submit')
    expect(requestModel(submitted[0])).toEqual(capturedModel)
    await setText('rich-story-text-0', 'Edited text')
    await click('rich-story-submit')
    expect(requestModel(submitted[1])).toEqual({ type: 'doc', content: [{
      type: 'paragraph', attrs: capturedModel.content[0].attrs,
      content: [{ type: 'text', text: 'Edited text', marks }]
    }] })
    expect(capturedModel.content[0].content[0].text).toBe('First ')
  })

  it.each([
    [{ type: 'bold' }], [{ type: 'italic' }], [{ type: 'underline' }], [{ type: 'strike' }],
    [{ type: 'highlight', attrs: { color: '#FFFF00' } }],
    [{ type: 'wordLanguage', attrs: { latin: 'en-US' } }],
    [{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis', fontSize: '12pt', fontFamily: 'Arial' } }]
  ])('retains uniform captured marks when changing text (%j)', mark => {
    const marks = [mark]
    const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p' },
      content: [{ type: 'text', text: 'Before', marks }] }] }
    const drafts = richStoryDraftsFromModel(model, catalogs())
    expect(drafts[0].kind).toBe('paragraph')
    if (drafts[0].kind !== 'paragraph') throw new Error('Expected paragraph')
    expect(drafts[0].paragraph.lockedContent).toBeUndefined()
    drafts[0].paragraph.text = 'After'
    expect(buildRichStoryModel(drafts, catalogs())).toEqual({ type: 'doc', content: [{
      type: 'paragraph', attrs: { blockId: 'p' }, content: [{ type: 'text', text: 'After', marks }]
    }] })
    drafts[0].paragraph.text = ''
    expect(buildRichStoryModel(drafts, catalogs())).toEqual({ type: 'doc', content: [{
      type: 'paragraph', attrs: { blockId: 'p' }
    }] })
  })

  it('edits mixed-format runs independently through real controls', async () => {
    const content = [{ type: 'text', text: 'Bold ', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'Plain' },
      { type: 'text', text: ' Styled', marks: [{ type: 'italic' },
        { type: 'textStyle', attrs: { characterStyleId: 'Emphasis', color: '#123456' } }] }]
    const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'mixed' }, content }] }
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open onClose={() => undefined}
      catalogs={catalogs()} captured={{ kind: 'header', variant: 'default', model }}
      onSubmit={request => submitted.push(request)} />))
    expect(testInput('rich-story-run-0-0').value).toBe('Bold ')
    expect(testInput('rich-story-run-0-1').value).toBe('Plain')
    expect(document.querySelector('[data-testid="rich-story-text-0"]')).toBeNull()
    expect(testInput('rich-story-pagefield-0').disabled).toBe(true)
    await click('rich-story-submit')
    expect(requestModel(submitted[0])).toEqual(model)
    await setText('rich-story-run-0-1', 'Résumé <&> 世界')
    await click('rich-story-submit')
    expect(requestModel(submitted[1])).toEqual({ type: 'doc', content: [{
      type: 'paragraph', attrs: { blockId: 'mixed' },
      content: [content[0], { type: 'text', text: 'Résumé <&> 世界' }, content[2]]
    }] })
    expect(content[1].text).toBe('Plain')
    await setText('rich-story-run-0-0', '')
    await click('rich-story-submit')
    expect((requestModel(submitted[2]).content as Array<{ content: unknown[] }>)[0].content)
      .toEqual([{ type: 'text', text: 'Résumé <&> 世界' }, content[2]])
  })

  it('retains marks and positions when clearing mixed runs, including the whole paragraph', () => {
    const content = [{ type: 'text', text: 'Bold', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'Plain' }]
    const drafts = richStoryDraftsFromModel({ type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'mixed' }, content }] }, catalogs())
    if (drafts[0].kind !== 'paragraph') throw new Error('Expected paragraph')
    const runs = drafts[0].paragraph.textRuns!
    runs[1].text = ''
    expect(buildRichStoryModel(drafts, catalogs())).toEqual({ type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'mixed' }, content: [content[0]] }] })
    runs[0].text = ''
    expect(buildRichStoryModel(drafts, catalogs())).toEqual({ type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'mixed' } }] })
  })

  it('bounds per-run controls at 64 runs and refuses dangling character styles in any editable run', () => {
    const model = (count: number) => ({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'mixed' },
      content: Array.from({ length: count }, (_, i) => ({ type: 'text', text: String(i),
        ...(i % 2 ? {} : { marks: [{ type: 'bold' }] }) })) }] })
    const bounded = richStoryDraftsFromModel(model(64), catalogs())[0]
    const oversized = richStoryDraftsFromModel(model(65), catalogs())[0]
    if (bounded.kind !== 'paragraph' || oversized.kind !== 'paragraph') throw new Error('Expected paragraphs')
    expect(bounded.paragraph.textRuns).toHaveLength(64)
    expect(oversized.paragraph.lockedContent).toHaveLength(65)
    expect(buildRichStoryModel([oversized], catalogs())).toEqual(model(65))
    expect(() => richStoryDraftsFromModel({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Plain' },
      { type: 'text', text: 'Foreign', marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Missing' } }] }
    ] }] }, catalogs())).toThrow(/character style.*catalog/)
  })

  it('edits marked text around protected inline objects without flattening', () => {
    for (const content of [
      [{ type: 'text', text: 'A', marks: [{ type: 'bold' }] },
        { type: 'wordField', attrs: { kind: 'page', cached: '1' } }],
      [{ type: 'text', text: 'A', marks: [{ type: 'bold' }] }, { type: 'hardBreak' }]
    ]) {
      const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p' }, content }] }
      const drafts = richStoryDraftsFromModel(model, catalogs())
      if (drafts[0].kind !== 'paragraph') throw new Error('Expected paragraph')
      expect(drafts[0].paragraph.inlineContent).toEqual(content)
      expect(buildRichStoryModel(drafts, catalogs())).toEqual(model)
    }
  })

  it('refuses uniform text referencing a character style outside the captured catalog', () => {
    expect(() => richStoryDraftsFromModel({ type: 'doc', content: [{ type: 'paragraph',
      content: [{ type: 'text', text: 'Text', marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Missing' } }] }]
    }] }, catalogs())).toThrow(/character style.*catalog/)
  })

  it('locks oversized inline paragraphs and preserves them verbatim', async () => {
    const lockedContent = [
      ...Array.from({ length: 63 }, () => ({ type: 'text', text: 'Bold ', marks: [{ type: 'bold' }] })),
      { type: 'hardBreak' },
      { type: 'wordField', attrs: { kind: 'toc', levels: { from: 1, to: 3 }, cached: 'Contents' } }
    ]
    const capturedModel = { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-1', wordParagraphFormat: { version: 1, before: 120 },
        keepWithNext: true }, content: lockedContent },
      { type: 'paragraph', attrs: { blockId: 'p-2' }, content: [{ type: 'text', text: 'Plain' }] }
    ] }
    const submitted: WordRichStoryRequest[] = []
    await act(async () => {
      root.render(<NativeRichWordStoryDialog open onClose={() => undefined} catalogs={catalogs()}
        captured={{ kind: 'header', variant: 'default', model: capturedModel }}
        onSubmit={request => submitted.push(request)} />)
    })
    expect(document.querySelector('[data-testid="rich-story-locked-0"]')).toBeTruthy()
    expect((testInput('rich-story-text-0') as HTMLInputElement).disabled).toBe(true)
    expect((testInput('rich-story-pagefield-0') as HTMLInputElement).disabled).toBe(true)
    // Style stays editable on a locked paragraph; content and preserved attrs round-trip.
    await choose('rich-story-style-0', 'heading 1')
    await click('rich-story-submit')
    const model = requestModel(submitted[0]) as { content: Array<Record<string, unknown>> }
    expect(model.content[0].attrs).toEqual({
      blockId: 'p-1', wordParagraphFormat: { version: 1, before: 120 }, keepWithNext: true, styleId: 'Heading1'
    })
    expect(model.content[0].content).toEqual(lockedContent)
    expect(model.content[1]).toEqual({ type: 'paragraph', attrs: { blockId: 'p-2' },
      content: [{ type: 'text', text: 'Plain' }] })
  })

  it('refuses unsupported captured data instead of silently omitting it', async () => {
    // A table-cell style not owned by the captured catalog must refuse.
    const unsupported = { type: 'doc', content: [
      { type: WORD_STORY_TABLE_NODE, content: [
        { type: 'wordStoryTableRow', content: [
          { type: 'wordStoryTableCell', content: [
            { type: 'paragraph', attrs: { styleId: 'Missing' }, content: [{ type: 'text', text: 'x' }] }] }
        ] }
      ] }
    ] }
    const submitted: WordRichStoryRequest[] = []
    await act(async () => {
      root.render(<NativeRichWordStoryDialog open onClose={() => undefined} catalogs={catalogs()}
        captured={{ kind: 'header', variant: 'default', model: unsupported }}
        onSubmit={request => submitted.push(request)} />)
    })
    expect(document.querySelector('[data-testid="rich-story-error"]')!.textContent)
      .toContain('not in the catalog')
    await click('rich-story-submit')
    expect(submitted).toHaveLength(0)
    // Direct loader refusals: foreign style/list/media identities.
    expect(() => richStoryDraftsFromModel({ type: 'doc', content: [
      { type: 'paragraph', attrs: { styleId: 'Forged' }, content: [] }
    ] }, catalogs())).toThrow(/not in the catalog/)
    expect(() => richStoryDraftsFromModel({ type: 'doc', content: [
      { type: 'paragraph', attrs: { wordNumbering: { numId: 9, ilvl: 0 } }, content: [] }
    ] }, catalogs())).toThrow(/not in the catalog/)
    expect(() => richStoryDraftsFromModel({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: 'sha256:' + '00'.repeat(32), mediaType: 'image/png',
          width: 1, height: 1 } }] }
    ] }, catalogs())).toThrow(/trusted media catalog/)
    expect(() => richStoryDraftsFromModel({ type: 'doc', content: [
      { type: 'paragraph', attrs: { wordBlock: { run: 0 } }, content: [] }
    ] }, catalogs())).toThrow(/Unsupported captured paragraph property/)
  })

  it('refuses invalid control state instead of submitting', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => {
      root.render(<NativeRichWordStoryDialog open onClose={() => undefined} catalogs={catalogs()}
        onSubmit={request => submitted.push(request)} />)
    })
    // Image selected but dimensions missing.
    await choose('rich-story-image-0', 'Logo (PNG)')
    await click('rich-story-submit')
    expect(submitted).toHaveLength(0)
    expect(document.querySelector('[data-testid="rich-story-error"]')!.textContent).toContain('Image width')
    // Out-of-budget table geometry.
    await setText('rich-story-image-width-0', '32')
    await setText('rich-story-image-height-0', '16')
    await click('rich-story-add-table')
    await setText('rich-story-table-rows-1', '999')
    await click('rich-story-submit')
    expect(submitted).toHaveLength(0)
    expect(document.querySelector('[data-testid="rich-story-error"]')!.textContent).toContain('Table rows')
  })

  it('authors a new section-owned story in SECTION-CREATE mode with a fixed slot', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open onClose={() => undefined}
      catalogs={catalogs()} section={2} createFor={{ section: 2, kind: 'footer', variant: 'even' }}
      onSubmit={request => submitted.push(request)} />))
    // The operation and both slot selects are fixed; there is no global/other-slot escape.
    expect((testInput('rich-story-op') as HTMLInputElement).value).toBe('create')
    for (const testid of ['rich-story-op', 'rich-story-kind', 'rich-story-variant']) {
      expect(testInput(testid).closest('.MuiTextField-root')!.querySelector('[role="combobox"]')!
        .getAttribute('aria-disabled'), testid).toBe('true')
    }
    expect(testInput('rich-story-kind').value).toBe('footer')
    expect(testInput('rich-story-variant').value).toBe('even')
    await setText('rich-story-text-0', 'Section footer')
    await click('rich-story-submit')
    expect(submitted).toHaveLength(1)
    expect(submitted[0].operation).toMatchObject({ op: 'create', kind: 'footer', variant: 'even', section: 2 })
    expect(isWordRichStoryRequest(submitted[0])).toBe(true)
    expect(isWordStoryRichModel(requestModel(submitted[0]))).toBe(true)
  })

  it('keeps legacy global creation sectionless and slot-switchable', async () => {
    const submitted: WordRichStoryRequest[] = []
    await act(async () => root.render(<NativeRichWordStoryDialog open onClose={() => undefined}
      catalogs={catalogs()} onSubmit={request => submitted.push(request)} />))
    expect((testInput('rich-story-op') as HTMLInputElement).value).toBe('create')
    expect(testInput('rich-story-op').closest('.MuiTextField-root')!.querySelector('[role="combobox"]')!
      .getAttribute('aria-disabled')).not.toBe('true')
    await choose('rich-story-kind', 'Footer')
    await click('rich-story-submit')
    expect(submitted[0].operation).toMatchObject({ op: 'create', kind: 'footer', variant: 'default' })
    expect('section' in submitted[0].operation).toBe(false)
  })
})

describe('rich story model builder bindings', () => {
  it('rejects forged catalog identities', () => {
    const draft = [{
      kind: 'paragraph' as const,
      paragraph: { text: 'x', styleId: 'Forged', numId: '', ilvl: '0', textAlign: '' as const,
        imageChecksum: '', imageWidth: '', imageHeight: '', imageAlt: '', pageField: false }
    }]
    expect(() => buildRichStoryModel(draft, catalogs())).toThrow(/captured catalog/)
    const forgedList = [{
      kind: 'paragraph' as const,
      paragraph: { text: 'x', styleId: '', numId: '77', ilvl: '0', textAlign: '' as const,
        imageChecksum: '', imageWidth: '', imageHeight: '', imageAlt: '', pageField: false }
    }]
    expect(() => buildRichStoryModel(forgedList, catalogs())).toThrow(/numbering catalog/)
    const forgedMedia = [{
      kind: 'paragraph' as const,
      paragraph: { text: 'x', styleId: '', numId: '', ilvl: '0', textAlign: '' as const,
        imageChecksum: 'sha256:' + '00'.repeat(32), imageWidth: '4', imageHeight: '4', imageAlt: '', pageField: false }
    }]
    expect(() => buildRichStoryModel(forgedMedia, catalogs())).toThrow(/trusted media catalog/)
    const wrongType = [{
      kind: 'paragraph' as const,
      paragraph: { text: 'x', styleId: 'Emphasis', numId: '', ilvl: '0', textAlign: '' as const,
        imageChecksum: '', imageWidth: '', imageHeight: '', imageAlt: '', pageField: false }
    }]
    expect(() => buildRichStoryModel(wrongType, catalogs())).toThrow(/captured catalog/)
  })
})
