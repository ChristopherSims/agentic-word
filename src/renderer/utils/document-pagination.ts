/** Browser-derived page fragments. Does not change the canonical document. */
export interface DocumentPagination {
  content: string
  pageCount: number
  width: number
  height: number
  /**
   * Block-packed flows only: one ready-to-render HTML fragment per page
   * (no column shifting). When present, page fragments partition the flow
   * content exactly once, in order.
   */
  pages?: string[]
  /**
   * Column-slot-packed flows only: per page, one ready fragment per column
   * (slot order left to right). Fragments partition the flow content exactly
   * once; render each column at its measured width/offset.
   */
  columnPages?: string[][]
}
export async function paginateDocumentHtml(html: string, width: number, height: number, css: string,
  signal?: AbortSignal): Promise<DocumentPagination> {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 48 || height < 48) throw new Error('Invalid page content geometry')
  if (html.length > 2 * 1024 * 1024) throw new Error('Document exceeds the preview layout budget')
  const controller = new AbortController()
  const cancel = () => controller.abort(signal?.reason)
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Page layout timed out')), 20000)
  const wait = <T>(promise: PromiseLike<T>): Promise<T> => new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(controller.signal.reason) }
    const cleanup = () => controller.signal.removeEventListener('abort', abort)
    controller.signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    if (controller.signal.aborted) abort()
  })
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.style.cssText = `position:fixed;left:-100000px;top:0;width:${width}px;height:${height}px;visibility:hidden;border:0`
  // No remote images, scripts, fonts or inherited application CSS.
  frame.srcdoc = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>${css}
    html,body{margin:0;padding:0}#flow{height:${height}px;width:${width}px;column-width:${width}px;column-gap:0;column-fill:auto}
    #flow>*{max-width:100%;box-sizing:border-box}[data-page-break]{break-after:column!important;height:0;margin:0;padding:0;font-size:0;border:0}
    [data-page-break-before="true"]{break-before:column!important}[data-keep-with-next="true"]{break-after:avoid}
    img{max-width:100%;height:auto}table{max-width:100%;table-layout:fixed}thead{display:table-header-group}
    [data-revision-history]{display:none}</style></head><body><div id="flow">${html || '<p></p>'}<div style="height:1px"></div></div></body></html>`
  const loaded = new Promise<void>((resolve, reject) => {
    frame.onload = () => resolve()
    frame.onerror = () => reject(new Error('Page layout frame failed'))
  })
  document.body.appendChild(frame)
  try {
    await wait(loaded)
    controller.signal.throwIfAborted()
    const doc = frame.contentDocument
    if (!doc) throw new Error('Page layout document unavailable')
    await wait(doc.fonts.ready)
    const flow = doc.getElementById('flow')!
    await wait(Promise.all(Array.from(flow.querySelectorAll('img')).map(image =>
      image.complete ? Promise.resolve() : new Promise<void>(resolve => {
        image.onload = () => resolve(); image.onerror = () => resolve()
      }))))
    controller.signal.throwIfAborted()
    const count = Math.max(1, Math.ceil((flow.scrollWidth - 0.5) / width))
    if (count > 500) throw new Error('Document exceeds the 500-page preview budget')
    return { content: flow.innerHTML, pageCount: count, width, height }
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); frame.remove() }
}
export function paginationFragment(layout: DocumentPagination, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= layout.pageCount) throw new Error('Invalid preview page')
  return `<div class="lexicon-page-flow" style="height:${layout.height}px;width:${layout.width}px;column-width:${layout.width}px;column-gap:0;column-fill:auto;position:relative;left:-${index * layout.width}px">${layout.content}</div>`
}
/** Shared by the rendered print page and offscreen body-tab measurement. */
export const DOCUMENT_PRINT_TEXT_STYLE =
  'font-family:Georgia,serif;font-size:12pt;line-height:1.5;color:#000;letter-spacing:normal;word-spacing:normal'
export const DOCUMENT_PRINT_CSS = `
  p[data-word-numbering]::before{content:attr(data-numbering-label);display:inline-block;margin-right:.5em}
  body,.lexicon-page-content{${DOCUMENT_PRINT_TEXT_STYLE}}
  h1{font-size:20pt;margin:.5em 0 .3em}h2{font-size:16pt;margin:.4em 0 .2em}h3{font-size:13pt;margin:.3em 0 .2em}
  p{margin:0 0 .5em}table{border-collapse:collapse;width:100%;table-layout:fixed}td,th{border:1px solid #999;padding:4px 8px}
  .lexicon-page-flow>*{max-width:100%;box-sizing:border-box}
  [data-page-break]{break-after:column!important;height:0;margin:0;padding:0;font-size:0;border:0}
  [data-page-break-before="true"]{break-before:column!important}[data-keep-with-next="true"]{break-after:avoid}
  img{max-width:100%;height:auto}[data-revision-history]{display:none}
`
export const DOCUMENT_PREVIEW_CSS = DOCUMENT_PRINT_CSS.replace(/(^|})\s*([^{}]+)\{/g,
  (_match, boundary: string, selectors: string) => `${boundary}${selectors.split(',').map(selector =>
    `#lexicon-print-pages ${selector.trim() === 'body' ? '.lexicon-page-content' : selector.trim()}`).join(',')}{`)
