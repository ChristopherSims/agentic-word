import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { verifyCanonicalAssets, assetMediaType } from '../../src/main/asset-verification'
import { DocumentStore } from '../../src/main/document-store'
import { mkdtemp, access } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const location = `data:image/png;base64,${bytes.toString('base64')}`
const checksum = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const model = (attrs: Record<string, unknown> = {}, src = location) => ({ type: 'doc', content: [
  { type: 'image', attrs: { src, assetId: 'asset' } },
  { type: 'assetManifest', content: [{ type: 'assetEntry', attrs: { assetId: 'asset', location, mediaType: 'image/png', byteSize: bytes.length, checksum, ...attrs } }] }
] })
describe('actual canonical asset verification', () => {
  it('hashes real embedded bytes and compares all manifest claims', async () => {
    expect(await verifyCanonicalAssets(model())).toEqual([{ assetId: 'asset', mediaType: 'image/png', byteSize: bytes.length, checksum }])
    await expect(verifyCanonicalAssets(model({ byteSize: bytes.length + 1 }))).rejects.toThrow('size claim')
    await expect(verifyCanonicalAssets(model({ checksum: `sha256:${'0'.repeat(64)}` }))).rejects.toThrow('checksum')
    await expect(verifyCanonicalAssets(model({ mediaType: 'image/jpeg' }))).rejects.toThrow('media type')
  })
  it('rejects corrupt containers, malformed base64, remote loading and image/ref disagreement', async () => {
    const broken = Buffer.from(bytes); broken[40] ^= 1
    expect(() => assetMediaType(broken)).toThrow('CRC')
    await expect(verifyCanonicalAssets(model({}, 'data:image/png;base64,AAAA'))).rejects.toThrow()
    await expect(verifyCanonicalAssets(model({ location: 'https://example.invalid/image.png' }))).rejects.toThrow('Remote')
  })
  it('reads relative assets only through an injected exact-file capability', async () => {
    await expect(verifyCanonicalAssets(model({ location: 'image.png' }), { basePath: 'G:/selected/document.html' })).rejects.toThrow('authority')
    const reads: string[] = []
    expect(await verifyCanonicalAssets(model({ location: 'image.png' }), {
      basePath: 'G:/selected/document.html', readSelectedFile: async path => { reads.push(path); return bytes }
    })).toHaveLength(1)
    expect(reads).toHaveLength(1)
  })
  it('refuses publication before creating a document or sidecar for false asset claims', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'lexicon-assets-')), 'document.html')
    await expect(new DocumentStore().saveFile(path, '', { documentId: 'assets', model: model({ checksum: `sha256:${'0'.repeat(64)}` }) })).rejects.toThrow('checksum')
    await expect(access(path)).rejects.toThrow()
    await expect(access(`${path}.lexicon.json`)).rejects.toThrow()
  })
})
