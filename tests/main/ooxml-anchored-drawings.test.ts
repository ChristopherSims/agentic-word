import { describe, expect, it } from 'vitest'
import {
  renderNewAnchoredDrawingParagraph, compileInsertedAnchoredDrawingEdit,
  captureAnchoredDrawingPublication, findAnchoredDrawingBlock, verifyAnchoredDrawingRemoval
} from '../../src/main/ooxml/anchored-drawings'
import {
  importAnchoredImageBlock, compileAnchoredImageEdit, compileMixedImageParagraphEdits,
  importMixedImageParagraph
} from '../../src/main/ooxml/advanced-images'
import { parseDrawing } from '../../src/main/ooxml/images'
import {
  isWordAnchoredPlacement, isWordAnchoredDrawingPublication, isWordWrapPolygonAuthored,
  isWordAuthoredPolygonWrap, isWordDrawingEffects, isWordAnchoredStructuralEdit,
  type WordAnchoredPlacement, type WordAnchoredDrawingPublication, type WordWrapPolygonAuthored
} from '../../src/shared/ooxml-anchored-drawings'
import { isWordAnchorEdit } from '../../src/shared/ooxml-complex-content'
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
const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`

/** Existing anchored drawing (docPr id 7) so insertion must allocate id 8. */
const EXISTING_ANCHOR =
  '<w:p><w:r><w:drawing>' +
  `<wp:anchor xmlns:wp="${WP}" behindDoc="0">` +
  '<wp:simplePos x="0" y="0"/>' +
  '<wp:positionH relativeFrom="page"><wp:posOffset>9525</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="margin"><wp:align>top</wp:align></wp:positionV>' +
  '<wp:extent cx="1905000" cy="952500"/>' +
  '<wp:wrapSquare wrapText="bothSides"/>' +
  '<wp:docPr id="7" name="Existing"/>' +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>'

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: ImagePackageContext
  documentXml: string
  blocks: XmlNode[]
}

function fixture(bodyXml = EXISTING_ANCHOR, opts: { strict?: boolean } = {}): Fixture {
  const ns = opts.strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : W
  const documentXml = `<w:document xmlns:w="${ns}"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`
  const rels = `<Relationships xmlns="${PKG_RELS}">` +
    `<Relationship Id="rId10" Type="${RELS}/image" Target="media/image1.png"/></Relationships>`
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="png" ContentType="image/png"/></Types>'
  const parts = [
    { name: 'word/document.xml', data: Buffer.from(documentXml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(rels) },
    { name: '[Content_Types].xml', data: Buffer.from(types) },
    { name: 'word/media/image1.png', data: Buffer.from(PNG) }
  ]
  const ctx: ImagePackageContext = { parts, relationshipsPart: 'word/_rels/document.xml.rels',
    wordNamespace: ns, relationshipNamespace: RELS }
  const root = parseXml(documentXml).children.find(node => name(node) === 'w:document')!
  const body = children(root).find(node => name(node) === 'w:body')!
  const blocks = children(body).filter(node => node.type === 'tag' && name(node) === 'w:p')
  return { parts, ctx, documentXml, blocks }
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

function insertedNode(attrs: Record<string, unknown> = {}, blockId = 'blk-float'): ModelNode {
  return { type: 'paragraph', attrs: { blockId }, content: [{ type: 'anchoredImage', attrs: {
    src: dataUrl(PNG2), alt: 'Float', width: 200, height: 100,
    wrap: 'square', wrapText: 'left', behindDoc: false,
    positionH: { align: 'center' }, positionV: { offsetEmu: 19050 },
    distance: { top: 9525, bottom: 9525, left: 9525, right: 9525 },
    effectExtent: { left: 0, top: 1905, right: 0, bottom: 0 },
    ...attrs } }] }
}

/** Insert the generated paragraph into the fixture document and reparse. */
function publish(f: Fixture, paragraph: string): { documentXml: string; block: XmlNode; blocks: XmlNode[] } {
  const documentXml = f.documentXml.replace('<w:sectPr/>', `${paragraph}<w:sectPr/>`)
  const root = parseXml(documentXml).children.find(node => name(node) === 'w:document')!
  const body = children(root).find(node => name(node) === 'w:body')!
  const blocks = children(body).filter(node => node.type === 'tag' && name(node) === 'w:p')
  return { documentXml, block: blocks[blocks.length - 1], blocks }
}

describe('anchored drawing placement contract', () => {
  const base: WordAnchoredPlacement = {
    version: 1, wrap: 'square', behindDoc: false,
    positionH: { align: 'center', relativeFrom: 'page' },
    positionV: { offsetEmu: 19050, relativeFrom: 'paragraph' },
    wrapText: 'left',
    distance: { top: 0, bottom: 0, left: 0, right: 0 },
    effectExtent: { left: 0, top: 0, right: 0, bottom: 0 },
    zOrder: 5
  }
  it('accepts a bounded polygon-free placement', () => {
    expect(isWordAnchoredPlacement(base)).toBe(true)
  })
  it('refuses polygon wrap modes and any polygon field', () => {
    expect(isWordAnchoredPlacement({ ...base, wrap: 'tight' })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, wrap: 'through' })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, polygon: { width: 1, height: 1, points: [] } })).toBe(false)
  })
  it('refuses wrapText outside wrapSquare and incomplete distance records', () => {
    expect(isWordAnchoredPlacement({ ...base, wrap: 'none', wrapText: 'left' })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, wrapText: 'middle' })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, distance: { top: 0 } })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, distance: { top: 0, bottom: 0, left: 0, right: 0, extra: 1 } })).toBe(false)
  })
  it('refuses dual or missing position content and out-of-budget values', () => {
    expect(isWordAnchoredPlacement({ ...base, positionH: { align: 'left', offsetEmu: 5 } })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, positionH: {} })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, positionV: { offsetEmu: 10 ** 12 } })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, distance: { top: 0, bottom: 0, left: 0, right: 10 ** 12 } })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, zOrder: -1 })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, positionH: { align: 'center', relativeFrom: 'line' } })).toBe(false)
  })
})

describe('anchored drawing insertion', () => {
  it('renders a schema-ordered wp:anchor paragraph with collision-checked docPr id and verified media', () => {
    const f = fixture()
    const node = insertedNode()
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    const order = ['<wp:simplePos', '<wp:positionH', '<wp:positionV', '<wp:extent', '<wp:effectExtent',
      '<wp:wrapSquare', '<wp:docPr', '<wp:cNvGraphicFramePr', '<a:graphic']
    const indexes = order.map(tag => paragraph.indexOf(tag))
    expect(indexes.every(index => index >= 0)).toBe(true)
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b))
    expect(paragraph).toContain('<wp:docPr id="8"') // 7 is taken by the existing drawing
    expect(paragraph).toContain('relativeHeight="0"')
    expect(paragraph).toContain('behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"')
    expect(paragraph).toContain('distT="9525" distB="9525" distL="9525" distR="9525"')
    expect(paragraph).toContain('<wp:positionH relativeFrom="page"><wp:align>center</wp:align></wp:positionH>')
    expect(paragraph).toContain('<wp:positionV relativeFrom="paragraph"><wp:posOffset>19050</wp:posOffset></wp:positionV>')
    expect(paragraph).toContain('<wp:wrapSquare wrapText="left"/>')
    expect(paragraph).toContain('r:embed="lexicon-image-1"')
    // Media allocated: fresh part, relationship, no content-type churn (png exists).
    expect(f.parts.some(part => part.name === 'word/media/lexicon-image-1.png' && part.data.equals(PNG2))).toBe(true)
    expect(String(f.parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data))
      .toContain('Id="lexicon-image-1"')
    expect(String(f.parts.find(part => part.name === '[Content_Types].xml')!.data)
      .match(/Extension="png"/g)!.length).toBe(1)
    expect(isWordAnchoredDrawingPublication(derived)).toBe(true)
    expect(derived.blockId).toBe('blk-float')
    expect(derived.docPrId).toBe(8)
    expect(derived.run.runOrdinal).toBe(0)
    expect(derived.placement).toMatchObject({ wrap: 'square', wrapText: 'left', behindDoc: false })
    expect(derived.standalone.checksum).toBe(derived.run.checksum)
    // The caller's model node is never mutated.
    expect(node.attrs).toEqual({ blockId: 'blk-float' })
    expect((node.content![0].attrs as any).wordAnchorRun ?? null).toBeNull()
  })

  it('supports wrapNone / topAndBottom, offsets, z-order and behindDoc; drops wrapText off square', () => {
    const f = fixture()
    const node = insertedNode({
      wrap: 'topAndBottom', behindDoc: true, zOrder: undefined,
      positionH: { offsetEmu: -19050 }, positionV: { align: 'bottom' }
    })
    delete (node.content![0].attrs as any).wrapText
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    expect(paragraph).toContain('<wp:wrapTopAndBottom/>')
    expect(paragraph).toContain('behindDoc="1"')
    expect(paragraph).toContain('<wp:posOffset>-19050</wp:posOffset>')
    expect(derived.placement.wrapText).toBeUndefined()
    expect(derived.placement.positionV).toMatchObject({ align: 'bottom', relativeFrom: 'paragraph' })
  })

  it('refuses polygon wrap modes, dual positions, partial distances and strict packages', () => {
    const f = fixture()
    expect(() => renderNewAnchoredDrawingParagraph(insertedNode({ wrap: 'tight' }), f.ctx, f.documentXml))
      .toThrow(/placement/)
    expect(() => renderNewAnchoredDrawingParagraph(
      insertedNode({ positionH: { align: 'left', offsetEmu: 5 } }), f.ctx, f.documentXml)).toThrow(/exactly one/)
    expect(() => renderNewAnchoredDrawingParagraph(
      insertedNode({ distance: { top: 1 } }), f.ctx, f.documentXml)).toThrow(/placement/)
    const strict = fixture(EXISTING_ANCHOR, { strict: true })
    expect(() => renderNewAnchoredDrawingParagraph(insertedNode(), strict.ctx, strict.documentXml))
      .toThrow(/Strict/)
  })

  it('refuses bound nodes, missing identity and unverified media', () => {
    const f = fixture()
    const bound = insertedNode()
    ;(bound.content![0].attrs as any).wordAnchorRun = { version: 1 }
    expect(() => renderNewAnchoredDrawingParagraph(bound, f.ctx, f.documentXml)).toThrow(/unbound/)
    expect(() => renderNewAnchoredDrawingParagraph(insertedNode({ src: 'https://evil/x.png' }), f.ctx, f.documentXml))
      .toThrow(/verified embedded data bytes/)
    expect(() => renderNewAnchoredDrawingParagraph(insertedNode({ src: dataUrl(Buffer.from('not a png')) }),
      f.ctx, f.documentXml)).toThrow(/do not match/)
    const noId = insertedNode()
    noId.attrs = {}
    expect(() => renderNewAnchoredDrawingParagraph(noId, f.ctx, f.documentXml)).toThrow(/block identity/)
  })
})

describe('inserted anchored drawing edits across saves', () => {
  function published() {
    const f = fixture()
    const node = insertedNode()
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    const out = publish(f, paragraph)
    return { f, node, derived, ...out }
  }

  it('updates explicit references and persists their placement across subsequent saves', () => {
    const { f, node, derived, documentXml, block } = published()
    const edited = clone(node)
    edited.content![0].attrs!.positionH = { align: 'center', relativeFrom: 'margin' }
    edited.content![0].attrs!.positionV = { offsetEmu: 19050, relativeFrom: 'page' }
    const result = compileInsertedAnchoredDrawingEdit(documentXml, edited, node, block, f.ctx, derived)
    expect(result.derived.placement.positionH.relativeFrom).toBe('margin')
    expect(result.derived.placement.positionV.relativeFrom).toBe('page')
    expect(result.xml).toBe(documentXml.replace(
      '<wp:positionH relativeFrom="page"><wp:align>center', '<wp:positionH relativeFrom="margin"><wp:align>center')
      .replace('<wp:positionV relativeFrom="paragraph">', '<wp:positionV relativeFrom="page">'))
    const root = parseXml(result.xml).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const nextBlock = children(body).filter(item => name(item) === 'w:p').at(-1)!
    const next = clone(edited)
    next.content![0].attrs!.alt = 'After reference change'
    const again = compileInsertedAnchoredDrawingEdit(result.xml, next, edited, nextBlock, f.ctx, result.derived)
    expect(again.derived.placement.positionH.relativeFrom).toBe('margin')
    expect(again.xml).toContain('<wp:positionV relativeFrom="page">')
    expect(node.content![0].attrs!.positionH).toEqual({ align: 'center' })
  })

  it('locates the published block by docPr identity and re-binds unchanged nodes', () => {
    const { f, node, derived, documentXml, blocks, block } = published()
    expect(findAnchoredDrawingBlock(documentXml, blocks, derived)).toBe(blocks.length - 1)
    const rebound = captureAnchoredDrawingPublication(documentXml, node, block, f.ctx, derived)
    expect(rebound).toEqual(derived)
    expect(rebound).not.toBe(derived)
    const stale = { ...derived, blockId: 'other' }
    expect(() => captureAnchoredDrawingPublication(documentXml, node, block, f.ctx, stale as any))
      .toThrow(/baseline/)
  })

  it('applies bounded edits (size, alt, wrap, distances, effect extents) and refreshes the derived mapping', () => {
    const { f, node, derived, documentXml, block } = published()
    const edited = clone(node)
    const attrs = edited.content![0].attrs as any
    attrs.width = 100
    attrs.alt = 'Moved'
    attrs.wrap = 'topAndBottom'
    delete attrs.wrapText
    attrs.distance = { top: 19050, bottom: 9525, left: 9525, right: 9525 }
    attrs.effectExtent = { left: 9525, top: 1905, right: 0, bottom: 0 }
    const result = compileInsertedAnchoredDrawingEdit(documentXml, edited, node, block, f.ctx, derived)
    expect(result.xml).toContain('<wp:wrapTopAndBottom/>')
    expect(result.xml).toContain('distT="19050"')
    expect(result.xml).toContain('<wp:effectExtent l="9525" t="1905" r="0" b="0"/>')
    expect(result.xml).toContain('descr="Moved"')
    expect(result.xml).toContain('cx="952500"') // 100px
    expect(result.xml).toContain('<wp:docPr id="8"') // identity preserved
    expect(result.derived.sourceHash).not.toBe(derived.sourceHash)
    expect(result.derived.placement).toMatchObject({ wrap: 'topAndBottom' })
    expect(result.derived.placement.wrapText).toBeUndefined()
    expect(result.derived.standalone.widthEmu).toBe(952500)
    expect(result.derived.standalone.alt).toBe('Moved')
    expect(isWordAnchoredDrawingPublication(result.derived)).toBe(true)
  })

  it('replaces media with verified same-type bytes and re-pins checksums', () => {
    const { f, node, derived, documentXml, block } = published()
    const edited = clone(node)
    ;(edited.content![0].attrs as any).src = dataUrl(PNG)
    const result = compileInsertedAnchoredDrawingEdit(documentXml, edited, node, block, f.ctx, derived)
    const part = f.parts.find(item => item.name === derived.standalone.partName)!
    expect(part.data.equals(PNG)).toBe(true)
    expect(result.derived.standalone.checksum).not.toBe(derived.standalone.checksum)
    expect(result.derived.run.checksum).toBe(result.derived.standalone.checksum)
  })

  it('supports consecutive saves through the refreshed derived mapping', () => {
    const { f, node, derived, documentXml, block } = published()
    const second = clone(node)
    ;(second.content![0].attrs as any).alt = 'Second'
    const first = compileInsertedAnchoredDrawingEdit(documentXml, second, node, block, f.ctx, derived)
    // Reparse the published document and compile the next edit against the
    // refreshed mapping: no reimport, identity stays the docPr id.
    const root = parseXml(first.xml).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const blocks = children(body).filter(item => item.type === 'tag' && name(item) === 'w:p')
    const index = findAnchoredDrawingBlock(first.xml, blocks, first.derived)
    expect(index).toBe(blocks.length - 1)
    const third = clone(second)
    ;(third.content![0].attrs as any).width = 50
    const next = compileInsertedAnchoredDrawingEdit(first.xml, third, second, blocks[index], f.ctx, first.derived)
    expect(next.xml).toContain('cx="476250"') // 50px
    expect(next.xml).toContain('descr="Second"')
    expect(next.derived.docPrId).toBe(8)
    // Unchanged nodes re-publish the recorded mapping verbatim.
    const idleRoot = parseXml(next.xml).children.find(item => name(item) === 'w:document')!
    const idleBody = children(idleRoot).find(item => name(item) === 'w:body')!
    const idleBlocks = children(idleBody).filter(item => item.type === 'tag' && name(item) === 'w:p')
    const idle = compileInsertedAnchoredDrawingEdit(next.xml, third, third,
      idleBlocks[idleBlocks.length - 1], f.ctx, next.derived)
    expect(idle.xml).toBe(next.xml)
    expect(idle.derived).toEqual(next.derived)
  })

  it('refuses edits when the source bytes drifted from the pinned publication', () => {
    const { f, node, derived, documentXml, block } = published()
    const tampered = documentXml.replace('distT="9525"', 'distT="1"')
    const root = parseXml(tampered).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const blocks = children(body).filter(item => item.type === 'tag' && name(item) === 'w:p')
    const edited = clone(node)
    ;(edited.content![0].attrs as any).alt = 'Nope'
    expect(() => compileInsertedAnchoredDrawingEdit(tampered, edited, node, blocks[blocks.length - 1], f.ctx, derived))
      .toThrow(/does not match source bytes/)
    expect(block).toBeTruthy()
  })

  it('refuses polygon wrap edits, geometry rewrites and identity reassignment', () => {
    const { f, node, derived, documentXml, block } = published()
    const tight = clone(node)
    ;(tight.content![0].attrs as any).wrap = 'tight'
    expect(() => compileInsertedAnchoredDrawingEdit(documentXml, tight, node, block, f.ctx, derived))
      .toThrow(/Unsupported Word anchored image edit|polygon/)
    const forged = clone(node)
    ;(forged.content![0].attrs as any).wordAnchorGeometry = { version: 1 }
    expect(() => compileInsertedAnchoredDrawingEdit(documentXml, forged, node, block, f.ctx, derived))
      .toThrow(/read-only/)
    const rebound = clone(node)
    ;(rebound.content![0].attrs as any).wordAnchorRun = { version: 1, runOrdinal: 0 }
    expect(() => compileInsertedAnchoredDrawingEdit(documentXml, rebound, node, block, f.ctx, derived))
      .toThrow(/unbound/)
    const moved = clone(node)
    moved.attrs = { blockId: 'other' }
    expect(() => compileInsertedAnchoredDrawingEdit(documentXml, moved, node, block, f.ctx, derived))
      .toThrow(/identity changed/)
  })
})

describe('inserted anchored drawing removal', () => {
  it('verifies identity before removal and detects missing or ambiguous blocks', () => {
    const f = fixture()
    const node = insertedNode()
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    const { documentXml, block, blocks } = publish(f, paragraph)
    expect(() => verifyAnchoredDrawingRemoval(documentXml, block, derived, f.ctx)).not.toThrow()
    expect(findAnchoredDrawingBlock(documentXml, blocks.slice(0, 1), derived)).toBe(-1)
    const duplicated = publish({ ...f, documentXml }, paragraph)
    expect(() => findAnchoredDrawingBlock(duplicated.documentXml, duplicated.blocks, derived))
      .toThrow(/ambiguous/)
  })

  it('refuses removal when the media or identity no longer match', () => {
    const f = fixture()
    const node = insertedNode()
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    const { block } = publish(f, paragraph)
    const tamperedDoc = f.documentXml.replace('<w:sectPr/>', `${paragraph}<w:sectPr/>`)
    f.parts.find(part => part.name === derived.standalone.partName)!.data = Buffer.from(PNG)
    const root = parseXml(tamperedDoc).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const blocks = children(body).filter(item => item.type === 'tag' && name(item) === 'w:p')
    expect(() => verifyAnchoredDrawingRemoval(tamperedDoc, blocks[blocks.length - 1], derived, f.ctx))
      .toThrow(/does not match verified package bytes|does not match source bytes/)
  })
})

describe('WordAnchorEdit interop', () => {
  it('keeps the emitted edit surface inside the shared bounded contract', () => {
    // The control-side contract: partial distances/extents stay valid edits.
    expect(isWordAnchorEdit({ version: 1, wrap: 'none', behindDoc: true })).toBe(true)
    expect(isWordAnchorEdit({ version: 1, distance: { top: 9525 } })).toBe(true)
    expect(isWordAnchorEdit({ version: 1, effectExtent: { left: -100 } })).toBe(true)
    expect(isWordAnchorEdit({ version: 1, wrap: 'tight' })).toBe(false)
  })
})

// Type-level smoke: the publication type stays exported for the parent merge.
const _typecheck: WordAnchoredDrawingPublication | null = null
void _typecheck

// ── Track 4 polygon wraps + bounded visual effects ──────────────────────

const AUTHORED_POLYGON: WordWrapPolygonAuthored = {
  width: 1905000, height: 952500,
  points: [{ x: 0, y: 0 }, { x: 1905000, y: 0 }, { x: 1905000, y: 952500 }, { x: 0, y: 0 }]
}
const POLYGON_XML = '<wp:wrapPolygon edited="0"><wp:start x="0" y="0"/>' +
  '<wp:lineTo x="1905000" y="0"/><wp:lineTo x="1905000" y="952500"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon>'

/** Standalone anchored paragraph with a captured tight polygon + optional effectLst. */
const tightAnchorParagraph = (opts: { wrapText?: string; edited?: string; effectLst?: string; alt?: string } = {}) =>
  '<w:p><w:r><w:drawing>' +
  `<wp:anchor xmlns:wp="${WP}" behindDoc="0">` +
  '<wp:simplePos x="0" y="0"/>' +
  '<wp:positionH relativeFrom="page"><wp:posOffset>9525</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="margin"><wp:align>top</wp:align></wp:positionV>' +
  '<wp:extent cx="1905000" cy="952500"/>' +
  `<wp:wrapTight wrapText="${opts.wrapText ?? 'bothSides'}">` +
  POLYGON_XML.replace('edited="0"', `edited="${opts.edited ?? '0'}"`) +
  '</wp:wrapTight>' +
  `<wp:docPr id="7" name="Anchored"${opts.alt ? ` descr="${opts.alt}"` : ''}/>` +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${opts.effectLst ?? ''}</pic:spPr></pic:pic>` +
  '</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>'

