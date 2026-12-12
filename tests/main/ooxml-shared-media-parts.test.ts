import { describe, expect, it } from 'vitest'
import {
  assertExclusiveMediaPart, compileImageEdit, importImageBlock, type ImagePackageContext
} from '../../src/main/ooxml/images'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { children, name, parseXml } from '../../src/main/ooxml/xml'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'

// Signature-only PNG payloads; the adapters verify magic bytes, not pixels.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])
const src = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`

const drawing = (id: string, alt = 'Sample') =>
  '<w:drawing>' +
  '<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
  '<wp:extent cx="1905000" cy="952500"/>' +
  `<wp:docPr id="1" name="Picture" descr="${alt}"/>` +
  '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
  '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${R}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:inline></w:drawing>'
const imageParagraph = (id: string, alt?: string) => `<w:p><w:r>${drawing(id, alt)}</w:r></w:p>`

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: ImagePackageContext
  documentXml: string
}

/**
 * @param bodyXml document body
 * @param relationships document relationship entries
 * @param media package media parts (default one shared PNG)
 */
function fixture(bodyXml: string, relationships: Array<{ id: string; target: string }>,
  media: Array<{ name: string; data: Buffer }> = [{ name: 'word/media/image1.png', data: PNG }]): Fixture {
  const documentXml = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`
  const rels = `<Relationships xmlns="${RELS}">` + relationships.map(entry =>
    `<Relationship Id="${entry.id}" Type="${R}/image" Target="${entry.target}"/>`).join('') + '</Relationships>'
  const types = `<Types xmlns="${CONTENT_TYPES}"><Default Extension="png" ContentType="image/png"/>` +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>'
  const parts = [
    { name: 'word/document.xml', data: Buffer.from(documentXml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(rels) },
    { name: '[Content_Types].xml', data: Buffer.from(types) },
    ...media
  ]
  return { parts, documentXml, ctx: { parts, relationshipsPart: 'word/_rels/document.xml.rels',
    wordNamespace: W, relationshipNamespace: R } }
}
const firstBlock = (documentXml: string) => {
  const root = parseXml(documentXml).children.find(node => name(node) === 'w:document')!
  const body = children(root).find(node => name(node) === 'w:body')!
  return children(body).find(node => name(node) === 'w:p')!
}
const mediaBytes = (parts: Array<{ name: string; data: Buffer }>, partName: string) =>
  parts.find(part => part.name === partName)!.data

describe('shared image media parts', () => {
  it('refuses to replace bytes a second relationship also resolves to', () => {
    const { ctx, documentXml, parts } = fixture(
      imageParagraph('rId10') + imageParagraph('rId11'),
      [{ id: 'rId10', target: 'media/image1.png' }, { id: 'rId11', target: 'media/image1.png' }])
    const block = firstBlock(documentXml)
    const before = importImageBlock(block, 0, ctx)!
    const next: any = structuredClone(before)
    next.attrs.src = src(PNG2)
    expect(() => compileImageEdit(documentXml, next, before, block, ctx)).toThrow(/shared/)
    expect(mediaBytes(parts, 'word/media/image1.png')).toEqual(PNG)
  })

  it('refuses to replace bytes the same relationship embeds twice', () => {
    const { ctx, documentXml, parts } = fixture(
      imageParagraph('rId10') + imageParagraph('rId10'),
      [{ id: 'rId10', target: 'media/image1.png' }])
    const block = firstBlock(documentXml)
    const before = importImageBlock(block, 0, ctx)!
    const next: any = structuredClone(before)
    next.attrs.src = src(PNG2)
    expect(() => assertExclusiveMediaPart(ctx, 'word/media/image1.png', 'rId10')).toThrow(/shared/)
    expect(() => compileImageEdit(documentXml, next, before, block, ctx)).toThrow(/shared/)
    expect(mediaBytes(parts, 'word/media/image1.png')).toEqual(PNG)
  })

  it('still replaces an image whose media part has a single reference', () => {
    const { ctx, documentXml, parts } = fixture(
      imageParagraph('rId10') + imageParagraph('rId11'),
      [{ id: 'rId10', target: 'media/image1.png' }, { id: 'rId11', target: 'media/image2.png' }],
      [{ name: 'word/media/image1.png', data: PNG }, { name: 'word/media/image2.png', data: PNG }])
    const block = firstBlock(documentXml)
    const before = importImageBlock(block, 0, ctx)!
    const next: any = structuredClone(before)
    next.attrs.src = src(PNG2)
    const result = compileImageEdit(documentXml, next, before, block, ctx)
    expect(mediaBytes(parts, 'word/media/image1.png')).toEqual(PNG2)
    expect(mediaBytes(parts, 'word/media/image2.png')).toEqual(PNG)
    expect(result.binding.checksum).not.toBe((before.attrs as any).wordImage.checksum)
  })

  it('refuses the publication instead of silently changing a preserved drawing', () => {
    const documentXml = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      imageParagraph('rId10') +
      // A content control stays an opaque preserved block holding the drawing.
      `<w:sdt><w:sdtPr><w:id w:val="42"/></w:sdtPr><w:sdtContent>` +
      `<w:p><w:r>${drawing('rId11')}</w:r></w:p></w:sdtContent></w:sdt>` +
      '<w:sectPr/></w:body></w:document>'
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(documentXml) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
        `<Relationship Id="rId10" Type="${R}/image" Target="media/image1.png"/>` +
        `<Relationship Id="rId11" Type="${R}/image" Target="media/image1.png"/>` +
        '</Relationships>') },
      { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CONTENT_TYPES}">` +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>') },
      { name: 'word/media/image1.png', data: PNG }
    ]
    const bytes = writeZipParts(parts)
    const baseline = importWordFidelity(bytes) as any
    expect(baseline.content[1].type).toBe('wordPreservedBlock')
    const next = structuredClone(baseline)
    next.content[0].attrs.src = src(PNG2)
    expect(() => exportWordFidelity(bytes, baseline, next)).toThrow(/shared/)
    expect(readZipParts(bytes).find(part => part.name === 'word/media/image1.png')!.data).toEqual(PNG)
  })
})
