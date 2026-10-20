import { describe, expect, it } from 'vitest'
import { children, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import {
  importObjectParagraph, compileObjectParagraph, compileObjectParagraphParts, applyObjectSidePartUpdates,
  applyCompiledObjectBindings, isObjectParagraphNode, comparableObjectParagraph,
  type ObjectParagraphAdapters
} from '../../src/main/ooxml/inline-objects'
import { equationMathML } from '../../src/main/ooxml/equations'
import { renderChartSvg } from '../../src/main/ooxml/charts'
import { isWordInlineObject, wordInlineObjectLabel, wordObjectEditKind, wordObjectRendered }
  from '../../src/shared/ooxml-image'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'
import type { ModelNode } from '../../src/main/ooxml/complex-tables'
import type { ImagePackageContext } from '../../src/main/ooxml/images'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const DGM = 'http://schemas.openxmlformats.org/drawingml/2006/diagram'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const O = 'urn:schemas-microsoft-com:office:office'
const V = 'urn:schemas-microsoft-com:vml'

const adapters: ObjectParagraphAdapters = { paragraphAttributes: () => ({}) }

/** Parse one body paragraph out of the part XML the adapter itself verifies against. */
const fixture = (body: string, parts: OoxmlZipPart[] = [], relationships = ''): { xml: string; block: XmlNode; ctx: ImagePackageContext } => {
  const xml = `<w:document xmlns:w="${W}" xmlns:m="${M}" xmlns:r="${R}" xmlns:a="${A}" xmlns:c="${C}" ` +
    `xmlns:dgm="${DGM}" xmlns:wp="${WP}" xmlns:o="${O}" xmlns:v="${V}"><w:body>${body}</w:body></w:document>`
  const parsed = parseXml(xml)
  const document = parsed.children.find(node => name(node) === 'w:document')!
  const bodyNode = children(document).find(node => name(node) === 'w:body')!
  const block = children(bodyNode).find(node => name(node) === 'w:p')!
  const all: OoxmlZipPart[] = [
    { name: 'word/document.xml', data: Buffer.from(xml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`) },
    ...parts
  ]
  return { xml, block, ctx: { parts: all, relationshipsPart: 'word/_rels/document.xml.rels', wordNamespace: W,
    relationshipNamespace: R } }
}

const rel = (id: string, type: string, target: string, extra = '') =>
  `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"${extra}/>`

const chartPart = (series = 1, points = 2, external = false) => Buffer.from(
  `<c:chartSpace xmlns:c="${C}" xmlns:r="${R}"><c:chart><c:plotArea><c:barChart>` +
  Array.from({ length: series }, (_, index) => `<c:ser><c:idx val="${index}"/><c:val><c:numCache>` +
    `<c:ptCount val="${points}"/>` + Array.from({ length: points }, (_, point) => `<c:pt idx="${point}"><c:v>${point + 1}</c:v></c:pt>`).join('') +
    `</c:numCache></c:val></c:ser>`).join('') +
  `</c:barChart></c:plotArea></c:chart>${external ? `<c:externalData r:id="rId9"/>` : ''}</c:chartSpace>`)

const chartDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/>` +
  `<wp:docPr id="7" name="Chart 1"/><a:graphic><a:graphicData uri="${C}">` +
  `<c:chart xmlns:c="${C}" xmlns:r="${R}" r:id="rId3"/></a:graphicData></a:graphic></wp:inline></w:drawing>`

const math = (text: string, runs = 1) => {
  const pieces = runs === 1 ? [text] : text.split('|')
  return `<m:oMath>${pieces.map(piece => `<m:r><m:t>${piece}</m:t></m:r>`).join('')}</m:oMath>`
}

const paragraph = (content: string) => `<w:p>${content}</w:p>`
const textRun = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`

const objectNode = (node: ModelNode, index = 0): ModelNode => node.content![index]
const plain = (node: ModelNode): string => (node.content || []).map(child => child.type === 'text' ? child.text : '').join('')

describe('inline object provenance import', () => {
  it('captures a chart with exact docPr identity, relationship and hashed internal part', () => {
    const parts = [{ name: 'word/charts/chart1.xml', data: chartPart(2, 3) }]
    const { block, ctx } = fixture(paragraph(textRun('Before ') + `<w:r>${chartDrawing}</w:r>` + textRun(' after')),
      parts, rel('rId3', 'chart', 'charts/chart1.xml'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    expect(model.attrs?.wordBlock).toBe(0)
    expect(plain(model)).toBe('Before  after')
    const object = objectNode(model, 1)
    expect(object.type).toBe('wordObject')
    expect(object.attrs?.text).toBeNull()
    const binding = object.attrs?.wordObject as Record<string, unknown>
    expect(isWordInlineObject(binding)).toBe(true)
    expect(binding.kind).toBe('chart')
    expect(binding.childOrdinal).toBe(1)
    expect(binding.docPrId).toBe(7)
    expect(binding.docPrName).toBe('Chart 1')
    expect(binding.relationshipIds).toEqual(['rId3'])
    expect(binding.parts).toEqual([{ relationshipId: 'rId3', partName: 'word/charts/chart1.xml',
      relationshipType: `${R}/chart`, byteLength: parts[0].data.length,
      checksum: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }])
    expect(binding.chart).toMatchObject({ relationshipId: 'rId3', partName: 'word/charts/chart1.xml',
      seriesCount: 2, pointCount: 6, externalData: false })
    expect(wordInlineObjectLabel(binding)).toBe('Chart')
  })

  it('captures an equation with a structure pin that is invariant under text edits', () => {
    const { block, ctx } = fixture(paragraph(textRun('Area ') + `<w:r>${math('x+1')}</w:r>`))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const object = objectNode(model, 1)
    expect(object.attrs?.text).toBe('x+1')
    const binding = object.attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('equation')
    expect(binding.equation).toMatchObject({ runCount: 1, shapeChecksum: expect.stringMatching(/^sha256:/) })
    expect(binding.parts).toEqual([])
    // A text edit leaves the structure pin untouched and round-trips exactly.
    const edited = structuredClone(model)
    objectNode(edited, 1).attrs!.text = 'x+42'
    const xml = compileObjectParagraph(ctx.parts[0].data.toString(), edited, model, block, ctx)
    expect(xml).toContain('<m:t>x+42</m:t>')
    const reparsed = fixture(xml).block
    const reopened = importObjectParagraph(reparsed, { sourceBlock: 0 }, fixture(xml, [], rel('rId3', 'chart', 'charts/chart1.xml')).ctx, adapters)!
    expect(reopened.content![1].attrs?.text).toBe('x+42')
    // The structure pin is invariant; the token/tree views follow the edit.
    const reopenedEquation = (reopened.content![1].attrs?.wordObject as Record<string, unknown>)
      .equation as Record<string, unknown>
    expect(reopenedEquation.shapeChecksum).toBe((binding.equation as Record<string, unknown>).shapeChecksum)
    expect(reopenedEquation.runCount).toBe(1)
    expect(reopenedEquation.tokens).toEqual([{ index: 0, text: 'x+42', structure: 'run' }])
    expect(JSON.stringify(reopenedEquation.tree)).toContain('x+42')
  })

  it('captures paragraph-level math (display equations) as an object slot', () => {
    const { block, ctx } = fixture(paragraph(textRun('Given ') + `<m:oMathPara>${math('y=2')}</m:oMathPara>`))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 1).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('equation')
    expect(binding.childOrdinal).toBe(1)
    expect(objectNode(model, 1).attrs?.text).toBe('y=2')
  })

  it('captures a SmartArt diagram with all four verified parts and no edit surface', () => {
    const parts = ['data1.xml', 'layout1.xml', 'quickStyle1.xml', 'colors1.xml']
      .map(name => ({ name: `word/diagrams/${name}`, data: Buffer.from('<x/>') }))
    const drawing = `<w:drawing><wp:inline><wp:docPr id="9" name="Diagram 1"/><a:graphic><a:graphicData uri="${DGM}">` +
      `<dgm:relIds xmlns:dgm="${DGM}" xmlns:r="${R}" r:dm="rId4" r:lo="rId5" r:qs="rId6" r:cs="rId7"/>` +
      `</a:graphicData></a:graphic></wp:inline></w:drawing>`
    const { block, ctx } = fixture(paragraph(`<w:r>${drawing}</w:r>`), parts,
      rel('rId4', 'diagramData', 'diagrams/data1.xml') + rel('rId5', 'diagramLayout', 'diagrams/layout1.xml') +
      rel('rId6', 'diagramQuickStyle', 'diagrams/quickStyle1.xml') + rel('rId7', 'diagramColors', 'diagrams/colors1.xml'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('diagram')
    expect(binding.relationshipIds).toEqual(['rId4', 'rId5', 'rId6', 'rId7'])
    expect((binding.parts as Array<{ partName: string }>).map(part => part.partName)).toEqual(parts.map(part => part.name))
    expect(model.content![0].attrs?.text).toBeNull()
    // No editable text: the model cannot claim SmartArt editing.
    const edited = structuredClone(model)
    edited.content![0].attrs!.text = 'forged'
    expect(() => compileObjectParagraph(ctx.parts[0].data.toString(), edited, model, block, ctx))
      .toThrow(/without editable text/)
  })

  it('captures embedded OLE payloads by hash without parsing them', () => {
    const payload = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0xff, 0x00])
    const parts = [{ name: 'word/embeddings/oleObject1.bin', data: payload }]
    const drawing = `<w:drawing><wp:inline><wp:docPr id="3" name="Object 1"/><a:graphic><a:graphicData uri="${O}">` +
      `<o:OLEObject Type="Embed" ProgID="Excel.Sheet.12" ShapeID="_x0000_i1025" r:id="rId8"/>` +
      `</a:graphicData></a:graphic></wp:inline></w:drawing>`
    const { block, ctx } = fixture(paragraph(`<w:r>${drawing}</w:r>`), parts, rel('rId8', 'oleObject', 'embeddings/oleObject1.bin'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('embedded')
    expect(binding.embedded).toMatchObject({ relationshipId: 'rId8', partName: 'word/embeddings/oleObject1.bin',
      byteLength: payload.length, progId: 'Excel.Sheet.12' })
    expect(model.content![0].attrs?.text).toBeNull()
  })

  it('captures a legacy w:object VML frame through its OLE relationship', () => {
    const parts = [{ name: 'word/embeddings/oleObject2.bin', data: Buffer.alloc(16, 3) }]
    const legacy = `<w:object><v:shape id="_x0000_i1026"><v:imagedata r:id="rId2" o:title="preview"/></v:shape>` +
      `<o:OLEObject Type="Embed" ProgID="Word.Document.8" r:id="rId10"/></w:object>`
    const { block, ctx } = fixture(paragraph(`<w:r>${legacy}</w:r>`), parts,
      rel('rId10', 'oleObject', 'embeddings/oleObject2.bin') + rel('rId2', 'image', 'media/image1.png'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('embedded')
    expect(binding.relationshipIds).toEqual(['rId10', 'rId2'])
    expect((binding.parts as Array<{ partName: string }>).map(part => part.partName)).toEqual(['word/embeddings/oleObject2.bin'])
  })

  it('refuses external and linked object targets instead of recording them', () => {
    const external = `<c:chart xmlns:c="${C}" xmlns:r="${R}" r:id="rId3"/>`
    const drawing = `<w:drawing><wp:inline><a:graphic><a:graphicData>${external}</a:graphicData></a:graphic></wp:inline></w:drawing>`
    const linked = fixture(paragraph(`<w:r>${drawing}</w:r>`), [], rel('rId3', 'chart', 'https://example.test/c.xml', ' TargetMode="External"'))
    expect(importObjectParagraph(linked.block, { sourceBlock: 0 }, linked.ctx, adapters)).toBeNull()
    const traversal = fixture(paragraph(`<w:r>${drawing}</w:r>`), [], rel('rId3', 'chart', '../secret/chart.xml'))
    expect(importObjectParagraph(traversal.block, { sourceBlock: 0 }, traversal.ctx, adapters)).toBeNull()
    const wrongType = fixture(paragraph(`<w:r>${drawing}</w:r>`),
      [{ name: 'word/charts/chart1.xml', data: chartPart() }], rel('rId3', 'image', 'charts/chart1.xml'))
    expect(importObjectParagraph(wrongType.block, { sourceBlock: 0 }, wrongType.ctx, adapters)).toBeNull()
  })

  it('refuses unmodeled payloads and unterminated field frames', () => {
    const cases = [
      // An unterminated complex field frame is never captured as a slot.
      paragraph(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r>${math('x')}</w:r>`),
      // An object nested inside a tracked change is not a direct payload.
      paragraph(`<w:ins w:id="1"><w:r>${math('x')}</w:r></w:ins>`),
      // Page and column breaks carry layout semantics.
      paragraph(`<w:r><w:br w:type="page"/></w:r><w:r>${math('x')}</w:r>`),
      paragraph(`<w:r><w:br w:type="column"/></w:r><w:r>${math('x')}</w:r>`),
      // Tabs and legacy VML pictures are outside the bounded subset.
      paragraph(`<w:r><w:tab/></w:r><w:r>${math('x')}</w:r>`),
      paragraph(`<w:r><w:pict><v:shape id="_x0000_i1027"/></w:pict></w:r><w:r>${math('x')}</w:r>`),
      // A run mixing an object with anything else refuses as a whole.
      paragraph(`<w:r><w:t>label</w:t>${math('x')}</w:r>`),
      // Unknown graphic frames stay preserved.
      paragraph(`<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="urn:shape"><a:prstGeom/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`)
    ]
    for (const body of cases) {
      const { block, ctx } = fixture(body)
      expect(importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)).toBeNull()
    }
  })

  it('keeps a chart whose part is oversized or unparseable opaque', () => {
    const oversized = fixture(paragraph(`<w:r>${chartDrawing}</w:r>`),
      [{ name: 'word/charts/chart1.xml', data: Buffer.alloc(2 * 1024 * 1024 + 1, 0x20) }],
      rel('rId3', 'chart', 'charts/chart1.xml'))
    expect(importObjectParagraph(oversized.block, { sourceBlock: 0 }, oversized.ctx, adapters)).toBeNull()
    const wrongRoot = fixture(paragraph(`<w:r>${chartDrawing}</w:r>`),
      [{ name: 'word/charts/chart1.xml', data: Buffer.from(`<x xmlns="${C}"/>`) }],
      rel('rId3', 'chart', 'charts/chart1.xml'))
    expect(importObjectParagraph(wrongRoot.block, { sourceBlock: 0 }, wrongRoot.ctx, adapters)).toBeNull()
  })
})

describe('inline source slots (read-only combinations)', () => {
  const slotKinds = (model: ModelNode): string[] => (model.content || []).map(node => node.type === 'wordObject'
    ? String((node.attrs?.wordObject as Record<string, unknown>).kind) : 'text')

  it('captures a complex field frame as a slot and keeps the cached text out of the pin', () => {
    const field = (cached: string) => paragraph(textRun('Total ') +
      `<w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r>` +
      `<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:r><w:t>${cached}</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` + textRun(' pages') + `<w:r>${math('x')}</w:r>`)
    const { xml, block, ctx } = fixture(field('87654'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    expect(plain(model)).toBe('Total  pages')
    expect(slotKinds(model)).toEqual(['text', 'field', 'text', 'equation'])
    const binding = objectNode(model, 1).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('field')
    expect(binding.field).toMatchObject({ form: 'complex', locked: true, version: 1 })
    expect(binding.parts).toEqual([])
    expect(binding.relationshipIds).toEqual([])
    expect(objectNode(model, 1).attrs?.text).toBeNull()
    // The instruction is never captured in the model; the cached result is
    // exposed as an inspection-only copy owned by the field catalog.
    expect(JSON.stringify(model)).not.toContain('PAGE')
    expect((binding.field as Record<string, unknown>).cachedText).toBe('87654')
    // The cached display text is owned by the field catalog: the structure pin
    // is identical for a different cached value.
    const other = fixture(field('3'))
    const otherModel = importObjectParagraph(other.block, { sourceBlock: 0 }, other.ctx, adapters)!
    const otherField = (objectNode(otherModel, 1).attrs?.wordObject as Record<string, unknown>)
      .field as Record<string, unknown>
    expect(otherField.shapeChecksum).toBe((binding.field as Record<string, unknown>).shapeChecksum)
    expect(otherField.cachedText).toBe('3')
    // No text value is accepted for a source slot, and the bytes are exact.
    const forged = structuredClone(model)
    objectNode(forged, 1).attrs!.text = '8'
    expect(() => compileObjectParagraph(xml, forged, model, block, ctx)).toThrow(/cannot carry a text value/)
    expect(compileObjectParagraph(xml, structuredClone(model), model, block, ctx))
      .toBe(xml.slice(block.startIndex!, block.endIndex! + 1))
  })

  it('captures a simple field and preserves it while surrounding text is edited', () => {
    const body = paragraph(textRun('Page ') +
      `<w:fldSimple w:instr=" PAGE " w:fldLock="true"><w:r><w:t>3</w:t></w:r></w:fldSimple>` + `<w:r>${math('x')}</w:r>`)
    const { xml, block, ctx } = fixture(body)
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    expect(slotKinds(model)).toEqual(['text', 'field', 'equation'])
    expect((objectNode(model, 1).attrs?.wordObject as Record<string, unknown>).field)
      .toMatchObject({ form: 'simple', locked: true })
    const edited = structuredClone(model)
    objectNode(edited, 0).text = 'Sheet '
    objectNode(edited, 2).attrs!.text = 'x+1'
    const output = compileObjectParagraph(xml, edited, model, block, ctx)
    expect(output).toContain('<w:t xml:space="preserve">Sheet </w:t>')
    expect(output).toContain('<w:fldSimple w:instr=" PAGE " w:fldLock="true"><w:r><w:t>3</w:t></w:r></w:fldSimple>')
    expect(output).toContain('<m:t>x+1</m:t>')
  })

  it('captures bookmarks, comment ranges and line breaks as pinned markers', () => {
    const body = paragraph(`<w:bookmarkStart w:id="0" w:name="mark"/>` + textRun('line') +
      `<w:r><w:br/></w:r>` + textRun('next') + `<w:commentRangeStart w:id="1"/>` +
      `<w:r>${math('x')}</w:r>` + `<w:commentRangeEnd w:id="1"/>` +
      `<w:r><w:commentReference w:id="1"/></w:r><w:bookmarkEnd w:id="0"/>`)
    const { xml, block, ctx } = fixture(body)
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const labels = (model.content || []).map(node => {
      if (node.type !== 'wordObject') return 'text'
      const object = node.attrs?.wordObject as Record<string, unknown>
      return object.marker ? String((object.marker as Record<string, unknown>).role) : String(object.kind)
    })
    expect(labels).toEqual(['bookmarkStart', 'text', 'lineBreak', 'text', 'commentRangeStart',
      'equation', 'commentRangeEnd', 'commentReference', 'bookmarkEnd'])
    const markers = (model.content || []).filter(node => node.type === 'wordObject' &&
      (node.attrs?.wordObject as Record<string, unknown>).kind === 'marker')
      .map(node => (node.attrs!.wordObject as Record<string, unknown>).marker as Record<string, unknown>)
    expect(markers).toHaveLength(6)
    for (const marker of markers) expect(marker.checksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    // Markers are byte-exact and survive a surrounding text edit.
    const edited = structuredClone(model)
    objectNode(edited, 1).text = 'LINE'
    objectNode(edited, 3).text = 'NEXT'
    const output = compileObjectParagraph(xml, edited, model, block, ctx)
    expect(output).toContain('<w:bookmarkStart w:id="0" w:name="mark"/>')
    expect(output).toContain('<w:bookmarkEnd w:id="0"/>')
    expect(output).toContain('<w:commentRangeStart w:id="1"/>')
    expect(output).toContain('<w:commentRangeEnd w:id="1"/>')
    expect(output).toContain('<w:commentReference w:id="1"/>')
    expect(output).toContain('<w:br/>')
    expect(output).toContain('<w:t xml:space="preserve">LINE</w:t>')
    // A forged marker checksum is not a valid baseline.
    const forged = structuredClone(model)
    const forgedBinding = objectNode(forged, 0).attrs!.wordObject as Record<string, unknown>
    forgedBinding.marker = { version: 1, role: 'bookmarkStart', checksum: 'sha256:' + '0'.repeat(64) }
    expect(() => compileObjectParagraph(xml, forged, model, block, ctx))
      .toThrow(/cannot add, remove or reorder/)
  })

  it('captures tracked changes as read-only slots and preserves them across an equation edit', () => {
    const body = paragraph(`<w:ins w:id="1" w:author="A">` + textRun('added') + `</w:ins>` +
      `<w:del w:id="2" w:author="A"><w:r><w:delText>gone</w:delText></w:r></w:del>` + `<w:r>${math('x')}</w:r>`)
    const { xml, block, ctx } = fixture(body)
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    expect(slotKinds(model)).toEqual(['revision', 'revision', 'equation'])
    expect((model.content || []).slice(0, 2).map(node =>
      ((node.attrs?.wordObject as Record<string, unknown>).revision as Record<string, unknown>).change))
      .toEqual(['insert', 'delete'])
    expect((objectNode(model, 2).attrs?.wordObject as Record<string, unknown>).revision).toBeUndefined()
    const edited = structuredClone(model)
    objectNode(edited, 2).attrs!.text = 'x+1'
    const output = compileObjectParagraph(xml, edited, model, block, ctx)
    expect(output).toContain('<w:ins w:id="1" w:author="A"><w:r><w:t xml:space="preserve">added</w:t></w:r></w:ins>')
    expect(output).toContain('<w:del w:id="2" w:author="A"><w:r><w:delText>gone</w:delText></w:r></w:del>')
    expect(output).toContain('<m:t>x+1</m:t>')
    // A revision is not an edit surface: it refuses a text value.
    const forged = structuredClone(model)
    objectNode(forged, 0).attrs!.text = 'rewritten'
    expect(() => compileObjectParagraph(xml, forged, model, block, ctx)).toThrow(/cannot carry a text value/)
  })

  it('captures a picture mixed with an object as read-only picture provenance', () => {
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    const parts = [{ name: 'word/media/image1.png', data: payload }]
    const picture = `<w:drawing><wp:inline><wp:extent cx="1" cy="1"/><wp:docPr id="4" name="Picture 1"/>` +
      `<a:graphic><a:graphicData uri="${PIC}"><pic:pic xmlns:pic="${PIC}">` +
      `<pic:nvPicPr><pic:cNvPr id="4" name="Picture 1"/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr/></pic:pic>` +
      `</a:graphicData></a:graphic></wp:inline></w:drawing>`
    const { xml, block, ctx } = fixture(paragraph(`<w:r>${picture}</w:r>` + `<w:r>${math('x')}</w:r>`), parts,
      rel('rId5', 'image', 'media/image1.png'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('drawing')
    expect(binding.childOrdinal).toBe(0)
    expect(binding.docPrId).toBe(4)
    expect(binding.docPrName).toBe('Picture 1')
    expect(binding.relationshipIds).toEqual(['rId5'])
    expect(binding.drawing).toMatchObject({ frame: 'inline', version: 1 })
    expect(binding.parts).toEqual([{ relationshipId: 'rId5', partName: 'word/media/image1.png',
      relationshipType: `${R}/image`, byteLength: payload.length,
      checksum: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }])
    expect(wordInlineObjectLabel(binding)).toBe('Picture')
    // Picture editing is owned by the image adapters: this slot is read-only.
    const forged = structuredClone(model)
    objectNode(forged, 0).attrs!.text = 'forged'
    expect(() => compileObjectParagraph(xml, forged, model, block, ctx)).toThrow(/without editable text/)
    const output = compileObjectParagraph(xml, structuredClone(model), model, block, ctx)
    expect(output).toBe(xml.slice(block.startIndex!, block.endIndex! + 1))
    expect(output).toContain('<pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill>')
    // A drawing whose image relationship cannot be resolved stays opaque.
    const unresolved = fixture(paragraph(`<w:r>${picture}</w:r>` + `<w:r>${math('x')}</w:r>`))
    expect(importObjectParagraph(unresolved.block, { sourceBlock: 0 }, unresolved.ctx, adapters)).toBeNull()
  })
})

describe('inline object compile', () => {
  const equationFixture = () => fixture(paragraph(textRun('Area ') + `<w:r>${math('x+1')}</w:r>` + textRun(' end')))

  it('refuses a captured text run split across an object instead of silently moving the text', () => {
    const { xml, block, ctx } = equationFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const edited = structuredClone(model)
    const repeated = structuredClone(edited.content![0])
    edited.content![0].text = 'Ar'
    repeated.text = 'ea '
    edited.content!.splice(2, 0, repeated)
    expect(() => compileObjectParagraph(xml, edited, model, block, ctx))
      .toThrow(/text runs cannot be reordered/)
  })

  it('applies a bounded equation text edit and preserves every other byte', () => {
    const { xml, block, ctx } = equationFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const edited = structuredClone(model)
    objectNode(edited, 1).attrs!.text = 'x+1 = 2'
    const output = compileObjectParagraph(xml, edited, model, block, ctx)
    expect(output).toContain('<m:t>x+1 = 2</m:t>')
    expect(output).toContain('<w:t xml:space="preserve">Area </w:t>')
    expect(output).toContain('<w:t xml:space="preserve"> end</w:t>')
    expect(output).toMatch(/^<w:p[\s>]/)
  })

  it('refuses a changed baseline, a reordered object and paragraph property edits', () => {
    const { xml, block, ctx } = equationFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    // A baseline whose modeled text disagrees with the captured bytes refuses.
    const forged = structuredClone(model)
    objectNode(forged, 0).text = 'Tampered '
    expect(() => compileObjectParagraph(xml, model, forged, block, ctx)).toThrow(/baseline does not match/)
    // A baseline whose object binding disagrees with the captured bytes refuses.
    const drifted = structuredClone(model)
    ;(objectNode(drifted, 1).attrs!.wordObject as Record<string, unknown>).equation =
      { version: 1, runCount: 2, shapeChecksum: 'sha256:' + '0'.repeat(64) }
    expect(() => compileObjectParagraph(xml, model, drifted, block, ctx))
      .toThrow(/cannot add, remove or reorder|baseline does not match/)
    const removed = structuredClone(model)
    removed.content!.splice(1, 1)
    expect(() => compileObjectParagraph(xml, removed, model, block, ctx)).toThrow(/cannot add, remove or reorder/)
    const propertyEdit = structuredClone(model)
    propertyEdit.attrs!.textAlign = 'center'
    expect(() => compileObjectParagraph(xml, propertyEdit, model, block, ctx)).toThrow(/cannot change paragraph properties/)
    const foreign = structuredClone(model)
    foreign.attrs!.wordImageRuns = { version: 1, sourceBlock: 0, sourceRunCount: 1, runs: [] }
    expect(() => compileObjectParagraph(xml, foreign, model, block, ctx)).toThrow(/Unsupported Word paragraph property/)
  })

  it('refuses read-only equations (no m:t) and structure changes', () => {
    const symbolic = `<m:oMath><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:sym m:char="222B"/></m:r></m:oMath>`
    const empty = fixture(paragraph(textRun('x') + `<w:r>${symbolic}</w:r>`))
    const model = importObjectParagraph(empty.block, { sourceBlock: 0 }, empty.ctx, adapters)!
    expect((objectNode(model, 1).attrs?.wordObject as Record<string, unknown>).equation)
      .toMatchObject({ runCount: 0, readOnly: true })
    expect(objectNode(model, 1).attrs?.text).toBe('')
    const edited = structuredClone(model)
    objectNode(edited, 1).attrs!.text = 'injected'
    expect(() => compileObjectParagraph(empty.xml, edited, model, empty.block, empty.ctx))
      .toThrow(/Read-only Word equations cannot be edited/)
    // Structure change: the captured run count is part of the binding.
    const twoRuns = fixture(paragraph(`<w:r>${math('a|b', 2)}</w:r>`))
    const twoModel = importObjectParagraph(twoRuns.block, { sourceBlock: 0 }, twoRuns.ctx, adapters)!
    const forgedBinding = structuredClone(twoModel)
    ;(objectNode(forgedBinding, 0).attrs!.wordObject as Record<string, unknown>).equation = { version: 1, runCount: 5,
      shapeChecksum: 'sha256:' + '0'.repeat(64) }
    expect(() => compileObjectParagraph(twoRuns.xml, forgedBinding, twoModel, twoRuns.block, twoRuns.ctx))
      .toThrow(/cannot add, remove or reorder|baseline does not match|Invalid Word inline object/)
    // Editing across incompatible sibling runs refuses (different m:rPr).
    const mixed = `<m:oMath><m:r><m:t>a</m:t></m:r><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>b</m:t></m:r></m:oMath>`
    const mixedFixture = fixture(paragraph(`<w:r>${mixed}</w:r>`))
    const mixedModel = importObjectParagraph(mixedFixture.block, { sourceBlock: 0 }, mixedFixture.ctx, adapters)!
    const mixedEdit = structuredClone(mixedModel)
    objectNode(mixedEdit, 0).attrs!.text = 'zz'
    expect(() => compileObjectParagraph(mixedFixture.xml, mixedEdit, mixedModel, mixedFixture.block, mixedFixture.ctx))
      .toThrow(/crosses incompatible math runs/)
  })

  it('supports bounded text edits and insertions around objects', () => {
    const { xml, block, ctx } = equationFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const edited = structuredClone(model)
    objectNode(edited, 0).text = 'Region '
    edited.content!.push({ type: 'text', text: ' appended', marks: [] })
    const output = compileObjectParagraph(xml, edited, model, block, ctx)
    expect(output).toContain('<w:t xml:space="preserve">Region </w:t>')
    expect(output).toContain('<w:t xml:space="preserve"> appended</w:t>')
    expect(output).toContain('<m:t>x+1</m:t>')
    // Deleting a whole run leaves it captured but empty, never dropped.
    const cleared = structuredClone(model)
    objectNode(cleared, 0).text = ''
    const clearedXml = compileObjectParagraph(xml, cleared, model, block, ctx)
    expect(clearedXml).toContain('<w:t xml:space="preserve"></w:t>')
  })

  it('is a byte-exact no-op for an unchanged object paragraph', () => {
    const { xml, block, ctx } = equationFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    expect(compileObjectParagraph(xml, model, structuredClone(model), block, ctx)).toBe(block.startIndex === null ? '' : xml.slice(block.startIndex, block.endIndex! + 1))
    expect(isObjectParagraphNode(model)).toBe(true)
    expect(comparableObjectParagraph(model)).toBe(comparableObjectParagraph(structuredClone(model)))
  })

  it('registers the wordObject node in the canonical schema without HTML source of truth', () => {
    const { block, ctx } = equationFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const doc = { type: 'doc', attrs: { sourceFormat: 'docx' }, content: [model] }
    const projected = canonicalModelJSON(doc as unknown as Record<string, unknown>)
    expect(JSON.stringify(projected)).toContain('"type":"wordObject"')
    expect(JSON.stringify(projected)).toContain('"kind":"equation"')
    // The model, not HTML, is authoritative: the projection never re-parses.
    const html = canonicalModelHTML(doc as unknown as Record<string, unknown>)
    expect(html).toContain('data-word-object="equation"')
    expect(html).not.toContain('kind')
  })
})

describe('structured equation capture and edits', () => {
  const fraction = '<m:oMath><m:f><m:num><m:r><m:t>a+1</m:t></m:r></m:num>' +
    '<m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath>'

  it('captures per-slot tokens, a rendering tree and a verified visual gate', () => {
    const { block, ctx } = fixture(paragraph(textRun('Ratio ') + `<w:r>${fraction}</w:r>`))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 1).attrs?.wordObject as Record<string, unknown>
    const equation = binding.equation as Record<string, unknown>
    expect(equation.tokens).toEqual([
      { index: 0, text: 'a+1', structure: 'fraction/numerator' },
      { index: 1, text: 'b', structure: 'fraction/denominator' }
    ])
    expect(JSON.stringify(equation.tree)).toContain('"type":"fraction"')
    expect(isWordInlineObject(binding)).toBe(true)
    expect(wordObjectEditKind(binding)).toBe('equationTokens')
    expect(wordObjectRendered(binding)).toBe(true)
    // The canonical HTML carries the verified-rendering marker and the
    // deterministic structure spans the layout gate keys on.
    const doc = { type: 'doc', attrs: { sourceFormat: 'docx' }, content: [model] }
    const html = canonicalModelHTML(doc as unknown as Record<string, unknown>)
    expect(html).toContain('data-word-object-rendered="true"')
    expect(html).toContain('word-eq-frac')
    // MathML mirrors the same structure for downstream consumers.
    const walk = (node: XmlNode | undefined): XmlNode | undefined =>
      !node ? undefined : name(node) === 'other:m:oMath' ? node : children(node).map(walk).find(Boolean)
    const mathElement = walk(block)
    expect(mathElement).toBeTruthy()
    expect(equationMathML(mathElement!)).toContain('<mfrac>')
  })

  it('applies a per-token structured edit to exactly one slot', () => {
    const { xml, block, ctx } = fixture(paragraph(`<w:r>${fraction}</w:r>`))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const edited = structuredClone(model)
    objectNode(edited, 0).attrs!.edit = { kind: 'equationTokens', tokens: ['x+y', 'b'] }
    const result = compileObjectParagraphParts(xml, edited, model, block, ctx)
    expect(result.xml).toContain('<m:num><m:r><m:t>x+y</m:t></m:r></m:num>')
    expect(result.xml).toContain('<m:den><m:r><m:t>b</m:t></m:r></m:den>')
    // Structure untouched: the shape pin is invariant and no re-pin is needed.
    expect(result.sideParts).toEqual([])
    expect(result.bindings).toEqual([])
    expect(compileObjectParagraph(xml, edited, model, block, ctx)).toBe(result.xml)
    // A token count that disagrees with the captured runs refuses.
    const forged = structuredClone(model)
    objectNode(forged, 0).attrs!.edit = { kind: 'equationTokens', tokens: ['only'] }
    expect(() => compileObjectParagraph(xml, forged, model, block, ctx)).toThrow()
  })

  it('gates every non-rendered kind out of the visual marker', () => {
    const { block, ctx } = fixture(paragraph(textRun('Total ') +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:r><w:t>9</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` + `<w:r>${math('x')}</w:r>`))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const field = objectNode(model, 1).attrs?.wordObject as Record<string, unknown>
    expect(field.kind).toBe('field')
    expect((field.field as Record<string, unknown>).cachedText).toBe('9')
    expect(wordObjectRendered(field)).toBe(false)
    expect(wordObjectEditKind(field)).toBeNull()
    // The field slot renders as a gated placeholder without the marker.
    const fieldModel = { type: 'doc', attrs: { sourceFormat: 'docx' }, content: [
      { type: 'paragraph', attrs: { blockId: 'f1' }, content: [
        { type: 'wordObject', attrs: { wordObject: field, text: null } }] }] }
    expect(canonicalModelHTML(fieldModel as unknown as Record<string, unknown>))
      .not.toContain('data-word-object-rendered="true"')
  })
})

describe('chart display capture and bounded side-part edits', () => {
  const titledChart = `<c:chartSpace xmlns:c="${C}" xmlns:r="${R}" xmlns:a="${A}"><c:chart>` +
    `<c:title><c:tx><c:rich><a:p><a:r><a:t>Revenue</a:t></a:r></a:p></c:rich></c:tx></c:title>` +
    `<c:plotArea><c:barChart><c:ser><c:idx val="0"/>` +
    `<c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>North</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
    `<c:val><c:numRef><c:numCache><c:ptCount val="2"/>` +
    `<c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numCache></c:numRef></c:val>` +
    `</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`
  const chartFixture = () => fixture(paragraph(`<w:r>${chartDrawing}</w:r>`),
    [{ name: 'word/charts/chart1.xml', data: Buffer.from(titledChart) }],
    rel('rId3', 'chart', 'charts/chart1.xml'))

  it('captures the title, series caches and a deterministic SVG preview', () => {
    const { block, ctx } = chartFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    const chart = binding.chart as Record<string, unknown>
    expect(chart.chartType).toBe('bar')
    expect(chart.title).toBe('Revenue')
    expect(chart.series).toEqual([{ name: 'North', categories: [], values: ['3', '5'] }])
    expect(chart.svg).toBe(renderChartSvg('bar', 'Revenue', [{ name: 'North', categories: [], values: ['3', '5'] }]))
    expect(wordObjectRendered(binding)).toBe(true)
    expect(wordObjectEditKind(binding)).toBe('chart')
  })

  it('compiles a title/series edit into a checksum-verified side-part update', () => {
    const { xml, block, ctx } = chartFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const edited = structuredClone(model)
    objectNode(edited, 0).attrs!.edit = { kind: 'chart', title: 'Costs',
      series: [{ name: 'South', values: ['4', '6'] }] }
    const result = compileObjectParagraphParts(xml, edited, model, block, ctx)
    // The drawing bytes in the paragraph stay byte-identical.
    expect(result.xml).toContain(chartDrawing)
    expect(result.sideParts).toHaveLength(1)
    const update = result.sideParts[0]
    expect(update.partName).toBe('word/charts/chart1.xml')
    expect(update.data.toString()).toContain('<a:t>Costs</a:t>')
    expect(update.data.toString()).toContain('<c:v>South</c:v>')
    expect(update.data.toString()).toContain('<c:v>4</c:v>')
    expect(update.data.toString()).toContain('<c:v>6</c:v>')
    expect(update.data.toString()).not.toContain('Revenue')
    expect(result.bindings).toHaveLength(1)
    const refreshed = result.bindings[0].binding
    expect(refreshed.chart?.title).toBe('Costs')
    expect(refreshed.chart?.byteLength).toBe(update.data.length)
    expect(refreshed.chart?.svg).toBe(renderChartSvg('bar', 'Costs', [{ name: 'South', categories: [], values: ['4', '6'] }]))
    // The paragraph-only entry point fails closed on side effects.
    expect(() => compileObjectParagraph(xml, edited, model, block, ctx)).toThrow(/side-part/)
    // Side parts apply checksum-verified; a drifted package refuses.
    applyObjectSidePartUpdates(ctx.parts, result.sideParts)
    expect(ctx.parts.find(part => part.name === 'word/charts/chart1.xml')!.data.toString()).toContain('Costs')
    expect(() => applyObjectSidePartUpdates(ctx.parts, result.sideParts)).toThrow(/drifted/)
    // The re-imported binding matches the refreshed one exactly.
    const reparsed = fixture(result.xml, [ctx.parts.find(part => part.name === 'word/charts/chart1.xml')!],
      rel('rId3', 'chart', 'charts/chart1.xml'))
    const reopened = importObjectParagraph(reparsed.block, { sourceBlock: 0 }, reparsed.ctx, adapters)!
    expect(objectNode(reopened, 0).attrs?.wordObject).toEqual(refreshed)
  })
})

describe('SmartArt node-text capture and bounded edits', () => {
  const diagramData = `<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}"><dgm:ptLst>` +
    `<dgm:pt modelId="1"><a:t>Alpha</a:t></dgm:pt><dgm:pt modelId="2"><a:t>Beta</a:t></dgm:pt>` +
    `</dgm:ptLst></dgm:dataModel>`
  const diagramRels = rel('rId4', 'diagramData', 'diagrams/data1.xml') +
    rel('rId5', 'diagramLayout', 'diagrams/layout1.xml') +
    rel('rId6', 'diagramQuickStyle', 'diagrams/quickStyle1.xml') +
    rel('rId7', 'diagramColors', 'diagrams/colors1.xml')
  const diagramDrawingXml = `<w:drawing><wp:inline><wp:docPr id="9" name="Diagram 1"/>` +
    `<a:graphic><a:graphicData uri="${DGM}">` +
    `<dgm:relIds xmlns:dgm="${DGM}" xmlns:r="${R}" r:dm="rId4" r:lo="rId5" r:qs="rId6" r:cs="rId7"/>` +
    `</a:graphicData></a:graphic></wp:inline></w:drawing>`
  const diagramFixture = (drawingTexts: string[] | null) => {
    const parts = [
      { name: 'word/diagrams/data1.xml', data: Buffer.from(diagramData) },
      { name: 'word/diagrams/layout1.xml', data: Buffer.from('<x/>') },
      { name: 'word/diagrams/quickStyle1.xml', data: Buffer.from('<x/>') },
      { name: 'word/diagrams/colors1.xml', data: Buffer.from('<x/>') },
      ...(drawingTexts ? [{ name: 'word/diagrams/drawing1.xml',
        data: Buffer.from(`<dsp:drawing xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="${A}">` +
          drawingTexts.map(value => `<a:t>${value}</a:t>`).join('') + '</dsp:drawing>') }] : [])
    ]
    return fixture(paragraph(`<w:r>${diagramDrawingXml}</w:r>`), parts, diagramRels)
  }

  it('captures node texts with a proven text-synced drawing part', () => {
    const { block, ctx } = diagramFixture(['Alpha', 'Beta'])
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('diagram')
    expect(binding.diagram).toMatchObject({ nodeTexts: ['Alpha', 'Beta'], drawingSynced: true })
    expect((binding.diagram as Record<string, unknown>).drawingParts)
      .toEqual([{ partName: 'word/diagrams/drawing1.xml', byteLength: expect.any(Number),
        checksum: expect.stringMatching(/^sha256:/) }])
    expect(isWordInlineObject(binding)).toBe(true)
    expect(wordObjectEditKind(binding)).toBe('diagram')
    // A drawing part that does not mirror the texts is pinned but flagged stale.
    const stale = diagramFixture(['Unrelated'])
    const staleBinding = objectNode(
      importObjectParagraph(stale.block, { sourceBlock: 0 }, stale.ctx, adapters)!, 0)
      .attrs?.wordObject as Record<string, unknown>
    expect((staleBinding.diagram as Record<string, unknown>).drawingSynced).toBe(false)
  })

  it('compiles node-text edits into the data part and a synced drawing part', () => {
    const { xml, block, ctx } = diagramFixture(['Alpha', 'Beta'])
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const edited = structuredClone(model)
    objectNode(edited, 0).attrs!.edit = { kind: 'diagram', nodeTexts: ['Gamma', 'Beta'] }
    const result = compileObjectParagraphParts(xml, edited, model, block, ctx)
    expect(result.sideParts.map(part => part.partName).sort())
      .toEqual(['word/diagrams/data1.xml', 'word/diagrams/drawing1.xml'])
    const data = result.sideParts.find(part => part.partName === 'word/diagrams/data1.xml')!.data.toString()
    expect(data).toContain('<a:t>Gamma</a:t>')
    expect(data).toContain('<a:t>Beta</a:t>')
    const drawing = result.sideParts.find(part => part.partName === 'word/diagrams/drawing1.xml')!.data.toString()
    expect(drawing).toContain('<a:t>Gamma</a:t>')
    expect(result.bindings[0].binding.diagram).toMatchObject({ nodeTexts: ['Gamma', 'Beta'], drawingSynced: true })
    // The stale drawing part is pinned but never rewritten.
    const stale = diagramFixture(['Unrelated'])
    const staleModel = importObjectParagraph(stale.block, { sourceBlock: 0 }, stale.ctx, adapters)!
    const staleEdited = structuredClone(staleModel)
    objectNode(staleEdited, 0).attrs!.edit = { kind: 'diagram', nodeTexts: ['Gamma', 'Beta'] }
    const staleResult = compileObjectParagraphParts(stale.ctx.parts[0].data.toString(), staleEdited, staleModel,
      stale.block, stale.ctx)
    expect(staleResult.sideParts.map(part => part.partName)).toEqual(['word/diagrams/data1.xml'])
    expect(staleResult.bindings[0].binding.diagram?.drawingSynced).toBe(false)
  })
})

describe('picture frame edits and verified previews', () => {
  const pixel = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const pictureDrawing = `<w:drawing><wp:inline><wp:extent cx="914400" cy="457200"/>` +
    `<wp:docPr id="4" name="Picture 1" descr="A dog" title="Dog"/>` +
    `<a:graphic><a:graphicData uri="${PIC}"><pic:pic xmlns:pic="${PIC}">` +
    `<pic:nvPicPr><pic:cNvPr id="4" name="Picture 1"/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="914400" cy="457200"/></a:xfrm></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`
  const pictureFixture = () => fixture(paragraph(`<w:r>${pictureDrawing}</w:r>`),
    [{ name: 'word/media/image1.png', data: pixel }], rel('rId5', 'image', 'media/image1.png'))

  it('captures alt text, extents and a checksummed preview binding', () => {
    const { block, ctx } = pictureFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('drawing')
    expect(binding.drawing).toMatchObject({ frame: 'inline', descr: 'A dog', title: 'Dog', cx: 914400, cy: 457200 })
    expect((binding.drawing as Record<string, unknown>).preview).toMatch(/^data:image\/png;base64,/)
    expect(isWordInlineObject(binding)).toBe(true)
    expect(wordObjectRendered(binding)).toBe(true)
    expect(wordObjectEditKind(binding)).toBe('drawing')
  })

  it('rewrites alt text and extents in place and re-pins the slot checksum', () => {
    const { xml, block, ctx } = pictureFixture()
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const before = (objectNode(model, 0).attrs?.wordObject as Record<string, unknown>).drawing as Record<string, unknown>
    const edited = structuredClone(model)
    objectNode(edited, 0).attrs!.edit = { kind: 'drawing', descr: 'A cat', cx: 1000, cy: 2000 }
    const result = compileObjectParagraphParts(xml, edited, model, block, ctx)
    expect(result.sideParts).toEqual([])
    expect(result.xml).toContain('descr="A cat"')
    expect(result.xml).toContain('<wp:extent cx="1000" cy="2000"/>')
    expect(result.xml).toContain('<a:ext cx="1000" cy="2000"/>')
    expect(result.xml).toContain('title="Dog"')
    expect(result.bindings).toHaveLength(1)
    const refreshed = result.bindings[0].binding.drawing!
    expect(refreshed.checksum).not.toBe(before.checksum)
    expect(refreshed).toMatchObject({ descr: 'A cat', cx: 1000, cy: 2000 })
    // The refreshed binding substitutes into the model and clears the request.
    const substituted = applyCompiledObjectBindings(structuredClone(edited), result.bindings)
    expect(objectNode(substituted, 0).attrs?.edit ?? null).toBeNull()
    expect(((objectNode(substituted, 0).attrs?.wordObject as Record<string, unknown>).drawing as Record<string, unknown>).checksum)
      .toBe(refreshed.checksum)
    // The re-imported binding matches the refreshed one.
    const reparsed = fixture(result.xml, [{ name: 'word/media/image1.png', data: pixel }],
      rel('rId5', 'image', 'media/image1.png'))
    const reopened = importObjectParagraph(reparsed.block, { sourceBlock: 0 }, reparsed.ctx, adapters)!
    expect(objectNode(reopened, 0).attrs?.wordObject).toEqual(result.bindings[0].binding)
  })

  it('captures embedded drawAspect metadata and a checksummed VML preview', () => {
    const payload = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    const parts = [{ name: 'word/embeddings/oleObject2.bin', data: payload },
      { name: 'word/media/image1.png', data: pixel }]
    const legacy = `<w:object><v:shape id="_x0000_i1026"><v:imagedata r:id="rId2" o:title="preview"/></v:shape>` +
      `<o:OLEObject Type="Embed" ProgID="Word.Document.8" DrawAspect="Icon" r:id="rId10"/></w:object>`
    const { block, ctx } = fixture(paragraph(`<w:r>${legacy}</w:r>`), parts,
      rel('rId10', 'oleObject', 'embeddings/oleObject2.bin') + rel('rId2', 'image', 'media/image1.png'))
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 0).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('embedded')
    expect(binding.embedded).toMatchObject({ progId: 'Word.Document.8', drawAspect: 'Icon' })
    expect((binding.embedded as Record<string, unknown>).preview).toMatch(/^data:image\/png;base64,/)
    // The preview image is pinned as a verified part of the binding.
    expect((binding.parts as Array<{ partName: string }>).map(part => part.partName).sort())
      .toEqual(['word/embeddings/oleObject2.bin', 'word/media/image1.png'])
    expect(wordObjectRendered(binding)).toBe(true)
    // Embedded payloads stay read-only: no edit surface, no text value.
    expect(wordObjectEditKind(binding)).toBeNull()
  })

  it('inspects tracked-change text without opening an edit surface', () => {
    const body = paragraph(textRun('A ') +
      `<w:ins w:id="1" w:author="Ann" w:date="2024-01-01T00:00:00Z"><w:r><w:t xml:space="preserve">new </w:t></w:r></w:ins>` +
      `<w:r>${math('x')}</w:r>`)
    const { block, ctx } = fixture(body)
    const model = importObjectParagraph(block, { sourceBlock: 0 }, ctx, adapters)!
    const binding = objectNode(model, 1).attrs?.wordObject as Record<string, unknown>
    expect(binding.kind).toBe('revision')
    expect(binding.revision).toMatchObject({ change: 'insert', text: 'new ' })
    expect(wordObjectEditKind(binding)).toBeNull()
    expect(wordObjectRendered(binding)).toBe(false)
  })
})
