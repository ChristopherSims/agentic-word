import { describe, expect, it } from 'vitest'
import {
  importMixedImageParagraph, importAnchoredImageBlock,
  compileMixedImageParagraphEdits, compileAnchoredImageEdit
} from '../../src/main/ooxml/advanced-images'
import { importImageBlock } from '../../src/main/ooxml/images'
import {
  isWordImageParagraph, isWordAnchorEdit, isWordAnchoredRunImage, isWordImageRunBinding, isWordRunMark
} from '../../src/shared/ooxml-complex-content'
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

const textRun = (value: string, rPr = '') =>
  `<w:r>${rPr}<w:t xml:space="preserve">${value}</w:t></w:r>`

const anchorRun = (id: string, opts: { wrap?: string; behindDoc?: string; posH?: string; posV?: string; alt?: string; geom?: string } = {}) =>
  '<w:r><w:drawing>' +
  `<wp:anchor xmlns:wp="${WP}" behindDoc="${opts.behindDoc ?? '0'}">` +
  '<wp:simplePos x="0" y="0"/>' +
  `<wp:positionH relativeFrom="page">${opts.posH ?? '<wp:posOffset>9525</wp:posOffset>'}</wp:positionH>` +
  `<wp:positionV relativeFrom="margin">${opts.posV ?? '<wp:align>top</wp:align>'}</wp:positionV>` +
  '<wp:extent cx="1905000" cy="952500"/>' +
  (opts.wrap ?? '<wp:wrapSquare wrapText="bothSides"/>') +
  `<wp:docPr id="2" name="Anchored"${opts.alt ? ` descr="${opts.alt}"` : ''}/>` +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  `<a:prstGeom prst="${opts.geom ?? 'rect'}"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>` +
  '</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: ImagePackageContext
  documentXml: string
  block: XmlNode
}

function fixture(bodyXml: string, opts: { media?: Array<{ name: string; data: Buffer }>; strict?: boolean } = {}): Fixture {
  const media = opts.media ?? [
    { name: 'word/media/image1.png', data: Buffer.from(PNG) },
    { name: 'word/media/image2.png', data: Buffer.from(PNG2) }
  ]
  const ns = opts.strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : W
  const documentXml = `<w:document xmlns:w="${ns}"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`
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
    wordNamespace: ns, relationshipNamespace: RELS }
  const root = parseXml(documentXml).children.find(node => name(node) === 'w:document')!
  const body = children(root).find(node => name(node) === 'w:body')!
  const block = children(body).find(node => name(node) === 'w:p')!
  return { parts, ctx, documentXml, block }
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const deepFreeze = (value: any): any => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}
const MIXED = `<w:p>${textRun('before ')}${inlineRun('rId10', 'First')}${textRun(' mid ')}${inlineRun('rId11', 'Second', 952500, 952500)}${textRun(' after')}</w:p>`

