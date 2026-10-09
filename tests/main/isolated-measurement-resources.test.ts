import { pathToFileURL } from 'url'
import { resolve } from 'path'
import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ BrowserWindow: class {}, session: {} }))
import { isMeasurementResourceAllowed } from '../../src/main/ooxml/isolated-measurement-renderer'

const entry = resolve('trusted-measurement-root', 'measurement.html')
const assets = resolve(entry, '..', 'assets')
describe('isolated measured-layout resource boundary', () => {
  it('permits only the exact packaged entry and its bounded code/font assets', () => {
    expect(isMeasurementResourceAllowed(pathToFileURL(entry).href, entry)).toBe(true)
    for (const filename of ['measurement.js', 'measurement.css', 'font.woff2', 'font.ttf']) {
      expect(isMeasurementResourceAllowed(pathToFileURL(resolve(assets, filename)).href, entry)).toBe(true)
    }
  })
  it('denies adjacent application HTML, arbitrary local files, asset traversal and tokenized file URLs', () => {
    for (const path of [
      resolve(entry, '..', 'index.html'), resolve(assets, '..', 'secret.js'),
      resolve(assets, 'nested', '..', '..', 'outside.js'), resolve(assets, 'payload.html')
    ]) expect(isMeasurementResourceAllowed(pathToFileURL(path).href, entry)).toBe(false)
    expect(isMeasurementResourceAllowed(pathToFileURL(entry).href + '?token=x', entry)).toBe(false)
    expect(isMeasurementResourceAllowed(pathToFileURL(entry).href + '#fragment', entry)).toBe(false)
    expect(isMeasurementResourceAllowed(pathToFileURL(entry).href, 'relative-entry.html')).toBe(false)
  })
  it('denies all external/active content protocols and permits only bounded image data', () => {
    for (const url of ['https://example.test/x.js', 'http://127.0.0.1/x', 'file://server/share/font.ttf',
      'javascript:alert(1)', 'blob:https://example.test/id', 'data:text/html;base64,AAA=', 'data:image/svg+xml;base64,AAA=']) {
      expect(isMeasurementResourceAllowed(url, entry)).toBe(false)
    }
    expect(isMeasurementResourceAllowed('data:image/png;base64,AAAA', entry)).toBe(true)
    expect(isMeasurementResourceAllowed('about:blank', entry)).toBe(true)
  })
})