const SHADOW_LST = '<a:effectLst><a:outerShdw blurRad="38100" dist="19050" dir="2700000" rotWithShape="0">' +
  '<a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst>'

describe('authored polygon and effects contracts', () => {
  it('accepts a bounded explicitly-closed authored polygon', () => {
    expect(isWordWrapPolygonAuthored(AUTHORED_POLYGON)).toBe(true)
    expect(isWordAuthoredPolygonWrap({ version: 1, wrap: 'tight', polygon: AUTHORED_POLYGON })).toBe(true)
    expect(isWordAuthoredPolygonWrap({ version: 1, wrap: 'through', wrapText: 'left', polygon: AUTHORED_POLYGON })).toBe(true)
  })
  it('refuses unclosed, oversized and out-of-budget polygons', () => {
    const open = { ...AUTHORED_POLYGON, points: AUTHORED_POLYGON.points.slice(0, 3) }
    expect(isWordWrapPolygonAuthored(open)).toBe(false) // not closed (and <4)
    const unclosed = { ...AUTHORED_POLYGON, points: [...AUTHORED_POLYGON.points.slice(0, 3), { x: 5, y: 5 }] }
    expect(isWordWrapPolygonAuthored(unclosed)).toBe(false) // last != first
    const huge = { ...AUTHORED_POLYGON,
      points: [...AUTHORED_POLYGON.points.slice(0, 3), { x: 10 ** 9, y: 0 }, AUTHORED_POLYGON.points[0]] }
    expect(isWordWrapPolygonAuthored(huge)).toBe(false)
    const many = { ...AUTHORED_POLYGON, points: Array.from({ length: 65 }, (_, i) => ({ x: i, y: 0 })) }
    many.points[64] = { x: 0, y: 0 }
    expect(isWordWrapPolygonAuthored(many)).toBe(false) // >64 points
    expect(isWordAuthoredPolygonWrap({ version: 1, wrap: 'square', polygon: AUTHORED_POLYGON })).toBe(false)
  })
  it('accepts bounded effects and refuses out-of-budget values', () => {
    expect(isWordDrawingEffects({ version: 1, glow: { color: { hex: 'FFD700', alpha: 100000 }, radiusEmu: 47625 } })).toBe(true)
    expect(isWordDrawingEffects({ version: 1, outerShadow: { color: { hex: '000000' },
      blurRadiusEmu: 38100, distanceEmu: 19050, direction: 2700000 } })).toBe(true)
    expect(isWordDrawingEffects({ version: 1 })).toBe(false) // empty subset is meaningless
    expect(isWordDrawingEffects({ version: 1, glow: { color: { hex: 'red' }, radiusEmu: 1 } })).toBe(false)
    expect(isWordDrawingEffects({ version: 1, glow: { color: { hex: 'FFD700', alpha: 100001 }, radiusEmu: 1 } })).toBe(false)
    expect(isWordDrawingEffects({ version: 1, outerShadow: { color: { hex: '000000' },
      blurRadiusEmu: 1, distanceEmu: 1, direction: 21600001 } })).toBe(false)
  })
  it('validates the structural edit contract: polygon wraps need polygons, clears need safe wraps', () => {
    expect(isWordAnchoredStructuralEdit({ version: 1, wrap: 'tight', polygon: AUTHORED_POLYGON })).toBe(true)
    expect(isWordAnchoredStructuralEdit({ version: 1, wrap: 'tight' })).toBe(false)
    expect(isWordAnchoredStructuralEdit({ version: 1, wrap: 'square', polygon: null })).toBe(true)
    expect(isWordAnchoredStructuralEdit({ version: 1, wrap: 'tight', polygon: null })).toBe(false)
    expect(isWordAnchoredStructuralEdit({ version: 1, wrap: 'none', wrapText: 'left' })).toBe(false)
    expect(isWordAnchoredStructuralEdit({ version: 1, wrapText: 'largest' })).toBe(true)
    expect(isWordAnchoredStructuralEdit({ version: 1,
      effects: { version: 1, glow: { color: { hex: 'FFFFFF' }, radiusEmu: 9525 } } })).toBe(true)
    expect(isWordAnchoredStructuralEdit({ version: 1, effects: null })).toBe(true)
    expect(isWordAnchoredStructuralEdit({ version: 1 })).toBe(false)
  })
  it('placement: tight/through require an authored polygon; polygon is forbidden on safe wraps', () => {
    const base = { version: 1 as const, behindDoc: false,
      positionH: { align: 'center' as const }, positionV: { offsetEmu: 0 } }
    expect(isWordAnchoredPlacement({ ...base, wrap: 'tight', polygon: AUTHORED_POLYGON })).toBe(true)
    expect(isWordAnchoredPlacement({ ...base, wrap: 'through', polygon: AUTHORED_POLYGON,
      wrapText: 'left' })).toBe(true)
    expect(isWordAnchoredPlacement({ ...base, wrap: 'tight' })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, wrap: 'square', polygon: AUTHORED_POLYGON })).toBe(false)
    expect(isWordAnchoredPlacement({ ...base, wrap: 'square',
      effects: { version: 1 as const, glow: { color: { hex: 'FFFFFF' }, radiusEmu: 9525 } } })).toBe(true)
  })
})