describe('mixed-image paragraph import', () => {
  it('imports text plus multiple inline drawings as ONE model block with run bindings and provenance marks', () => {
    const { ctx, block } = fixture(MIXED)
    const node = importMixedImageParagraph(block, 4, ctx)!
    expect(node.type).toBe('paragraph')
    expect(node.attrs?.wordBlock).toBe(4)
    const binding = node.attrs?.wordImageRuns as any
    expect(isWordImageParagraph(binding)).toBe(true)
    expect(binding.sourceBlock).toBe(4)
    expect(binding.sourceRunCount).toBe(5)
    expect(binding.runs.map((run: any) => run.runOrdinal)).toEqual([1, 3])
    expect(node.content!.map(child => child.type)).toEqual(['text', 'inlineImage', 'text', 'inlineImage', 'text'])
    const [first, second] = node.content!.filter(child => child.type === 'inlineImage')
    expect(first.attrs).toMatchObject({ runOrdinal: 1, alt: 'First', width: 200, height: 100 })
    expect(second.attrs).toMatchObject({ runOrdinal: 3, alt: 'Second', width: 100, height: 100 })
    expect(isWordImageRunBinding(first.attrs?.wordImageRun)).toBe(true)
    type Mark = { type: string; attrs?: Record<string, unknown> }
    const marksOf = (child: ModelNode) => (child.marks || []) as Mark[]
    const texts = node.content!.filter(child => child.type === 'text')
    expect(texts.map(child => child.text)).toEqual(['before ', ' mid ', ' after'])
    expect(texts.map(child => marksOf(child).find(mark => mark.type === 'wordRun')!.attrs!.runOrdinal))
      .toEqual([0, 2, 4])
    expect(texts.every(child => marksOf(child).every(mark => mark.type === 'wordRun' ? isWordRunMark(mark) : true))).toBe(true)
  })

  it('imports run formatting marks without flattening them', () => {
    const { ctx, block } = fixture(
      `<w:p>${textRun('styled ', '<w:rPr><w:b/><w:color w:val="FF0000"/></w:rPr>')}${inlineRun('rId10', 'X')}</w:p>`)
    const node = importMixedImageParagraph(block, 0, ctx)!
    const text = node.content![0]
    const marks = (text.marks || []) as Array<{ type: string; attrs?: Record<string, unknown> }>
    expect(marks.some(mark => mark.type === 'bold')).toBe(true)
    expect(marks.some(mark => mark.type === 'textStyle' && mark.attrs?.color === '#FF0000')).toBe(true)
  })

  it('imports anchored runs inside mixed paragraphs with run-level anchor bindings', () => {
    const { ctx, block } = fixture(`<w:p>${textRun('x')}${anchorRun('rId10')}</w:p>`)
    const node = importMixedImageParagraph(block, 0, ctx)!
    const anchored = node.content!.find(child => child.type === 'anchoredImage')!
    expect(anchored.attrs).toMatchObject({ runOrdinal: 1, wrap: 'square', behindDoc: false })
    expect(isWordAnchoredRunImage(anchored.attrs?.wordAnchorRun)).toBe(true)
    expect((node.attrs?.wordImageRuns as any).runs).toEqual([])
  })

  it('returns null for out-of-subset content (kept opaque), and baseline stays single-image', () => {
    const multi = fixture(`<w:p>${inlineRun('rId10', 'a')}${inlineRun('rId11', 'b')}</w:p>`)
    expect(importImageBlock(multi.block, 0, multi.ctx)).toBeNull() // baseline unchanged
    expect(importMixedImageParagraph(multi.block, 0, multi.ctx)).not.toBeNull()
    const withBreak = fixture(`<w:p><w:r><w:br/></w:r>${inlineRun('rId10', 'a')}</w:p>`)
    expect(importMixedImageParagraph(withBreak.block, 0, withBreak.ctx)).toBeNull()
    const plain = fixture('<w:p><w:r><w:t>no images</w:t></w:r></w:p>')
    expect(importMixedImageParagraph(plain.block, 0, plain.ctx)).toBeNull()
  })
})

