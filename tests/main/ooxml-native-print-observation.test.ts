import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), session: {} }))
import { classifyVirtualFilePrinter, isNonInteractiveFilePrinter } from '../../src/main/ooxml/pdf-output'

describe('native printer classification (read-only observation)', () => {
  it('recognizes virtual file printers by driver name', () => {
    expect(classifyVirtualFilePrinter('Microsoft Print to PDF')).toBe(true)
    expect(classifyVirtualFilePrinter('PDFCreator')).toBe(true)
    expect(classifyVirtualFilePrinter('Bullzip PDF Printer')).toBe(true)
    expect(classifyVirtualFilePrinter('Microsoft XPS Document Writer')).toBe(true)
    expect(classifyVirtualFilePrinter('HP LaserJet Pro M404')).toBe(false)
    expect(classifyVirtualFilePrinter('')).toBe(false)
    expect(classifyVirtualFilePrinter('x'.repeat(300))).toBe(false)
  })
  it('only accepts known silent file writers for unattended jobs', () => {
    // Interactive drivers (prompt for a file name) never qualify.
    expect(isNonInteractiveFilePrinter('Microsoft Print to PDF')).toBe(false)
    expect(isNonInteractiveFilePrinter('Microsoft XPS Document Writer')).toBe(false)
    expect(isNonInteractiveFilePrinter('PDFCreator')).toBe(true)
    expect(isNonInteractiveFilePrinter('HP LaserJet Pro M404')).toBe(false)
  })
})