describe('anchored insertion with authored polygon wrap and effects', () => {
  it('renders wrapTight with the authored polygon and effectLst in CT_ShapeProperties order', () => {
    const f = fixture()
    const node = insertedNode({
      wordWrapPolygon: { version: 1, wrap: 'tight', wrapText: 'largest', polygon: AUTHORED_POLYGON },
      wordEffects: { version: 1, glow: { color: { hex: 'FFD700', alpha: 80000 }, radiusEmu: 47625 },
        outerShadow: { color: { hex: '000000' }, blurRadiusEmu: 38100, distanceEmu: 19050, direction: 2700000 } }
    }, 'blk-tight')
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    expect(paragraph).toContain(`<wp:wrapTight wrapText="largest">${POLYGON_XML}</wp:wrapTight>`)
    // EG_Effects order inside effectLst: glow before outerShdw.
    expect(paragraph).toContain('<a:effectLst><a:glow rad="47625">' +
      '<a:srgbClr val="FFD700"><a:alpha val="80000"/></a:srgbClr></a:glow>' +
      '<a:outerShdw blurRad="38100" dist="19050" dir="2700000" rotWithShape="0">' +
      '<a:srgbClr val="000000"/></a:outerShdw></a:effectLst>')
    // CT_ShapeProperties order: xfrm, prstGeom, effectLst (before </pic:spPr>).
    expect(paragraph.indexOf('<a:prstGeom')).toBeLessThan(paragraph.indexOf('<a:effectLst>'))
    expect(paragraph.indexOf('<a:effectLst>')).toBeLessThan(paragraph.indexOf('</pic:spPr>'))
    expect(derived.placement.polygon).toEqual(AUTHORED_POLYGON)
    expect(derived.placement.effects?.glow?.color.hex).toBe('FFD700')
    // Re-import proof: the published bytes parse back with captured geometry.
    const { documentXml, block } = publish(f, paragraph)
    const reparsed = importAnchoredImageBlock(block, 1, f.ctx)!
    expect(reparsed.type).toBe('paragraph')
    const childAttrs = reparsed.content![0].attrs as any
    expect(childAttrs.wrap).toBe('tight')
    expect(childAttrs.wordAnchorGeometry.polygon.points).toHaveLength(4)
    void documentXml
  })

  it('refuses tight/through insertion without an authored polygon', () => {
    const f = fixture()
    expect(() => renderNewAnchoredDrawingParagraph(insertedNode({ wrap: 'tight' }), f.ctx, f.documentXml))
      .toThrow(/placement/)
  })
})