describe('mixed-image paragraph image edits', () => {
  function edit(mutate: (node: ModelNode) => void, body = MIXED) {
    const f = fixture(body)
    const previous = importMixedImageParagraph(f.block, 2, f.ctx)!
    const node = clone(previous)
    mutate(node)
    const result = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx)
    return { ...f, node, previous, result }
  }

  it('edits one run image (alt/size) leaving every unrelated byte untouched', () => {
    const { result } = edit(node => {
      const image = node.content![3]
      image.attrs = { ...image.attrs, alt: 'Renamed', width: 400, height: 200 }
    })
    expect(result.xml).toContain('descr="Renamed"')
    expect(result.xml).toContain('descr="First"')
    expect(result.xml).toContain('cx="3810000" cy="1905000"')
    expect(result.xml).toContain('cx="1905000" cy="952500"')
    expect(result.binding.runs.find(run => run.runOrdinal === 3)).toMatchObject({ widthEmu: 3810000, alt: 'Renamed' })
    expect(result.binding.sealed).toBeUndefined()
  })

  it('replaces media bytes for one run with verified same-type data', () => {
    const { result, parts, documentXml, previous } = edit(node => {
      node.content![1].attrs = { ...node.content![1].attrs, src: `data:image/png;base64,${PNG2.toString('base64')}` }
    })
    expect(result.xml).toBe(documentXml)
    expect(parts.find(part => part.name === 'word/media/image1.png')!.data.equals(PNG2)).toBe(true)
    expect(result.binding.runs[0].checksum).not.toBe((previous.content![1].attrs!.wordImageRun as any).checksum)
  })

  it('refuses provenance reassignment and drawing removal/reorder', () => {
    expect(() => edit(node => { node.content![1].attrs = { ...node.content![1].attrs, runOrdinal: 3 } })).toThrow(/provenance|reordered|duplicated/)
    expect(() => edit(node => { node.content = node.content!.filter(child => child.type !== 'inlineImage' || child.attrs!.runOrdinal !== 1) }))
      .toThrow(/cannot be removed/)
    expect(() => edit(node => {
      const images = node.content!.filter(child => child.type === 'inlineImage')
      node.content = [node.content![0], images[1], node.content![2], images[0], node.content![4]]
    })).toThrow(/reordered|provenance/)
    expect(() => edit(node => { node.attrs = { ...node.attrs, blockId: 'other' } })).toThrow(/identity/)
    expect(() => edit(node => {
      const binding = clone(node.attrs!.wordImageRuns) as any
      binding.runs[0].relationshipId = 'rId99'
      node.attrs = { ...node.attrs, wordImageRuns: binding }
      node.content![1].attrs = { ...node.content![1].attrs, alt: 'x' }
    })).toThrow(/reassigned/)
  })

  it('is a no-op for unchanged nodes and survives consecutive publication with multiple drawings', () => {
    const f = fixture(MIXED)
    const imported = importMixedImageParagraph(f.block, 0, f.ctx)!
    const first = compileMixedImageParagraphEdits(f.documentXml, clone(imported), imported, f.block, f.ctx)
    expect(first.xml).toBe(f.documentXml)
    const edited = clone(imported)
    edited.content![1].attrs = { ...edited.content![1].attrs, width: 300 }
    edited.content![3].attrs = { ...edited.content![3].attrs, alt: 'Alt two' }
    const second = compileMixedImageParagraphEdits(f.documentXml, edited, imported, f.block, f.ctx)
    // Consecutive save with derived bindings rebound: no further changes.
    const rebound = clone(edited)
    rebound.attrs = { ...rebound.attrs, wordImageRuns: clone(second.binding) }
    rebound.content = rebound.content!.map(child => {
      if (child.type !== 'inlineImage') return child
      const run = second.binding.runs.find(item => item.runOrdinal === child.attrs!.runOrdinal)!
      return { ...child, attrs: { ...child.attrs, wordImageRun: run } }
    })
    const reparsed = parseXml(second.xml)
    const reblock = children(children(reparsed.children.find(node => name(node) === 'w:document')!)
      .find(node => name(node) === 'w:body')!).find(node => name(node) === 'w:p')!
    const third = compileMixedImageParagraphEdits(second.xml, clone(rebound), rebound, reblock, f.ctx)
    expect(third.xml).toBe(second.xml)
  })

  it('treats frozen caller models as read-only', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content![1].attrs = { ...node.content![1].attrs, alt: 'Fresh' }
    const result = compileMixedImageParagraphEdits(f.documentXml, deepFreeze(node), deepFreeze(previous), f.block, f.ctx)
    expect(result.xml).toContain('descr="Fresh"')
  })
})

