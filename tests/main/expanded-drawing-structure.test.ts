/**
 * Structural drawing edits inside captured mixed paragraphs (opt-in):
 * inserting a new inline drawing with verified scoped media, deleting a
 * captured inline drawing and reordering captured inline drawings. Anchored
 * drawings refuse structural edits; without `structuralDrawings` every
 * historical refusal is preserved byte-for-byte.
 */
import { describe, expect, it } from 'vitest'
import {
  importMixedImageParagraph, importAnchoredImageBlock,
  compileMixedImageParagraphEdits, compileAnchoredImageEdit, captureMixedPublication
} from '../../src/main/ooxml/advanced-images'
import { children, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import type { ImagePackageContext } from '../../src/main/ooxml/images'
import type { ModelNode } from '../../src/main/ooxml/complex-tables'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])

const inlineRun = (id: string, alt: string, cx = 1905000, cy = 952500) =>
  '<w:r><w:drawing>' +
  `<wp:inline xmlns:wp="${WP}">` +
  `<wp:extent cx="${cx}" cy="${cy}"/>` +
  `<wp:docPr id="1" name="Picture" descr="${alt}"/>` +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'

const textRun = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`

const anchorRun = (id: string) =>
  '<w:r><w:drawing>' +
  `<wp:anchor xmlns:wp="${WP}" behindDoc="0">` +
  '<wp:simplePos x="0" y="0"/>' +
  '<wp:positionH relativeFrom="page"><wp:posOffset>9525</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="margin"><wp:align>top</wp:align></wp:positionV>' +
  '<wp:extent cx="1905000" cy="952500"/>' +
  '<wp:wrapSquare wrapText="bothSides"/>' +
  '<wp:docPr id="2" name="Anchored" descr="Float"/>' +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: ImagePackageContext
  documentXml: string
  block: XmlNode
}

function fixture(bodyXml: string): Fixture {
  const media = [
    { name: 'word/media/image1.png', data: Buffer.from(PNG) },
    { name: 'word/media/image2.png', data: Buffer.from(PNG2) }
  ]
  const documentXml = `<w:document xmlns:w="${W}"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`
  const rels = '<Relationships xmlns="' + PKG_RELS + '">' +
    media.map((_, index) =>
      `<Relationship Id="rId1${index}" Type="${RELS}/image" Target="media/image${index + 1}.png"/>`).join('') +
    '</Relationships>'
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="png" ContentType="image/png"/></Types>'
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

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const MIXED = `<w:p>${textRun('before ')}${inlineRun('rId10', 'First')}${textRun(' mid ')}${inlineRun('rId11', 'Second')}${textRun(' after')}</w:p>`
const PNG_DATA = 'data:image/png;base64,' + PNG.toString('base64')

const newDrawing = (runOrdinal: number, alt = 'Inserted'): ModelNode =>
  ({ type: 'inlineImage', attrs: { runOrdinal, src: PNG_DATA, width: 200, height: 100, alt } })

const reblock = (xml: string): XmlNode => {
  const reparsed = parseXml(xml)
  return children(children(reparsed.children.find(node => name(node) === 'w:document')!)
    .find(node => name(node) === 'w:body')!).find(node => name(node) === 'w:p')!
}

/** Byte range of one drawing run, keyed by its relationship id. */
const drawing = (xml: string, id: string) => {
  const at = xml.indexOf(`r:embed="${id}"`)
  return xml.slice(xml.lastIndexOf('<w:r>', at), xml.indexOf('</w:r>', at) + 6)
}
const embedOrder = (xml: string) => Array.from(xml.matchAll(/r:embed="([^"]+)"/g)).map(match => match[1])

describe('structural drawing insertion', () => {
  it('allocates verified media and records the inserted run binding', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = [...node.content!, newDrawing(5, 'Fresh')]
    const result = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx,
      { structuralDrawings: true })
    // Fresh part, relationship and reuse of the declared content type.
    expect(f.parts.some(part => part.name === 'word/media/lexicon-image-1.png')).toBe(true)
    const rels = f.parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data.toString('utf8')
    expect(rels).toContain('Id="lexicon-image-1"')
    expect(rels).toContain('Target="media/lexicon-image-1.png"')
    expect(result.xml).toContain('r:embed="lexicon-image-1"')
    expect(result.xml).toContain('descr="Fresh"')
    expect(result.xml.indexOf('r:embed="rId10"')).toBeLessThan(result.xml.indexOf('r:embed="lexicon-image-1"'))
    // The accepted baseline run list is never widened.
    expect(result.binding.runs.map(run => run.runOrdinal)).toEqual([1, 3])
    const inserted = result.derived.insertedRuns!
    expect(inserted).toHaveLength(1)
    expect(inserted[0].binding).toMatchObject({ runOrdinal: 5, relationshipId: 'lexicon-image-1',
      partName: 'word/media/lexicon-image-1.png', mediaType: 'image/png', widthEmu: 1905000, heightEmu: 952500 })
    const segment = result.derived.segments[inserted[0].segment]
    expect(segment).toMatchObject({ canonical: null, end: segment.start + 1 })
    // Untouched source drawings and text stay byte-identical.
    expect(drawing(result.xml, 'rId10')).toBe(drawing(f.documentXml, 'rId10'))
    expect(result.xml).toContain('>before <')
    expect(result.xml).toContain('> after<')
  })

  it('refuses insertion without the structural option and refuses taken ordinals', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = [...node.content!, newDrawing(5)]
    expect(() => compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx))
      .toThrow(/cannot be inserted/)
    const taken = clone(previous)
    taken.content = [...taken.content!, newDrawing(1)]
    expect(() => compileMixedImageParagraphEdits(f.documentXml, taken, previous, f.block, f.ctx,
      { structuralDrawings: true })).toThrow(/ordinal is not free/)
  })

  it('edits an inserted drawing through its recorded binding (no structural option needed)', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const insertedModel = clone(previous)
    insertedModel.content = [...insertedModel.content!, newDrawing(5, 'Fresh')]
    const first = compileMixedImageParagraphEdits(f.documentXml, insertedModel, previous, f.block, f.ctx,
      { structuralDrawings: true })
    // Second pass: resize + alt the inserted drawing, mapped through the
    // derived publication only.
    const second = clone(insertedModel)
    second.content![5].attrs = { ...second.content![5].attrs, width: 400, height: 300, alt: 'Edited' }
    const result = compileMixedImageParagraphEdits(first.xml, second, insertedModel, reblock(first.xml), f.ctx,
      { derived: first.derived })
    expect(result.xml).toContain('descr="Edited"')
    expect(result.xml).toContain('cx="3810000" cy="2857500"')
    expect(result.derived.insertedRuns).toHaveLength(1)
    expect(result.derived.insertedRuns![0].binding).toMatchObject({ widthEmu: 3810000, heightEmu: 2857500, alt: 'Edited' })
    // A no-op save stays byte-identical.
    const noop = compileMixedImageParagraphEdits(result.xml, clone(second), second, reblock(result.xml), f.ctx,
      { derived: result.derived })
    expect(noop.xml).toBe(result.xml)
  })
})

describe('structural drawing removal', () => {
  it('removes one captured drawing and keeps every other byte', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = node.content!.filter(child => child.type !== 'inlineImage' || child.attrs!.runOrdinal !== 3)
    const result = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx,
      { structuralDrawings: true })
    expect(result.xml).not.toContain('rId11')
    expect(result.xml).toContain('r:embed="rId10"')
    expect(drawing(result.xml, 'rId10')).toBe(drawing(f.documentXml, 'rId10'))
    expect(result.xml).toContain('>before <')
    expect(result.xml).toContain('> mid <')
    expect(result.xml).toContain('> after<')
    // The accepted run list is retained; the derived map is the authority.
    expect(result.binding.runs.map(run => run.runOrdinal)).toEqual([1, 3])
    expect(result.derived.segments.some(segment => segment.canonical === 3)).toBe(false)
    expect(result.derived.segments.some(segment => segment.canonical === 1)).toBe(true)
  })

  it('refuses removal without the structural option', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = node.content!.filter(child => child.type !== 'inlineImage' || child.attrs!.runOrdinal !== 3)
    expect(() => compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx))
      .toThrow(/cannot be removed/)
  })

  it('refuses to remove an anchored drawing', () => {
    const f = fixture(`<w:p>${textRun('before ')}${anchorRun('rId10')}${textRun(' after')}</w:p>`)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = node.content!.filter(child => child.type !== 'anchoredImage')
    expect(() => compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx,
      { structuralDrawings: true })).toThrow(/anchored/)
  })
})

describe('structural drawing reorder', () => {
  it('moves captured drawings into model order without losing runs', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    const images = node.content!.filter(child => child.type === 'inlineImage')
    node.content = [node.content![0], images[1], node.content![2], images[0], node.content![4]]
    const result = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx,
      { structuralDrawings: true })
    expect(embedOrder(result.xml)).toEqual(['rId11', 'rId10'])
    // Every drawing run is byte-identical to its captured bytes.
    expect(drawing(result.xml, 'rId10')).toBe(drawing(f.documentXml, 'rId10'))
    expect(drawing(result.xml, 'rId11')).toBe(drawing(f.documentXml, 'rId11'))
    expect(result.xml).toContain('>before <')
    expect(result.xml).toContain('> mid <')
    expect(result.xml).toContain('> after<')
    // The derived map follows the published run order.
    const segments = result.derived.segments
    expect(segments.map(segment => segment.canonical)).toEqual([0, 3, 2, 1, 4])
    expect(result.derived.binding.sourceRunCount).toBe(5)
    // Consecutive no-op through the derived map stays byte-identical.
    const noop = compileMixedImageParagraphEdits(result.xml, clone(node), node, reblock(result.xml), f.ctx,
      { derived: result.derived })
    expect(noop.xml).toBe(result.xml)
  })

  it('refuses reorder without the structural option', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    const images = node.content!.filter(child => child.type === 'inlineImage')
    node.content = [node.content![0], images[1], node.content![2], images[0], node.content![4]]
    expect(() => compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx))
      .toThrow(/reordered|provenance/)
  })

  it('combines a reorder with a text edit and an inserted drawing', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    const images = node.content!.filter(child => child.type === 'inlineImage')
    node.content = [images[1], { type: 'text', text: 'lead ', marks: [] }, node.content![0], images[0],
      node.content![2], newDrawing(7, 'Extra')]
    const result = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx,
      { structuralDrawings: true })
    expect(embedOrder(result.xml)).toEqual(['rId11', 'rId10', 'lexicon-image-1'])
    expect(result.xml).toContain('>lead <')
    expect(result.xml).toContain('>before <')
    expect(result.xml).toContain('> mid <')
    expect(result.xml).not.toContain('> after<') // dropped segment
    expect(result.derived.insertedRuns).toHaveLength(1)
  })
})

describe('structural drawing safety', () => {
  it('captures a publication for unchanged models only with the prior bindings', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = [...node.content!, newDrawing(5)]
    const first = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx,
      { structuralDrawings: true })
    expect(() => captureMixedPublication(first.xml, node, reblock(first.xml), W))
      .toThrow(/derived publication/)
    const captured = captureMixedPublication(first.xml, node, reblock(first.xml), W, first.derived)
    expect(captured.insertedRuns).toHaveLength(1)
    expect(captured.sourceHash).toBe(first.derived.sourceHash)
  })

  it('keeps frozen caller models read-only during structural edits', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content = node.content!.filter(child => child.type !== 'inlineImage' || child.attrs!.runOrdinal !== 1)
    const frozen = (value: any): any => {
      if (value && typeof value === 'object') Object.values(value).forEach(frozen)
      return Object.freeze(value)
    }
    const result = compileMixedImageParagraphEdits(f.documentXml, frozen(node), frozen(previous), f.block, f.ctx,
      { structuralDrawings: true })
    expect(result.xml).not.toContain('rId10')
    expect(result.xml).toContain('r:embed="rId11"')
  })
})

describe('bounded anchor geometry edits', () => {
  const fixtureWithAnchor = () => fixture(`<w:p>${anchorRun('rId10')}</w:p>`)

  it('applies wrapText, wrap distances and effect extents', () => {
    const f = fixtureWithAnchor()
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content![0].attrs = { ...node.content![0].attrs, wrapText: 'left',
      distance: { top: 9525, bottom: 9525, left: 19050, right: 19050 },
      effectExtent: { left: 0, top: 0, right: 9525, bottom: 9525 } }
    const result = compileAnchoredImageEdit(f.documentXml, node, previous, f.block, f.ctx)
    expect(result.xml).toContain('wrapText="left"')
    expect(result.xml).toContain('distT="9525"')
    expect(result.xml).toContain('distB="9525"')
    expect(result.xml).toContain('distL="19050"')
    expect(result.xml).toContain('distR="19050"')
    expect(result.xml).toContain('<wp:effectExtent l="0" t="0" r="9525" b="9525"/>')
    // CT_Anchor order: extent, effectExtent, wrap.
    expect(result.xml.indexOf('<wp:extent')).toBeLessThan(result.xml.indexOf('<wp:effectExtent'))
    expect(result.xml.indexOf('<wp:effectExtent')).toBeLessThan(result.xml.indexOf('wrapSquare'))
    // Unmodeled geometry (simplePos, docPr, graphic) is untouched.
    expect(result.xml).toContain('<wp:simplePos x="0" y="0"/>')
    expect(result.xml).toContain('descr="Float"')
  })

  it('refuses partial geometry without captured values and unsupported selections', () => {
    const f = fixtureWithAnchor()
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const partial = clone(previous)
    partial.content![0].attrs = { ...partial.content![0].attrs, distance: { top: 9525 } }
    expect(() => compileAnchoredImageEdit(f.documentXml, partial, previous, f.block, f.ctx))
      .toThrow(/complete captured distances/)
    const bad = clone(previous)
    bad.content![0].attrs = { ...bad.content![0].attrs, wrapText: 'around' }
    expect(() => compileAnchoredImageEdit(f.documentXml, bad, previous, f.block, f.ctx))
      .toThrow(/wrap text selection/)
    // wrapText on a polygon wrap mode stays read-only.
    const tight = fixture(`<w:p>${anchorRun('rId10').replace('<wp:wrapSquare wrapText="bothSides"/>',
      '<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon><wp:start x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>')}</w:p>`)
    const tightPrevious = importAnchoredImageBlock(tight.block, 0, tight.ctx)!
    const tightEdit = clone(tightPrevious)
    tightEdit.content![0].attrs = { ...tightEdit.content![0].attrs, wrapText: 'left' }
    expect(() => compileAnchoredImageEdit(tight.documentXml, tightEdit, tightPrevious, tight.block, tight.ctx))
      .toThrow(/polygon/i)
  })

  it('leaves drawings without the new attrs byte-identical', () => {
    const f = fixtureWithAnchor()
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const result = compileAnchoredImageEdit(f.documentXml, clone(previous), previous, f.block, f.ctx)
    expect(result.xml).toBe(f.documentXml)
  })
})
