import { BrowserWindow, session } from 'electron'
import { randomUUID } from 'crypto'
import { isAbsolute, relative, resolve, sep } from 'path'
import { fileURLToPath } from 'url'

/** Only the packaged engine HTML and its bundled assets can execute/load. */
export function isMeasurementResourceAllowed(url: string, entryFile: string): boolean {
  if (!isAbsolute(entryFile)) return false
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(url)) return url.length <= 16 * 1024 * 1024
  if (url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:' || parsed.search || parsed.hash || parsed.hostname) return false
    const path = resolve(fileURLToPath(parsed))
    const entry = resolve(entryFile)
    if (path === entry) return true
    const assets = resolve(entry, '..', 'assets')
    const rel = relative(assets, path)
    return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) &&
      /\.(?:js|css|woff2?|ttf|otf)$/i.test(path)
  } catch { return false }
}

/**
 * Runs the packaged measurement entry without workspace preload, saved
 * credentials or network access. The entry's measure function is trusted
 * application code; input and results still require main-owned validators.
 */
export async function runIsolatedMeasurementRenderer(
  entryFile: string, input: Record<string, unknown>, signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted()
  if (!isAbsolute(entryFile) || !entryFile.endsWith('.html')) throw new Error('Invalid packaged measurement entry')
  const encoded = JSON.stringify(input)
  if (!encoded || Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('Measurement renderer input budget exceeded')
  const isolated = session.fromPartition(`ooxml-measure-${randomUUID()}`)
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !isMeasurementResourceAllowed(details.url, entryFile) }))
  const window = new BrowserWindow({
    show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, session: isolated, backgroundThrottling: false }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = (): void => { if (!window.isDestroyed()) window.destroy() }
  signal?.addEventListener('abort', abort, { once: true })
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abort()
      reject(new Error('Isolated measurement renderer timed out'))
    }, 30000)
  })
  try {
    await Promise.race([window.loadFile(entryFile), deadline])
    signal?.throwIfAborted()
    const result = await Promise.race([
      window.webContents.executeJavaScript(`(async () => {
        await document.fonts.ready;
        if (typeof globalThis.__lexiconMeasuredLayoutMeasure !== 'function') {
          throw new Error('Packaged measured-layout engine is unavailable');
        }
        return await globalThis.__lexiconMeasuredLayoutMeasure(JSON.parse(${JSON.stringify(encoded)}));
      })()`), deadline
    ])
    signal?.throwIfAborted()
    const resultJson = JSON.stringify(result)
    if (!resultJson || Buffer.byteLength(resultJson) > 4 * 1024 * 1024) throw new Error('Measurement renderer result budget exceeded')
    return JSON.parse(resultJson)
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    abort()
    isolated.webRequest.onBeforeRequest(null)
    isolated.setPermissionRequestHandler(null)
    isolated.setPermissionCheckHandler(null)
  }
}