describe('inserted anchored polygon/effect edits across restarts', () => {
  function publishedTight() {
    const f = fixture()
    const node = insertedNode({
      wordWrapPolygon: { version: 1, wrap: 'tight', wrapText: 'bothSides', polygon: AUTHORED_POLYGON },
      wordEffects: { version: 1, outerShadow: { color: { hex: '000000', alpha: 40000 },
        blurRadiusEmu: 38100, distanceEmu: 19050, direction: 2700000 } }
    }, 'blk-tight')
    const { paragraph, derived } = renderNewAnchoredDrawingParagraph(node, f.ctx, f.documentXml)
    const out = publish(f, paragraph)
    return { f, node, derived, ...out }
  }

  it('restart: capture re-binds, then polygon re-authoring and effect clearing compile', () => {
    const { f, node, derived, documentXml, block } = publishedTight()
    const rebound = captureAnchoredDrawingPublication(documentXml, node, block, f.ctx, derived)
    expect(rebound.placement.polygon).toEqual(AUTHORED_POLYGON)
    const edited = clone(node)
    const attrs = edited.content![0].attrs as any
    const reshaped: WordWrapPolygonAuthored = { width: 1905000, height: 952500,
      points: [{ x: 0, y: 0 }, { x: 952500, y: 0 }, { x: 1905000, y: 476250 }, { x: 952500, y: 952500 }, { x: 0, y: 0 }] }
    attrs.wordWrapPolygon = { version: 1, wrap: 'through', wrapText: 'right', polygon: reshaped }
    attrs.wordEffects = null // clear effects
    const result = compileInsertedAnchoredDrawingEdit(documentXml, edited, node, block, f.ctx, rebound)
    expect(result.xml).toContain('<wp:wrapThrough wrapText="right">')
    expect(result.xml).toContain('<wp:lineTo x="1905000" y="476250"/>')
    expect(result.xml).not.toContain('<a:effectLst>')
    expect(result.derived.placement.wrap).toBe('through')
    expect(result.derived.placement.effects).toBeUndefined()
    expect(result.derived.placement.polygon?.points).toHaveLength(5)
    expect(isWordAnchoredDrawingPublication(result.derived)).toBe(true)
  })

  it('clears a polygon wrap back to a safe mode', () => {
    const { f, node, derived, documentXml, block } = publishedTight()
    const edited = clone(node)
    const attrs = edited.content![0].attrs as any
    attrs.wordWrapPolygon = null
    attrs.wrap = 'square'
    attrs.wrapText = 'left'
    const result = compileInsertedAnchoredDrawingEdit(documentXml, edited, node, block, f.ctx, derived)
    expect(result.xml).toContain('<wp:wrapSquare wrapText="left"/>')
    expect(result.xml).not.toContain('wrapPolygon')
    expect(result.derived.placement.polygon).toBeUndefined()
    expect(result.derived.standalone.wrap).toBe('square')
  })

  it('refuses unclosed polygon edits and invalid effects', () => {
    const { f, node, derived, documentXml, block } = publishedTight()
    const edited = clone(node)
    ;(edited.content![0].attrs as any).wordWrapPolygon = { version: 1, wrap: 'tight',
      polygon: { width: 10, height: 10, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }] } }
    expect(() => compileInsertedAnchoredDrawingEdit(documentXml, edited, node, block, f.ctx, derived))
      .toThrow(/polygon/)
    const badFx = clone(node)
    ;(badFx.content![0].attrs as any).wordEffects = { version: 1, glow: { color: { hex: 'zzz' }, radiusEmu: 1 } }
    expect(() => compileInsertedAnchoredDrawingEdit(documentXml, badFx, node, block, f.ctx, derived))
      .toThrow(/effects/)
  })
})