describe('mixed-image paragraph text editing', () => {
  function edit(mutate: (node: ModelNode) => void, body = MIXED) {
    const f = fixture(body)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const node = clone(previous)
    mutate(node)
    const result = compileMixedImageParagraphEdits(f.documentXml, node, previous, f.block, f.ctx)
    return { ...f, node, previous, result }
  }

  it('edits text inside a source run while keeping drawings byte-identical', () => {
    const { documentXml, result } = edit(node => {
      node.content![0].text = 'earlier '
    })
    expect(result.xml).toContain('>earlier <')
    expect(result.xml).not.toContain('>before <')
    const drawing = (xml: string, id: string) => {
      const at = xml.indexOf(`r:embed="${id}"`)
      return xml.slice(xml.lastIndexOf('<w:r>', at), xml.indexOf('</w:r>', at) + 6)
    }
    expect(drawing(result.xml, 'rId10')).toBe(drawing(documentXml, 'rId10'))
    expect(drawing(result.xml, 'rId11')).toBe(drawing(documentXml, 'rId11'))
    expect(result.binding.sealed).toBeUndefined() // same run count: stays editable
  })

  it('supports simultaneous text, resize and alt edits in one publication', () => {
    const { result } = edit(node => {
      node.content![0].text = 'intro '
      node.content![3].attrs = { ...node.content![3].attrs, width: 400, height: 200, alt: 'Both' }
    })
    expect(result.xml).toContain('>intro <')
    expect(result.xml).toContain('descr="Both"')
    expect(result.xml).toContain('cx="3810000" cy="1905000"')
    expect(result.xml).toContain('descr="First"')
  })

  it('splits partial-run formatting into runs cloning the source rPr', () => {
    const body = `<w:p>${textRun('ab', '<w:rPr><w:color w:val="FF0000"/></w:rPr>')}${inlineRun('rId10', 'X')}</w:p>`
    const { result } = edit(node => {
      const text = node.content![0]
      const textMarks = (text.marks || []) as Array<{ type: string; attrs?: Record<string, unknown> }>
      const provenance = textMarks.filter(mark => mark.type === 'wordRun')
      const style = textMarks.filter(mark => mark.type === 'textStyle')
      node.content = [
        { type: 'text', text: 'a', marks: [...style, ...provenance] },
        { type: 'text', text: 'b', marks: [...style, { type: 'bold' }, ...provenance] },
        ...node.content!.slice(1)
      ]
    }, body)
    expect(result.xml).toContain('<w:t xml:space="preserve">a</w:t>')
    expect(result.xml).toContain('<w:b/>')
    expect(result.xml.match(/w:color w:val="FF0000"/g)!.length).toBe(2) // cloned, not flattened
    expect(result.binding.sealed).toBeUndefined() // derived segment map replaces sealing
    expect(result.binding.sourceRunCount).toBe(3)
    // Canonical ordinal 0 now owns the two split physical runs.
    expect(result.derived.segments.find(segment => segment.canonical === 0)).toMatchObject({ start: 0, end: 2, text: 'ab' })
    expect(result.derived.sourceHash).toMatch(/^sha256:/)
  })

  it('inserts and deletes text around drawings without touching drawing XML', () => {
    const { result } = edit(node => {
      node.content = [
        node.content![0],
        { type: 'text', text: 'inserted ', marks: [{ type: 'bold' }] }, // no wordRun: fresh text
        ...node.content!.slice(1).filter((_, index) => index !== 1) // delete the ' mid ' segment
      ]
    })
    expect(result.xml).toContain('<w:b/>')
    expect(result.xml).toContain('>inserted <')
    expect(result.xml).not.toContain('>mid <')
    expect(result.xml).toContain('r:embed="rId10"')
    expect(result.xml).toContain('r:embed="rId11"')
    expect(result.binding.sealed).toBeUndefined()
    expect(result.binding.sourceRunCount).toBe(5) // -1 deleted +1 inserted
    // The inserted text maps to a canonical-null segment anchored in place.
    expect(result.derived.segments.some(segment => segment.canonical === null && segment.text === 'inserted ')).toBe(true)
  })

  it('chains structural edits through the derived publication map (no reimport, no sealing)', () => {
    const f = fixture(MIXED)
    const previous = importMixedImageParagraph(f.block, 0, f.ctx)!
    const inserted = clone(previous)
    inserted.content = [...inserted.content!, { type: 'text', text: ' tail', marks: [] }]
    const first = compileMixedImageParagraphEdits(f.documentXml, inserted, previous, f.block, f.ctx)
    expect(first.binding.sealed).toBeUndefined()
    expect(first.derived.segments.some(segment => segment.canonical === null && segment.text === ' tail')).toBe(true)
    const reblock = (xml: string) => {
      const reparsed = parseXml(xml)
      return children(children(reparsed.children.find(node => name(node) === 'w:document')!)
        .find(node => name(node) === 'w:body')!).find(node => name(node) === 'w:p')!
    }
    // Chained edit: canonical text, the inserted text and an image all move
    // forward together using ONLY the derived map (baseline model untouched).
    const second = clone(inserted)
    second.content![0].text = 'earlier '
    second.content![second.content!.length - 1].text = ' longer tail'
    second.content![1].attrs = { ...second.content![1].attrs, alt: 'Second pass' }
    const chained = compileMixedImageParagraphEdits(first.xml, second, inserted, reblock(first.xml), f.ctx,
      { derived: first.derived })
    expect(chained.xml).toContain('>earlier <')
    expect(chained.xml).toContain(' longer tail<')
    expect(chained.xml).toContain('descr="Second pass"')
    expect(chained.xml).toContain('descr="Second"')
    // Third consecutive save: split a canonical run around the drawing.
    const thirdModel = clone(second)
    const textMarks = (thirdModel.content![2].marks || []) as Array<{ type: string; attrs?: Record<string, unknown> }>
    thirdModel.content = [
      ...thirdModel.content!.slice(0, 2),
      { type: 'text', text: ' m', marks: textMarks },
      { type: 'text', text: 'id ', marks: [...textMarks.filter(mark => mark.type !== 'wordRun'), { type: 'bold' },
        ...textMarks.filter(mark => mark.type === 'wordRun')] },
      ...thirdModel.content!.slice(3)
    ]
    const third = compileMixedImageParagraphEdits(chained.xml, thirdModel, second, reblock(chained.xml), f.ctx,
      { derived: chained.derived })
    expect(third.xml).toContain('<w:b/>')
    expect(third.derived.segments.find(segment => segment.canonical === 2)).toMatchObject({ text: ' mid ' })
    // Without the derived map the shifted physical runs refuse (never guessed).
    const stale = clone(second)
    stale.content![0].text = 'nope'
    expect(() => compileMixedImageParagraphEdits(first.xml, stale, second, reblock(first.xml), f.ctx))
      .toThrow(/source runs changed|derived publication/)
    // Tampered or foreign derived maps refuse.
    const tamperedHash = clone(chained.derived)
    tamperedHash.sourceHash = tamperedHash.sourceHash.replace(/[0-9a-f]{4}$/, '0000')
    expect(() => compileMixedImageParagraphEdits(chained.xml, clone(second), second, reblock(chained.xml), f.ctx,
      { derived: tamperedHash })).toThrow(/does not match source bytes/)
    const foreign = clone(chained.derived)
    foreign.blockId = '00000000-0000-4000-8000-000000000000'
    expect(() => compileMixedImageParagraphEdits(chained.xml, clone(second), second, reblock(chained.xml), f.ctx,
      { derived: foreign })).toThrow(/does not match the authored baseline/)
    const tamperedSegment = clone(chained.derived)
    tamperedSegment.segments[0].text = 'drifted'
    expect(() => compileMixedImageParagraphEdits(chained.xml, clone(second), second, reblock(chained.xml), f.ctx,
      { derived: tamperedSegment })).toThrow(/does not match source bytes/)
    // No-op saves stay byte-identical through the derived map.
    const noop = compileMixedImageParagraphEdits(chained.xml, clone(second), second, reblock(chained.xml), f.ctx,
      { derived: chained.derived })
    expect(noop.xml).toBe(chained.xml)
  })

  it('refuses unknown marks, control characters and marks on drawing ordinals', () => {
    expect(() => edit(node => {
      node.content![0].text = 'x'
      node.content![0].marks = [{ type: 'hyperlink' } as any, ...node.content![0].marks!]
    })).toThrow(/Unsupported Word text mark/)
    expect(() => edit(node => { node.content![0].text = 'bad\x08char' })).toThrow(/control/)
    expect(() => edit(node => {
      node.content![2].marks = [{ type: 'wordRun', attrs: { runOrdinal: 1 } }] // drawing ordinal
    })).toThrow(/provenance|drawing runs cannot carry text/)
  })
})

