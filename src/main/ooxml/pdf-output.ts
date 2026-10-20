import { BrowserWindow, session } from 'electron'
import { randomUUID } from 'crypto'
import { parseDocument } from 'htmlparser2'

export function validateMeasuredPrintHtml(html: unknown): asserts html is string {
  if (typeof html !== 'string' || !html || Buffer.byteLength(html) > 16 * 1024 * 1024) throw new Error('Invalid measured print document budget')
  const parsed = parseDocument(html)
  const pending = parsed.children.map(node => ({ node, depth: 0 }))
  let count = 0, sheets = 0
  while (pending.length) {
    const { node, depth } = pending.pop()!
    if (++count > 500000 || depth > 64) throw new Error('Measured print document complexity limit exceeded')
    if ('name' in node && 'attribs' in node) {
      if (['script', 'iframe', 'object', 'embed', 'link', 'base', 'form'].includes(node.name)) throw new Error('Active print content refused')
      if (node.name === 'meta' && /refresh/i.test(node.attribs['http-equiv'] || '')) throw new Error('Print redirection refused')
      if ((node.attribs.class || '').split(/\s+/).includes('sheet')) sheets++
      for (const [key, value] of Object.entries(node.attribs)) {
        if (/^on/i.test(key) || key === 'srcset' || key === 'href') throw new Error('Active or remote print attribute refused')
        if (key === 'src' && (node.name !== 'img' || !/^data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/i.test(value))) {
          throw new Error('Print images must be local verified-format data')
        }
        if (key === 'style' && /url\s*\(|@import|expression\s*\(/i.test(value)) throw new Error('External print style refused')
      }
      if (node.name === 'style' && 'children' in node && node.children.some(child =>
        child.type === 'text' && /url\s*\(|@import|expression\s*\(|<\/style/i.test(child.data))) throw new Error('External print stylesheet refused')
    }
    if ('children' in node) node.children.forEach(child => pending.push({ node: child, depth: depth + 1 }))
  }
  if (sheets < 1 || sheets > 500) throw new Error('Measured print output requires bounded page sheets')
}

/**
 * Pure classifier for virtual file printers (PDF/XPS/writer drivers that
 * spool to a file instead of paper). Used by the native-comparison harness to
 * decide whether a controlled spool/output comparison is even possible; the
 * harness still refuses to send jobs unless the driver is known to write
 * files non-interactively.
 */
export function classifyVirtualFilePrinter(printerName: string): boolean {
  if (typeof printerName !== 'string' || !printerName || printerName.length > 256) return false
  return /pdf|xps|document\s*writer|print\s*to\s*file|image\s*writer|cutepdf|bullzip|dopdf|pdfcreator|foxit/i.test(printerName)
}

/** Known non-interactive virtual file printers (silent file output). */
const NON_INTERACTIVE_FILE_PRINTERS = /pdfcreator|bullzip|dopdf|cutepdf|pdf24|pdf995|nova\s*pdf|win2pdf/i

/**
 * Whether a virtual file printer can accept a controlled spool job without
 * user interaction. `Microsoft Print to PDF` and similar drivers prompt for
 * a file name, so they never qualify for automated comparison.
 */
export function isNonInteractiveFilePrinter(printerName: string): boolean {
  return classifyVirtualFilePrinter(printerName) && NON_INTERACTIVE_FILE_PRINTERS.test(printerName)
}

export interface NativePrinterObservation {
  name: string
  displayName: string
  description: string
  isDefault: boolean
  isVirtualFilePrinter: boolean
  acceptsUnattendedJob: boolean
}

/**
 * Read-only observation of the host's native printers. Never sends a job,
 * never changes the default printer or any system setting.
 */
export async function observeNativePrinters(timeoutMs = 15000): Promise<NativePrinterObservation[]> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new Error('Invalid printer observation timeout')
  const isolated = session.fromPartition(`ooxml-printers-${randomUUID()}`)
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: isolated } })
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Printer observation timed out')), timeoutMs) })
  try {
    await Promise.race([window.loadURL('about:blank'), deadline])
    const printers = await Promise.race([window.webContents.getPrintersAsync(), deadline])
    return printers.slice(0, 128).map(printer => ({
      name: String(printer.name || ''),
      displayName: String((printer as { displayName?: string }).displayName || printer.name || ''),
      description: String((printer as { description?: string }).description || ''),
      isDefault: (printer as { isDefault?: boolean }).isDefault === true,
      isVirtualFilePrinter: classifyVirtualFilePrinter(String(printer.name || '')),
      acceptsUnattendedJob: isNonInteractiveFilePrinter(String(printer.name || ''))
    }))
  } finally { clearTimeout(timer!); window.destroy() }
}

/** Native Electron PDF output from the same measured sheets as preview/print. */
export async function renderMeasuredPdf(html: string): Promise<Buffer> {
  validateMeasuredPrintHtml(html)
  const isolated = session.fromPartition(`ooxml-pdf-${randomUUID()}`)
  isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(?:data:|about:)/i.test(details.url) }))
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true,
    nodeIntegration: false, session: isolated } })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Measured PDF export timed out')), 30000) })
  try {
    await Promise.race([window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`), deadline])
    await Promise.race([window.webContents.executeJavaScript(`(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images).map(image => image.complete ? Promise.resolve() :
        new Promise(resolve => { image.onload = resolve; image.onerror = resolve; })));
    })()`), deadline])
    return await Promise.race([window.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true }), deadline])
  } finally { clearTimeout(timer!); window.destroy(); isolated.webRequest.onBeforeRequest(null) }
}