describe('source-bound standalone anchored polygon/effect edits', () => {
  function sourceBound(body: string) {
    const f = fixture(body)
    const node = importAnchoredImageBlock(f.blocks[0], 0, f.ctx)!
    return { f, node }
  }

  it('wrapText-only edit on a captured polygon re-emits it byte-for-byte (source proof)', () => {
    const { f, node } = sourceBound(tightAnchorParagraph())
    const edited = clone(node)
    ;(edited.content![0].attrs as any).wrapText = 'left'
    const result = compileAnchoredImageEdit(f.documentXml, edited, node, f.blocks[0], f.ctx)
    expect(result.xml).toContain(`<wp:wrapTight wrapText="left">${POLYGON_XML}</wp:wrapTight>`)
    expect(result.binding.wrap).toBe('tight')
    // The captured geometry stays untouched (read-only provenance).
    expect((node.content![0].attrs as any).wordAnchorGeometry.polygon.points).toHaveLength(4)
  })

  it('refuses to normalize a non-canonical captured polygon', () => {
    const { f, node } = sourceBound(tightAnchorParagraph({ edited: '1' }))
    const edited = clone(node)
    ;(edited.content![0].attrs as any).wrapText = 'left'
    expect(() => compileAnchoredImageEdit(f.documentXml, edited, node, f.blocks[0], f.ctx))
      .toThrow(/cannot be normalized/)
  })

  it('replaces a captured polygon with an authored one and clears back', () => {
    const { f, node } = sourceBound(tightAnchorParagraph())
    const edited = clone(node)
    const diamond: WordWrapPolygonAuthored = { width: 1905000, height: 952500,
      points: [{ x: 952500, y: 0 }, { x: 1905000, y: 476250 }, { x: 952500, y: 952500 }, { x: 0, y: 476250 },
        { x: 952500, y: 0 }] }
    ;(edited.content![0].attrs as any).wordWrapPolygon = { version: 1, wrap: 'through', polygon: diamond }
    const result = compileAnchoredImageEdit(f.documentXml, edited, node, f.blocks[0], f.ctx)
    expect(result.xml).toContain('<wp:wrapThrough wrapText="bothSides">')
    expect(result.xml).toContain('<wp:lineTo x="0" y="476250"/>')
    expect(result.binding.wrap).toBe('through')
    // Downgrade: clear the authored polygon, back to square.
    const published = { ...f, documentXml: result.xml }
    const root = parseXml(result.xml).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const blocks = children(body).filter(item => item.type === 'tag' && name(item) === 'w:p')
    const reimported = importAnchoredImageBlock(blocks[0], 0, published.ctx)!
    expect((reimported.content![0].attrs as any).wrap).toBe('through')
    const cleared = clone(reimported)
    ;(cleared.content![0].attrs as any).wrap = 'square'
    ;(cleared.content![0].attrs as any).wordWrapPolygon = null
    const clearedResult = compileAnchoredImageEdit(result.xml, cleared, reimported, blocks[0], f.ctx)
    expect(clearedResult.xml).toContain('<wp:wrapSquare wrapText="bothSides"/>')
    expect(clearedResult.xml).not.toContain('wrapPolygon')
  })

  it('adds, replaces and clears bounded effects on a source-bound drawing', () => {
    const { f, node } = sourceBound(tightAnchorParagraph())
    const edited = clone(node)
    ;(edited.content![0].attrs as any).wordEffects = { version: 1,
      glow: { color: { hex: '00FF00', alpha: 60000 }, radiusEmu: 28575 } }
    const result = compileAnchoredImageEdit(f.documentXml, edited, node, f.blocks[0], f.ctx)
    expect(result.xml).toContain('<a:effectLst><a:glow rad="28575">' +
      '<a:srgbClr val="00FF00"><a:alpha val="60000"/></a:srgbClr></a:glow></a:effectLst>')
    expect(result.xml.indexOf('<a:prstGeom')).toBeLessThan(result.xml.indexOf('<a:effectLst>'))
    // Round-trip: parse the published drawing, then clear the effects.
    const root = parseXml(result.xml).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const blocks = children(body).filter(item => item.type === 'tag' && name(item) === 'w:p')
    const drawingNode = children(children(blocks[0])[0]).find(item => name(item) === 'w:drawing')!
    const parsed = parseDrawing(drawingNode)!
    expect(parsed.effectList).toBeTruthy()
    const reimported = importAnchoredImageBlock(blocks[0], 0, f.ctx)!
    const cleared = clone(reimported)
    ;(cleared.content![0].attrs as any).wordEffects = null
    const clearedResult = compileAnchoredImageEdit(result.xml, cleared, reimported, blocks[0], f.ctx)
    expect(clearedResult.xml).not.toContain('<a:effectLst>')
  })

  it('does not reuse a shadowed DrawingML prefix or admit foreign shape children by local name', () => {
    const shadowed = tightAnchorParagraph().replace(/<pic:spPr>[\s\S]*?<\/pic:spPr>/,
      `<pic:spPr xmlns:a="urn:foreign" xmlns:dml="${A}"><dml:prstGeom prst="rect"><dml:avLst/></dml:prstGeom></pic:spPr>`)
    const { f, node } = sourceBound(shadowed)
    const edited = clone(node)
    ;(edited.content![0].attrs as any).wordEffects = { version: 1,
      glow: { color: { hex: '00FF00' }, radiusEmu: 9525 } }
    const result = compileAnchoredImageEdit(f.documentXml, edited, node, f.blocks[0], f.ctx)
    expect(result.xml).toContain('<dml:effectLst>')
    expect(result.xml).not.toContain('<a:effectLst>')
    const foreign = tightAnchorParagraph().replace('<a:xfrm>', '<foreign:xfrm xmlns:foreign="urn:foreign">')
      .replace('</a:xfrm>', '</foreign:xfrm>')
    const other = sourceBound(foreign)
    const rejected = clone(other.node)
    ;(rejected.content![0].attrs as any).wordEffects = { version: 1,
      glow: { color: { hex: '00FF00' }, radiusEmu: 9525 } }
    expect(() => compileAnchoredImageEdit(other.f.documentXml, rejected, other.node, other.f.blocks[0], other.f.ctx))
      .toThrow(/unsupported content/)
  })

  it('preserves unknown effect XML untouched and refuses effect edits on it', () => {
    const { f, node } = sourceBound(tightAnchorParagraph({ effectLst: '<a:effectLst><a:reflection/></a:effectLst>' }))
    // Non-effect edits keep the unknown effectLst byte-for-byte.
    const altEdit = clone(node)
    ;(altEdit.content![0].attrs as any).alt = 'Touched'
    const result = compileAnchoredImageEdit(f.documentXml, altEdit, node, f.blocks[0], f.ctx)
    expect(result.xml).toContain('<a:effectLst><a:reflection/></a:effectLst>')
    expect(result.xml).toContain('descr="Touched"')
    // Effect edits on unknown effect XML refuse.
    const fxEdit = clone(node)
    ;(fxEdit.content![0].attrs as any).wordEffects = { version: 1, glow: { color: { hex: 'FF0000' }, radiusEmu: 9525 } }
    expect(() => compileAnchoredImageEdit(f.documentXml, fxEdit, node, f.blocks[0], f.ctx))
      .toThrow(/unsupported effect XML/)
    const fxPrior = clone(node)
    ;(fxPrior.content![0].attrs as any).wordEffects = { version: 1,
      glow: { color: { hex: 'FF0000' }, radiusEmu: 9525 } }
    const clearFx = clone(fxPrior)
    ;(clearFx.content![0].attrs as any).wordEffects = null
    expect(() => compileAnchoredImageEdit(f.documentXml, clearFx, fxPrior, f.blocks[0], f.ctx))
      .toThrow(/unsupported effect XML/)
  })

  it('round-trips a canonical captured effectLst (edit in place)', () => {
    const { f, node } = sourceBound(tightAnchorParagraph({ effectLst: SHADOW_LST }))
    const edited = clone(node)
    ;(edited.content![0].attrs as any).wordEffects = { version: 1,
      outerShadow: { color: { hex: '000000', alpha: 40000 }, blurRadiusEmu: 38100, distanceEmu: 19050,
        direction: 2700000 },
      glow: { color: { hex: 'FFFFFF' }, radiusEmu: 9525 } }
    const result = compileAnchoredImageEdit(f.documentXml, edited, node, f.blocks[0], f.ctx)
    expect(result.xml).toContain('<a:glow rad="9525"><a:srgbClr val="FFFFFF"/></a:glow>')
    expect(result.xml.indexOf('<a:glow')).toBeLessThan(result.xml.indexOf('<a:outerShdw'))
  })
})

