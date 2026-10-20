import { describe, expect, it, vi } from 'vitest'
const loadURL = vi.hoisted(() => vi.fn(async (_url: string) => undefined))
vi.mock('electron', () => ({
  BrowserWindow: class {
    loadURL = loadURL
    webContents = {
      setWindowOpenHandler: vi.fn(), on: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
      printToPDF: vi.fn(async () => Buffer.from('%PDF-'))
    }
    destroy = vi.fn()
  },
  session: { fromPartition: vi.fn(() => ({ webRequest: { onBeforeRequest: vi.fn() } })) }
}))
import { renderMeasuredPdf, validateMeasuredPrintHtml } from '../../src/main/ooxml/pdf-output'
import { buildOoxmlPrintDocument } from '../../src/renderer/utils/ooxml-print'

describe('measured PDF input boundary', () => {
  it('declares UTF-8 and preserves non-ASCII text at the isolated PDF load boundary', async () => {
    const html = '<div class="sheet">† ‡ Αθήνα مرحبا 日本語</div>'
    await renderMeasuredPdf(html)
    const url = loadURL.mock.calls.at(-1)![0]
    expect(url).toMatch(/^data:text\/html;charset=utf-8;base64,/)
    expect(Buffer.from(url.split(',')[1], 'base64').toString('utf8')).toBe(html)
  })
  it('accepts the real measured print assembler output', () => {
    const html = buildOoxmlPrintDocument({ pages: [{ index: 0, sectionIndex: 0, flowIndex: 0, columnIndex: 0, footnoteIds: [] }],
      flows: [{ geometryPx: { width: 816, height: 1056, top: 96, bottom: 96, left: 96, right: 96, header: 48, footer: 48 },
        pagination: { content: '<p>Local document</p>', width: 624, height: 864 } }], notes: [], totalPages: 1 } as any,
    { title: 'Local document' })
    expect(() => validateMeasuredPrintHtml(html)).not.toThrow()
  })
  it.each(['<script>alert(1)</script>', '<iframe src="file:///private"></iframe>',
    '<img src="https://example.test/private">', '<p onclick="alert(1)">x</p>',
    '<style>@import "https://example.test/font";</style>', '<meta http-equiv="refresh" content="0;url=file:///private">'])(
    'refuses active or external content: %s', content => {
      expect(() => validateMeasuredPrintHtml(`<div class="sheet">${content}</div>`)).toThrow()
    })
  it('requires bounded measured page sheets', () => {
    expect(() => validateMeasuredPrintHtml('<p>Unmeasured</p>')).toThrow()
    expect(() => validateMeasuredPrintHtml('<div class="sheet"></div>'.repeat(501))).toThrow()
  })
})
