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

const testInput = (testid: string): HTMLInputElement | HTMLTextAreaElement =>
  document.querySelector(`[data-testid="${testid}"]`) as HTMLInputElement

async function setText(testid: string, value: string): Promise<void> {
  const input = testInput(testid)
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function choose(testid: string, optionText: string): Promise<void> {
  const hidden = testInput(testid)
  const combobox = hidden.closest('.MuiTextField-root')!.querySelector('[role="combobox"]') as HTMLElement
  await act(async () => { combobox.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  await act(async () => {
    const option = Array.from(document.querySelectorAll('[role="option"]'))
      .find(candidate => candidate.textContent === optionText) as HTMLElement
    expect(option, `option "${optionText}"`).toBeTruthy()
    option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

async function click(testid: string): Promise<void> {
  await act(async () => {
    testInput(testid).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('NativeRichWordStoryDialog real controls', () => {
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
    const model = request.operation.model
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
    expect(submitted[0].operation.model).toEqual(capturedModel)
  })

  it('locks paragraphs with marks/foreign fields and preserves them verbatim', async () => {
    const lockedContent = [
      { type: 'text', text: 'Bold ', marks: [{ type: 'bold' }] },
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
    const model = submitted[0].operation.model as { content: Array<Record<string, unknown>> }
    expect(model.content[0].attrs).toEqual({
      blockId: 'p-1', wordParagraphFormat: { version: 1, before: 120 }, keepWithNext: true, styleId: 'Heading1'
    })
    expect(model.content[0].content).toEqual(lockedContent)
    expect(model.content[1]).toEqual({ type: 'paragraph', attrs: { blockId: 'p-2' },
      content: [{ type: 'text', text: 'Plain' }] })
  })

  it('refuses unsupported captured data instead of silently omitting it', async () => {
    // Table cell with a styled paragraph: no control can represent it.
    const unsupported = { type: 'doc', content: [
      { type: WORD_STORY_TABLE_NODE, content: [
        { type: 'wordStoryTableRow', content: [
          { type: 'wordStoryTableCell', content: [
            { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text: 'x' }] }] }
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
      .toContain('table cell paragraphs')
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
