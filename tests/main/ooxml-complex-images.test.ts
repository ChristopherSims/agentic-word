import { describe, expect, it } from 'vitest'
import {
  importImageBlock, inspectAnchoredImage, compileImageEdit, renderNewImageParagraph, verifyImageBytes,
  type ImagePackageContext
} from '../../src/main/ooxml/images'
import { isWordImageBinding, isWordAnchoredImage } from '../../src/shared/ooxml-complex-content'
import { children, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'

// Minimal byte sequences carrying valid signatures (adapters verify magic only).
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])
const GIF = Buffer.from('GIF89a' + 'x'.repeat(8), 'ascii')

const inlineDrawing = (id = 'rId10', alt = 'Sample', cx = 1905000, cy = 952500) =>
  '<w:p><w:r><w:drawing>' +
  '<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
  `<wp:extent cx="${cx}" cy="${cy}"/>` +
  `<wp:docPr id="1" name="Picture" descr="${alt}"/>` +
  '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
  '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'

const anchoredDrawing =
  '<w:p><w:r><w:drawing>' +
  '<wp:anchor xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" behindDoc="0">' +
  '<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
  '<wp:extent cx="1905000" cy="952500"/>' +
  '<wp:wrapSquare wrapText="bothSides"/><wp:docPr id="2" name="Anchored"/>' +
  `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
  `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
  '</pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>'

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: ImagePackageContext
  documentXml: string
  block: XmlNode
}