describe('bounded anchored reference edits', () => {
  it('validates reference axes without admitting unknown names or reference-only position shapes', () => {
    expect(isWordAnchorEdit({ version: 1, positionH: { align: 'left', relativeFrom: 'margin' } })).toBe(true)
    expect(isWordAnchorEdit({ version: 1, positionV: { offsetEmu: 0, relativeFrom: 'line' } })).toBe(true)
    for (const positionH of [
      { align: 'left', relativeFrom: 'line' }, { align: 'left', relativeFrom: '' },
      { align: 'left', relativeFrom: 1 }, { relativeFrom: 'page' }
    ]) expect(isWordAnchorEdit({ version: 1, positionH })).toBe(false)
    expect(isWordAnchorEdit({ version: 1, positionV: { align: 'top', relativeFrom: 'column' } })).toBe(false)
  })

  it.each(['"', "'"])('preserves source attributes and %s quote style when changing only a reference', quote => {
    const body = EXISTING_ANCHOR.replace('relativeFrom="page"',
      `xmlns:x="urn:extension" x:keep="unchanged > relativeFrom='page'" relativeFrom=${quote}page${quote}`)
    const f = fixture(body)
    const previous = importAnchoredImageBlock(f.blocks[0], 0, f.ctx)!
    const edited = clone(previous), before = JSON.stringify(previous)
    edited.content![0].attrs!.positionH = { offsetEmu: 9525, relativeFrom: 'column' }
    const result = compileAnchoredImageEdit(f.documentXml, edited, previous, f.blocks[0], f.ctx)
    expect(result.xml).toBe(f.documentXml.replace(` relativeFrom=${quote}page${quote}>`, ` relativeFrom=${quote}column${quote}>`))
    expect(JSON.stringify(previous)).toBe(before)
    expect(f.parts.find(part => part.name === 'word/media/image1.png')!.data).toEqual(PNG)
  })

  it('keeps adjacent text and a second drawing byte-exact in a mixed paragraph', () => {
    const run = EXISTING_ANCHOR.slice(5, -6)
    const f = fixture(`<w:p><w:r><w:t>Before</w:t></w:r>${run}` +
      '<w:r><w:t>After</w:t></w:r>' + run.replace('id="7"', 'id="9"') + '</w:p>')
    const previous = importMixedImageParagraph(f.blocks[0], 0, f.ctx)!
    const edited = clone(previous)
    edited.content!.find(child => child.type === 'anchoredImage')!.attrs!.positionH =
      { offsetEmu: 9525, relativeFrom: 'margin' }
    const result = compileMixedImageParagraphEdits(f.documentXml, edited, previous, f.blocks[0], f.ctx)
    expect(result.xml).toBe(f.documentXml.replace('relativeFrom="page"', 'relativeFrom="margin"'))
    const root = parseXml(result.xml).children.find(item => name(item) === 'w:document')!
    const body = children(root).find(item => name(item) === 'w:body')!
    const block = children(body).find(item => name(item) === 'w:p')!
    const again = clone(edited)
    again.content!.find(child => child.type === 'anchoredImage')!.attrs!.positionH =
      { offsetEmu: 9525, relativeFrom: 'column' }
    const second = compileMixedImageParagraphEdits(result.xml, again, edited, block, f.ctx, { derived: result.derived })
    expect(second.xml).toBe(f.documentXml.replace('relativeFrom="page"', 'relativeFrom="column"'))
  })

  it('refuses simple positioning and duplicate position elements without changing source parts', () => {
    for (const body of [
      EXISTING_ANCHOR.replace('behindDoc="0"', 'behindDoc="0" simplePos="1"'),
      EXISTING_ANCHOR.replace('relativeFrom="page"', 'relativeFrom="page" relativeFrom="margin"'),
      EXISTING_ANCHOR.replace('<wp:extent', '<wp:positionH relativeFrom="margin"><wp:align>left</wp:align></wp:positionH><wp:extent')
    ]) {
      const f = fixture(body)
      const previous = importAnchoredImageBlock(f.blocks[0], 0, f.ctx)!
      const edited = clone(previous)
      edited.content![0].attrs!.positionH = { offsetEmu: 9525, relativeFrom: 'margin' }
      const before = f.parts.map(part => Buffer.from(part.data))
      expect(() => compileAnchoredImageEdit(f.documentXml, edited, previous, f.blocks[0], f.ctx))
        .toThrow(/simple-position|ambiguous/)
      f.parts.forEach((part, index) => expect(part.data).toEqual(before[index]))
    }
  })
})

