import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), session: {} }))
import { validateMeasuredPrintHtml } from '../../src/main/ooxml/pdf-output'
import { buildOoxmlPrintDocument } from '../../src/renderer/utils/ooxml-print'

describe('measured PDF input boundary', () => {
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