describe('anchored image editing (source-bound paragraph + inline node)', () => {
  it('imports a standalone anchored paragraph: one block, one inline node, standalone binding', () => {
    const { ctx, block } = fixture(`<w:p>${anchorRun('rId10', { alt: 'Float' })}</w:p>`)
    const node = importAnchoredImageBlock(block, 1, ctx)!
    expect(node.type).toBe('paragraph')
    expect(node.attrs?.wordBlock).toBe(1)
    expect(node.content).toHaveLength(1)
    const inline = node.content![0]
    expect(inline.type).toBe('anchoredImage')
    expect(inline.attrs).toMatchObject({ runOrdinal: 0, alt: 'Float', wrap: 'square', behindDoc: false,
      positionH: { offsetEmu: 9525 }, positionV: { align: 'top' } })
    expect(isWordAnchoredRunImage(inline.attrs?.wordAnchorRun)).toBe(true)
    expect(node.attrs?.wordAnchorStandalone).toMatchObject({ relationshipId: 'rId10', wrap: 'square' })
  })

  it('applies wrap, behindDoc, position, size and alt edits retaining unrelated XML', () => {
    const f = fixture(`<w:p>${anchorRun('rId10', { alt: 'Float' })}</w:p>`)
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content![0].attrs = { ...node.content![0].attrs, wrap: 'topAndBottom', behindDoc: true,
      width: 400, height: 200, alt: null, positionH: { align: 'center' }, positionV: { offsetEmu: -19050 } }
    const result = compileAnchoredImageEdit(f.documentXml, node, previous, f.block, f.ctx)
    expect(result.xml).toContain('<wp:wrapTopAndBottom/>')
    expect(result.xml).toContain('behindDoc="1"')
    expect(result.xml).toContain('<wp:align>center</wp:align>')
    expect(result.xml).toContain('<wp:posOffset>-19050</wp:posOffset>')
    expect(result.xml).toContain('cx="3810000" cy="1905000"')
    expect(result.xml).not.toContain('descr=')
    expect(result.xml).toContain('<wp:simplePos x="0" y="0"/>')
    expect(result.xml).toContain('relativeFrom="page"')
    expect(result.xml).toContain('<wp:docPr id="2" name="Anchored"/>')
    expect(result.binding).toMatchObject({ wrap: 'topAndBottom', behindDoc: true, widthEmu: 3810000 })
    expect(result.binding.alt).toBeUndefined()
    expect(result.runBinding).toMatchObject({ runOrdinal: 0, widthEmu: 3810000 })
  })

  it('replaces anchored media bytes with verification', () => {
    const f = fixture(`<w:p>${anchorRun('rId10')}</w:p>`)
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const node = clone(previous)
    node.content![0].attrs = { ...node.content![0].attrs, src: `data:image/png;base64,${PNG2.toString('base64')}` }
    const result = compileAnchoredImageEdit(f.documentXml, node, previous, f.block, f.ctx)
    expect(result.xml).toBe(f.documentXml)
    expect(f.parts.find(part => part.name === 'word/media/image1.png')!.data.equals(PNG2)).toBe(true)
    expect(result.binding.checksum).not.toBe((previous.attrs!.wordAnchorStandalone as any).checksum)
  })

  it('refuses polygon wrap switches, non-rect shapes, identity and tampering', () => {
    const tight = fixture(`<w:p>${anchorRun('rId10', { wrap: '<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon><wp:start x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>' })}</w:p>`)
    const tightNode = importAnchoredImageBlock(tight.block, 0, tight.ctx)!
    const tightEdit = clone(tightNode)
    tightEdit.content![0].attrs = { ...tightEdit.content![0].attrs, wrap: 'square' }
    expect(() => compileAnchoredImageEdit(tight.documentXml, tightEdit, tightNode, tight.block, tight.ctx)).toThrow(/polygon/i)

    const ellipse = fixture(`<w:p>${anchorRun('rId10', { geom: 'ellipse' })}</w:p>`)
    const ellipseNode = importAnchoredImageBlock(ellipse.block, 0, ellipse.ctx)!
    const ellipseEdit = clone(ellipseNode)
    ellipseEdit.content![0].attrs = { ...ellipseEdit.content![0].attrs, width: 400 }
    expect(() => compileAnchoredImageEdit(ellipse.documentXml, ellipseEdit, ellipseNode, ellipse.block, ellipse.ctx)).toThrow(/shape semantics/i)

    const f = fixture(`<w:p>${anchorRun('rId10')}</w:p>`)
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const tampered = clone(previous)
    tampered.attrs = { ...tampered.attrs,
      wordAnchorStandalone: { ...(tampered.attrs!.wordAnchorStandalone as object), relationshipId: 'rId11' } }
    tampered.content![0].attrs = { ...tampered.content![0].attrs, width: 400 }
    expect(() => compileAnchoredImageEdit(f.documentXml, tampered, previous, f.block, f.ctx)).toThrow(/reassigned/)
    const tamperedPackage = fixture(`<w:p>${anchorRun('rId10')}</w:p>`)
    const anchorPrevious = importAnchoredImageBlock(tamperedPackage.block, 0, tamperedPackage.ctx)!
    tamperedPackage.parts.find(part => part.name === 'word/media/image1.png')!.data = Buffer.from(PNG2)
    const anchorEdit = clone(anchorPrevious)
    anchorEdit.content![0].attrs = { ...anchorEdit.content![0].attrs, alt: 'x' }
    expect(() => compileAnchoredImageEdit(tamperedPackage.documentXml, anchorEdit, anchorPrevious,
      tamperedPackage.block, tamperedPackage.ctx)).toThrow(/verified package bytes/)
  })

  it('no-op consecutive saves keep the XML byte-identical', () => {
    const f = fixture(`<w:p>${anchorRun('rId10', { alt: 'Keep' })}</w:p>`)
    const previous = importAnchoredImageBlock(f.block, 0, f.ctx)!
    const first = compileAnchoredImageEdit(f.documentXml, clone(previous), previous, f.block, f.ctx)
    expect(first.xml).toBe(f.documentXml)
    const rebound = clone(previous)
    rebound.attrs = { ...rebound.attrs, wordAnchorStandalone: clone(first.binding) }
    rebound.content = [{ ...rebound.content![0], attrs: { ...rebound.content![0].attrs, wordAnchorRun: clone(first.runBinding) } }]
    const second = compileAnchoredImageEdit(first.xml, clone(rebound), rebound, f.block, f.ctx)
    expect(second.xml).toBe(f.documentXml)
  })
})