function fixture(bodyXml: string, media: Array<{ name: string; data: Buffer }> = [{ name: 'word/media/image1.png', data: PNG }]): Fixture {
  const documentXml = `<w:document xmlns:w="${W}"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`
  const rels = '<Relationships xmlns="' + PKG_RELS + '">' +
    media.map((_, index) =>
      `<Relationship Id="rId1${index}" Type="${RELS}/image" Target="media/image${index + 1}.png"/>`).join('') +
    '</Relationships>'
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Default Extension="gif" ContentType="image/gif"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>'
  const parts = [
    { name: 'word/document.xml', data: Buffer.from(documentXml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(rels) },
    { name: '[Content_Types].xml', data: Buffer.from(types) },
    ...media
  ]
  const ctx: ImagePackageContext = { parts, relationshipsPart: 'word/_rels/document.xml.rels',
    wordNamespace: W, relationshipNamespace: RELS }
  const root = parseXml(documentXml).children.find(node => name(node) === 'w:document')!
  const body = children(root).find(node => name(node) === 'w:body')!
  const block = children(body).find(node => name(node) === 'w:p')!
  return { parts, ctx, documentXml, block }
}

describe('image byte verification', () => {
  it('accepts matching signatures and refuses mismatches', () => {
    expect(() => verifyImageBytes(PNG, 'image/png')).not.toThrow()
    expect(() => verifyImageBytes(GIF, 'image/gif')).not.toThrow()
    expect(() => verifyImageBytes(PNG, 'image/gif')).toThrow(/declared type/)
    expect(() => verifyImageBytes(Buffer.from('not an image'), 'image/png')).toThrow(/declared type/)
    expect(() => verifyImageBytes(Buffer.alloc(0), 'image/png')).toThrow(/budget/)
  })
})

describe('inline image import', () => {
  it('imports verified embedded inline images with bindings', () => {
    const { ctx, block } = fixture(inlineDrawing())
    const image = importImageBlock(block, 3, ctx)!
    expect(image.type).toBe('image')
    expect(image.attrs?.wordBlock).toBe(3)
    expect(image.attrs?.width).toBe(200)
    expect(image.attrs?.height).toBe(100)
    expect(image.attrs?.alt).toBe('Sample')
    expect(String(image.attrs?.src)).toBe(`data:image/png;base64,${PNG.toString('base64')}`)
    const binding = image.attrs?.wordImage as any
    expect(isWordImageBinding(binding)).toBe(true)
    expect(binding.partName).toBe('word/media/image1.png')
    expect(binding.relationshipId).toBe('rId10')
  })

  it('refuses mixed content, anchored drawings and external links', () => {
    const mixed = fixture('<w:p><w:r><w:t>Text</w:t></w:r><w:r><w:drawing>' +
      inlineDrawing().split('<w:drawing>')[1] + '</w:p>')
    expect(importImageBlock(mixed.block, 0, mixed.ctx)).toBeNull()
    expect(importImageBlock(fixture(anchoredDrawing).block, 0, fixture(anchoredDrawing).ctx)).toBeNull()
    const external = fixture(inlineDrawing().replace('r:embed="rId10"', 'r:link="rId10"'))
    expect(importImageBlock(external.block, 0, external.ctx)).toBeNull()
    const missing = fixture(inlineDrawing('rId99'))
    expect(importImageBlock(missing.block, 0, missing.ctx)).toBeNull()
  })

  it('keeps paragraphs with multiple inline drawings opaque (one model block per source block)', () => {
    const twoRuns = '<w:p><w:r><w:drawing>' + inlineDrawing().split('<w:drawing>')[1].replace('</w:p>', '') +
      '</w:r><w:r><w:drawing>' + inlineDrawing().split('<w:drawing>')[1]
    const { ctx, block } = fixture(twoRuns)
    expect(importImageBlock(block, 0, ctx)).toBeNull()
    // One run carrying two drawings is likewise not a single-image block.
    const oneRun = '<w:p><w:r><w:drawing>' + inlineDrawing().split('<w:drawing>')[1].replace('</w:p>', '') +
      '<w:drawing>' + inlineDrawing().split('<w:drawing>')[1]
    expect(importImageBlock(fixture(oneRun).block, 0, ctx)).toBeNull()
  })

  it('inspects anchored images as read-only metadata only', () => {
    const { ctx, block } = fixture(anchoredDrawing)
    const summary = inspectAnchoredImage(block, ctx)!
    expect(isWordAnchoredImage(summary)).toBe(true)
    expect(summary.wrap).toBe('square')
    expect(summary.behindDoc).toBe(false)
    expect(summary.partName).toBe('word/media/image1.png')
    expect(inspectAnchoredImage(fixture(inlineDrawing()).block, fixture(inlineDrawing()).ctx)).toBeNull()
  })
})

describe('inline image edits', () => {
  it('edits alt text and dimensions without touching other bytes or the caller model', () => {
    const { ctx, documentXml, block } = fixture(inlineDrawing())
    const before = importImageBlock(block, 0, ctx)!
    const next: any = structuredClone(before)
    next.attrs.alt = 'Updated alt'
    next.attrs.width = 100
    next.attrs.height = 50
    const result = compileImageEdit(documentXml, next, before, block, ctx)
    expect(result.xml).toContain('descr="Updated alt"')
    expect(result.xml).toContain('cx="952500"')
    expect(result.xml).toContain('cy="476250"')
    // Derived binding returned separately; the caller's snapshot is unchanged.
    expect(result.binding.widthEmu).toBe(952500)
    expect(result.binding.alt).toBe('Updated alt')
    expect((next.attrs.wordImage as any).widthEmu).toBe(1905000)
    expect((next.attrs.wordImage as any).alt).toBe('Sample')
    // Round-trip: reimport the edited document paragraph.
    const root = parseXml(result.xml)
    const reparsedBlock = children(children(root.children.find(node => name(node) === 'w:document')!)
      .find(node => name(node) === 'w:body')!).find(node => name(node) === 'w:p')!
    const reimported = importImageBlock(reparsedBlock, 0, ctx)!
    expect(reimported.attrs?.alt).toBe('Updated alt')
    expect(reimported.attrs?.width).toBe(100)
  })

  it('treats frozen caller models as read-only', () => {
    const { ctx, documentXml, block } = fixture(inlineDrawing())
    const before = importImageBlock(block, 0, ctx)!
    const next: any = structuredClone(before)
    next.attrs.alt = 'Frozen alt'
    const freeze = (value: any): any => {
      if (value && typeof value === 'object') Object.values(value).forEach(freeze)
      return Object.freeze(value)
    }
    freeze(next)
    freeze(before)
    const result = compileImageEdit(documentXml, next, before, block, ctx)
    expect(result.xml).toContain('descr="Frozen alt"')
    expect(result.binding.alt).toBe('Frozen alt')
  })

  it('replaces media bytes with verified same-type data and updates checksums', () => {
    const { ctx, documentXml, block, parts } = fixture(inlineDrawing())
    const before = importImageBlock(block, 0, ctx)!
    const next: any = structuredClone(before)
    next.attrs.src = `data:image/png;base64,${PNG2.toString('base64')}`
    const result = compileImageEdit(documentXml, next, before, block, ctx)
    expect(result.xml).toBe(documentXml) // XML untouched for byte replacement
    expect(parts.find(part => part.name === 'word/media/image1.png')!.data).toEqual(PNG2)
    expect(result.binding.checksum).not.toBe((before.attrs as any).wordImage.checksum)
    expect((next.attrs.wordImage as any).checksum).toBe((before.attrs as any).wordImage.checksum)
    const bad: any = structuredClone(before)
    bad.attrs.src = `data:image/png;base64,${GIF.toString('base64')}`
    expect(() => compileImageEdit(documentXml, bad, before, block, fixture(inlineDrawing()).ctx)).toThrow(/declared type/)
  })

  it('refuses tampered bindings, anchored edits and remote sources', () => {
    const { ctx, documentXml, block } = fixture(inlineDrawing())
    const before = importImageBlock(block, 0, ctx)!
    const rebound: any = structuredClone(before)
    rebound.attrs.wordImage = { ...rebound.attrs.wordImage, relationshipId: 'rId99' }
    rebound.attrs.alt = 'x'
    expect(() => compileImageEdit(documentXml, rebound, before, block, ctx)).toThrow(/reassigned/)
    const remote: any = structuredClone(before)
    remote.attrs.src = 'https://example.invalid/x.png'
    expect(() => compileImageEdit(documentXml, remote, before, block, ctx)).toThrow(/embedded data/)
    const anchoredFixture = fixture(anchoredDrawing)
    const anchored = { type: 'image', attrs: { src: 'data:image/png;base64,AAAA', width: 1, height: 1,
      wordImage: { version: 1, relationshipId: 'rId10', partName: 'word/media/image1.png',
        checksum: (before.attrs as any).wordImage.checksum, mediaType: 'image/png', widthEmu: 1, heightEmu: 1 } } }
    expect(() => compileImageEdit(anchoredFixture.documentXml, anchored as never,
      { ...anchored, attrs: { ...anchored.attrs, alt: 'y' } } as never, anchoredFixture.block, anchoredFixture.ctx))
      .toThrow(/read-only/)
  })
})

describe('new image insertion', () => {
  it('allocates collision-checked parts, relationships and content types', () => {
    const { ctx } = fixture('<w:p><w:r><w:t>Text</w:t></w:r></w:p>')
    const node = { type: 'image', attrs: { src: `data:image/png;base64,${PNG.toString('base64')}`, width: 200, height: 100, alt: 'New' } }
    const { paragraph, binding } = renderNewImageParagraph(node, ctx)
    expect(paragraph).toContain('r:embed="lexicon-image-1"')
    expect(paragraph).toContain('descr="New"')
    expect(binding.partName).toBe('word/media/lexicon-image-1.png')
    expect(isWordImageBinding(binding)).toBe(true)
    expect(ctx.parts.some(part => part.name === 'word/media/lexicon-image-1.png')).toBe(true)
    const rels = ctx.parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data.toString()
    expect(rels).toContain('lexicon-image-1')
    // Package-level validation passes with the new part wired in.
    const bytes = writeZipParts(ctx.parts)
    expect(() => new OoxmlPackage(bytes)).not.toThrow()
    // The generated paragraph imports back with a verified binding.
    const root = parseXml(`<w:document xmlns:w="${W}"><w:body>${paragraph}</w:body></w:document>`)
    const reparsedBlock = children(children(root.children.find(n => name(n) === 'w:document')!)
      .find(n => name(n) === 'w:body')!).find(n => name(n) === 'w:p')!
    const image = importImageBlock(reparsedBlock, 0, ctx)!
    expect(image.attrs?.width).toBe(200)
    expect((image.attrs?.wordImage as any).partName).toBe('word/media/lexicon-image-1.png')
    expect((image.attrs?.wordImage as any).checksum).toBe(binding.checksum)
  })

  it('refuses Strict packages, invalid sources and bound nodes', () => {
    const { ctx } = fixture('<w:p/>')
    const strictCtx = { ...ctx, wordNamespace: 'http://purl.oclc.org/ooxml/wordprocessingml/main' }
    const node = { type: 'image', attrs: { src: `data:image/png;base64,${PNG.toString('base64')}`, width: 10, height: 10 } }
    expect(() => renderNewImageParagraph(node, strictCtx)).toThrow(/Strict/)
    expect(() => renderNewImageParagraph({ type: 'image', attrs: { src: 'https://x.invalid/a.png', width: 1, height: 1 } }, ctx))
      .toThrow(/embedded data/)
    expect(() => renderNewImageParagraph({ type: 'image', attrs: { src: node.attrs.src, width: 0, height: 10 } }, ctx))
      .toThrow(/dimensions/)
  })
})