describe('mixed-paragraph anchored runs support polygon and effect authoring', () => {
  it('compiles polygon and effect edits on anchored runs inside mixed paragraphs across chained compiles', () => {
    const body = `<w:p><w:r><w:t xml:space="preserve">x</w:t></w:r>` +
      tightAnchorParagraph().slice(5, -6) + '</w:p>'
    const f = fixture(body)
    const blocks = f.blocks
    // Import via the mixed importer (text + anchored run).
    const node = importMixedImageParagraph(blocks[0], 0, f.ctx)!
    const previous = clone(node)
    const edited = clone(node)
    const anchored = edited.content!.find(child => child.type === 'anchoredImage')!
    ;(anchored.attrs as any).wordEffects = { version: 1, glow: { color: { hex: 'FF0000' }, radiusEmu: 9525 } }
    ;(anchored.attrs as any).wordWrapPolygon = {
      version: 1,
      wrap: 'through',
      wrapText: 'left',
      polygon: { width: 1905000, height: 952500, points: [{ x: 0, y: 0 }, { x: 1905000, y: 0 }, { x: 1905000, y: 952500 }, { x: 0, y: 952500 }, { x: 0, y: 0 }] }
    }
    const result = compileMixedImageParagraphEdits(f.documentXml, edited, previous, blocks[0], f.ctx)
    expect(result.xml).toContain('<wp:wrapThrough wrapText="left">')
    expect(result.xml).toContain('<a:glow rad="9525"><a:srgbClr val="FF0000"/></a:glow>')

    // Chained edit on the derived paragraph binding: convert wrap to square and add outerShadow
    const root2 = parseXml(result.xml).children.find(n => name(n) === 'w:document')!
    const body2 = children(root2).find(n => name(n) === 'w:body')!
    const block2 = children(body2).find(n => n.type === 'tag' && name(n) === 'w:p')!
    const prev2 = clone(edited)
    ;(prev2.attrs as any).wordImageRuns = result.binding
    const edited2 = clone(prev2)
    const anchored2 = edited2.content!.find(child => child.type === 'anchoredImage')!
    ;(anchored2.attrs as any).wrap = 'square'
    ;(anchored2.attrs as any).wrapText = 'right'
    ;(anchored2.attrs as any).wordWrapPolygon = null
    ;(anchored2.attrs as any).wordEffects = {
      version: 1,
      outerShadow: { color: { hex: '000000', alpha: 50000 }, blurRadiusEmu: 25400, distanceEmu: 12700, direction: 5400000 }
    }
    const result2 = compileMixedImageParagraphEdits(result.xml, edited2, prev2, block2, f.ctx, { derived: result.derived })
    expect(result2.xml).toContain('<wp:wrapSquare wrapText="right"')
    expect(result2.xml).not.toContain('<wp:wrapThrough')
    expect(result2.xml).toContain('<a:outerShdw')
    expect(result2.xml).not.toContain('<a:glow')
  })
})