describe('shared advanced contracts', () => {
  it('validates bounded contracts and rejects out-of-range values', () => {
    expect(isWordImageParagraph({ version: 1, sourceBlock: 0, sourceRunCount: 1, runs: [{ version: 1 }] })).toBe(false)
    expect(isWordImageParagraph({ version: 1, sourceBlock: 0, sourceRunCount: 1, runs: [] })).toBe(true) // anchored-only
    expect(isWordImageParagraph({ version: 1, sourceBlock: 0, runs: [] } as any)).toBe(false) // missing sourceRunCount
    expect(isWordAnchorEdit({ version: 1, wrap: 'tight' })).toBe(false)
    expect(isWordAnchorEdit({ version: 1, positionH: { offsetEmu: 9525 * 40001 } })).toBe(false)
    expect(isWordAnchorEdit({ version: 1, positionH: { align: 'left', offsetEmu: 5 } })).toBe(false)
    expect(isWordAnchorEdit({ version: 1, positionV: { align: 'bottom' }, alt: null })).toBe(true)
    expect(isWordAnchoredRunImage({ version: 1, runOrdinal: 256, relationshipId: 'r', partName: 'word/media/a.png',
      checksum: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', widthEmu: 1, heightEmu: 1,
      wrap: 'square', behindDoc: false })).toBe(false)
    expect(isWordRunMark({ type: 'wordRun', attrs: { runOrdinal: 2 } })).toBe(true)
    expect(isWordRunMark({ type: 'wordRun', attrs: { runOrdinal: 2, extra: 1 } })).toBe(false)
  })
})
