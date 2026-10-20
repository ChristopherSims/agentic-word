import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { DocumentStore } from '../../src/main/document-store'
import { exportWordFidelity, importWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, readZipParts } from '../../src/main/ooxml-zip'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { createAuthoredWordObjectBinding, isWordInlineObject, type WordAuthoredObjectSpec } from '../../src/shared/ooxml-image'
import type { WordDerivedPublication } from '../../src/main/ooxml/derived-publication'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'

const chartPart = `<c:chartSpace xmlns:c="${C}" xmlns:r="${R}"><c:chart><c:plotArea><c:barChart><c:ser>` +
  `<c:idx val="0"/><c:val><c:numCache><c:ptCount val="3"/>` +
  `<c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt>` +
  `</c:numCache></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`
const chartDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="11" name="Chart 1"/>` +
  `<a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" xmlns:r="${R}" r:id="rId3"/>` +
  `</a:graphicData></a:graphic></wp:inline></w:drawing>`
const math = (text: string) => `<m:oMath><m:r><m:t>${text}</m:t></m:r></m:oMath>`
const chartParagraph = `<w:p><w:r><w:t xml:space="preserve">Sales </w:t></w:r><w:r>${chartDrawing}</w:r></w:p>`
const equationParagraph = `<w:p><w:r><w:t xml:space="preserve">Area </w:t></w:r>${math('A=pi*r^2')}</w:p>`
const noteEquation = 'E=mc^2'

const parts = () => [
  { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
  { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="${PKG}">` +
    `<Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${PKG}">` +
    `<Relationship Id="rId3" Type="${R}/chart" Target="charts/chart1.xml"/>` +
    `<Relationship Id="rId5" Type="${R}/footnotes" Target="footnotes.xml"/></Relationships>`) },
  { name: 'word/charts/chart1.xml', data: Buffer.from(chartPart) },
  { name: 'word/footnotes.xml', data: Buffer.from(`<w:footnotes xmlns:w="${W}" xmlns:m="${M}">` +
    `<w:footnote w:id="-1" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
    `<w:footnote w:id="1"><w:p><w:r><w:t xml:space="preserve">Mass </w:t></w:r>${math(noteEquation)}</w:p></w:footnote>` +
    `</w:footnotes>`) },
  { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:m="${M}" xmlns:r="${R}" xmlns:a="${A}" xmlns:c="${C}" xmlns:wp="${WP}"><w:body>` +
    `<w:p><w:r><w:t>Intro</w:t></w:r></w:p>` +
    equationParagraph +
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>` +
    chartParagraph + `</w:tc></w:tr></w:tbl>` +
    `<w:p><w:r><w:t>Note</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
    `<w:sectPr/></w:body></w:document>`) }
]
const fixture = () => writeZipParts(parts())
const documentXml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const footnotesXml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/footnotes.xml')!.data.toString()

type Model = { type: string; attrs?: Record<string, unknown>; content?: Model[]; text?: string; marks?: unknown[] }
const model = (value: Record<string, unknown>) => value as unknown as Model
const objectOf = (node: Model): Model | undefined => (node.content || []).find(child => child.type === 'wordObject')
const bindingOf = (node: Model) => objectOf(node)!.attrs!.wordObject as Record<string, unknown>
/** Renderer identities are re-minted per import; compare everything else. */
const stripIds = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, entry) => key === 'blockId' ? undefined : entry)
/** Note part checksums are derived publication bindings, not authored state. */
const stripDerived = (value: unknown): unknown => {
  const cloned = JSON.parse(JSON.stringify(value)) as { attrs?: { wordNotes?: Record<string, { checksum?: string }> } }
  for (const key of ['footnotes', 'endnotes']) {
    const story = cloned.attrs?.wordNotes?.[key]
    if (story) delete story.checksum
  }
  return stripIds(cloned)
}
/**
 * Capture views that follow an edit (equation tokens/tree, chart caches/svg,
 * diagram texts, drawing frame values) are re-derived from the published
 * bytes on re-import, so model-equality assertions compare the stable pins.
 */
const stripVolatile = (value: unknown): unknown => {
  const cloned = JSON.parse(JSON.stringify(value), (key, entry) =>
    key === 'edit' ? undefined : entry) as Record<string, unknown>
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return
    const record = node as Record<string, unknown>
    if (record.type === 'wordObject') {
      const binding = (record.attrs as Record<string, unknown> | undefined)?.wordObject as
        Record<string, unknown> | undefined
      const equation = binding?.equation as Record<string, unknown> | undefined
      if (equation) { delete equation.tokens; delete equation.tree }
      const chart = binding?.chart as Record<string, unknown> | undefined
      if (chart) { delete chart.title; delete chart.series; delete chart.svg }
      const diagram = binding?.diagram as Record<string, unknown> | undefined
      if (diagram) { delete diagram.nodeTexts; delete diagram.drawing }
      const drawing = binding?.drawing as Record<string, unknown> | undefined
      if (drawing) { delete drawing.name; delete drawing.description; delete drawing.extent }
    }
    for (const entry of Object.values(record)) {
      if (Array.isArray(entry)) entry.forEach(walk)
      else walk(entry)
    }
  }
  walk(cloned)
  return cloned
}
/** Note bodies are inline `footnoteContent` blocks or rich `wordNoteBody` blocks. */
const noteParagraph = (baseline: Model): Model => {
  const noteBody = baseline.content!.find(node => ['wordNoteBody', 'footnoteContent'].includes(node.type))!
  return noteBody.type === 'wordNoteBody' ? (noteBody.content || []).find(node => node.type === 'paragraph')! : noteBody
}

const authoredObject = (spec: WordAuthoredObjectSpec, ordinal = 100): Model => ({
  type: 'wordObject', attrs: { wordObject: createAuthoredWordObjectBinding(spec, ordinal),
    text: spec.kind === 'equation' ? spec.text : null }
})
const addObjects = (paragraph: Model): void => {
  paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
  paragraph.content = [...paragraph.content || [],
    authoredObject({ kind: 'equation', text: 'new=x+1' }, 100),
    authoredObject({ kind: 'chart', chartType: 'bar', title: 'New chart',
      series: [{ name: 'Sales', categories: ['A', 'B'], values: ['3', '7'] }] }, 101),
    authoredObject({ kind: 'diagram', nodeTexts: ['First', 'Second'] }, 102)]
}

describe('structural inline object publication', () => {
  it('does not shadow a captured note chart that resolves through document relationships', () => {
    const bytes = writeZipParts(parts().map(part => part.name === 'word/footnotes.xml' ? { ...part,
      data: Buffer.from(part.data.toString()
        .replace(`<w:footnotes xmlns:w="${W}"`, `<w:footnotes xmlns:a="${A}" xmlns:wp="${WP}" xmlns:w="${W}"`)
        .replace(math(noteEquation), `<w:r>${chartDrawing}</w:r>`)) } : part))
    const baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    const paragraph = noteParagraph(next)
    paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
    for (let index = 0; index < 3; index++) paragraph.content!.push(authoredObject({
      kind: 'chart', series: [{ name: 'New', categories: [], values: [String(index + 10)] }]
    }, 100 + index))
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const reopened = noteParagraph(model(importWordFidelity(output)))
    expect(objectOf(reopened)!.attrs!.wordObject).toMatchObject({ chart: { partName: 'word/charts/chart1.xml' } })
    expect(readZipParts(output).find(part => part.name === 'word/charts/chart1.xml')!.data.toString()).toBe(chartPart)
  })

  it('authors and republishes objects inside a rich note table without duplicating the reference mark', () => {
    const bytes = writeZipParts(parts().map(part => part.name === 'word/footnotes.xml' ? {
      ...part, data: Buffer.from(part.data.toString().replace(
        `<w:footnote w:id="1"><w:p><w:r><w:t xml:space="preserve">Mass </w:t></w:r>${math(noteEquation)}</w:p></w:footnote>`,
        `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>Rich note</w:t></w:r></w:p>` +
        `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr/>` +
        `<w:p>${math(noteEquation)}</w:p></w:tc></w:tr></w:tbl><w:p/></w:footnote>`))
    } : part))
    const baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    const note = next.content!.find(node => node.type === 'wordNoteBody')!
    const paragraph = note.content!.find(node => node.type === 'table')!.content![0].content![0].content![0]
    addObjects(paragraph)
    let derived: WordDerivedPublication | undefined
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { captureDerived: value => { derived = value } })
    expect(footnotesXml(output).match(/<w:footnoteRef\/>/g)).toHaveLength(1)
    expect(footnotesXml(output)).toContain('new=x+1')
    const repeated = exportWordFidelity(output, next as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { priorDerived: derived })
    expect(footnotesXml(repeated)).toBe(footnotesXml(output))
  })

  it('keeps residual body markers modeled without changing ordinary annotation-only paragraphs', () => {
    const bytes = writeZipParts(parts().map(part => part.name === 'word/document.xml'
      ? { ...part, data: Buffer.from(part.data.toString().replace(equationParagraph,
        `<w:p><w:bookmarkStart w:id="77" w:name="residual"/>${math('x')}<w:bookmarkEnd w:id="77"/></w:p>`)) } : part))
    const baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline), paragraph = next.content![1]
    paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
    paragraph.content = paragraph.content!.filter(child => (child.attrs?.wordObject as { kind?: string } | undefined)?.kind !== 'equation')
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const reopened = model(importWordFidelity(output))
    expect(reopened.content![1].type).toBe('paragraph')
    expect(reopened.content![1].content!.map(child => (child.attrs!.wordObject as { kind: string }).kind)).toEqual(['marker', 'marker'])
    expect(documentXml(output)).toContain('lxobj:slots="1"')
    expect(documentXml(output)).toContain('Ignorable="lxobj"')
  })

  it('inserts objects into a formerly plain table cell and plain note, then saves again', () => {
    const sourceParts = parts().map(part => ({ ...part, data: Buffer.from(part.data.toString()
      .replace(chartParagraph, '<w:p><w:r><w:t>Plain cell</w:t></w:r></w:p>')
      .replace(math(noteEquation), '')) }))
    const bytes = writeZipParts(sourceParts), baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    expect(next.content![2].attrs?.wordTableLayout).toBeNull()
    addObjects(cellParagraph(next))
    addObjects(noteParagraph(next))
    let derived: WordDerivedPublication | undefined
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { captureDerived: entry => { derived = entry } })
    const reopened = model(importWordFidelity(output))
    expect(objectOf(cellParagraph(reopened))).toBeDefined()
    expect(objectOf(noteParagraph(reopened))).toBeDefined()
    const repeated = exportWordFidelity(output, next as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { priorDerived: derived })
    expect(documentXml(repeated)).toBe(documentXml(output))
  })

  it('inserts equations, charts and SmartArt in ordinary body, table and note paragraphs', () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    addObjects(next.content![0])
    addObjects(cellParagraph(next))
    addObjects(noteParagraph(next))
    const original = structuredClone(next)
    let derived: WordDerivedPublication | undefined
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { captureDerived: entry => { derived = entry } })
    expect(next).toEqual(original)
    const reopened = model(importWordFidelity(output))
    for (const paragraph of [reopened.content![0], cellParagraph(reopened), noteParagraph(reopened)]) {
      const objects = paragraph.content!.filter(child => child.type === 'wordObject')
      expect(objects.slice(-3).map(child => (child.attrs!.wordObject as { kind: string }).kind))
        .toEqual(['equation', 'chart', 'diagram'])
      for (const object of objects) {
        expect(isWordInlineObject(object.attrs!.wordObject)).toBe(true)
        expect((object.attrs!.wordObject as { authored?: boolean }).authored).toBeUndefined()
      }
      expect((objects.at(-1)!.attrs!.wordObject as { diagram: { nodeTexts: string[] } }).diagram.nodeTexts)
        .toEqual(['First', 'Second'])
    }
    expect(Object.keys(derived!.objectParagraphs!)).toHaveLength(3)
    const names = readZipParts(output).map(part => part.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain('word/_rels/footnotes.xml.rels')
    expect(readZipParts(output).find(part => part.name === 'word/charts/chart1.xml')!.data.toString()).toBe(chartPart)
    // Repeat save without reopening: the authored placeholders are rebound,
    // never duplicated into a second set of side parts.
    const repeated = exportWordFidelity(output, next as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { priorDerived: derived })
    expect(documentXml(repeated)).toBe(documentXml(output))
    expect(footnotesXml(repeated)).toBe(footnotesXml(output))
  })

  it('removes the last object from body, cell and note paragraphs without losing text', () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    for (const paragraph of [next.content![1], cellParagraph(next), noteParagraph(next)]) {
      paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
      paragraph.content = paragraph.content!.filter(child => child.type !== 'wordObject')
    }
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const reopened = model(importWordFidelity(output))
    for (const paragraph of [reopened.content![1], cellParagraph(reopened), noteParagraph(reopened)]) {
      expect(objectOf(paragraph)).toBeUndefined()
      expect(paragraph.content!.some(child => child.type === 'text')).toBe(true)
    }
    expect(readZipParts(output).find(part => part.name === 'word/charts/chart1.xml')!.data.toString()).toBe(chartPart)
  })

  it('splits a plain source run at insertion and reorders captured objects after reopening', () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    const paragraph = next.content![0]
    paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
    paragraph.content = [{ ...paragraph.content![0], text: 'In' },
      authoredObject({ kind: 'equation', text: 'x' }, 100),
      { ...paragraph.content![0], text: 'tro' }, authoredObject({ kind: 'equation', text: 'y' }, 101)]
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const reopened = model(importWordFidelity(output)), reordered = structuredClone(reopened), target = reordered.content![0]
    target.attrs = { ...target.attrs, wordObjectStructural: true }
    const objects = target.content!.filter(child => child.type === 'wordObject')
    target.content = [objects[1], ...target.content!.filter(child => child.type === 'text'), objects[0]]
    objects[0].attrs!.text = 'edited'
    const result = exportWordFidelity(output, reopened as unknown as Record<string, unknown>, reordered as unknown as Record<string, unknown>)
    expect(model(importWordFidelity(result)).content![0].content!.filter(child => child.type === 'wordObject')
      .map(child => child.attrs!.text)).toEqual(['y', 'edited'])
    expect(documentXml(result)).toContain('<w:t xml:space="preserve">In</w:t>')
    expect(documentXml(result)).toContain('<w:t xml:space="preserve">tro</w:t>')
  })

  it('retains source run properties through a live split, save, last-object removal and later text edit', () => {
    const bytes = writeZipParts(parts().map(part => part.name === 'word/document.xml' ? {
      ...part, data: Buffer.from(part.data.toString().replace('<w:r><w:t>Intro</w:t></w:r>',
        '<w:r><w:rPr><w:noProof/></w:rPr><w:t>Intro</w:t></w:r>'))
    } : part))
    const baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline), paragraph = next.content![0]
    paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
    paragraph.content = [{ ...paragraph.content![0], text: 'In' }, authoredObject({ kind: 'equation', text: 'split' }),
      { ...paragraph.content![0], text: 'tro' }]
    let derived: WordDerivedPublication | undefined
    let output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { captureDerived: value => { derived = value } })
    const removed = structuredClone(next)
    removed.content![0].content = removed.content![0].content!.filter(child => child.type === 'text')
    output = exportWordFidelity(output, next as unknown as Record<string, unknown>, removed as unknown as Record<string, unknown>,
      { priorDerived: derived, captureDerived: value => { derived = value } })
    const typed = structuredClone(removed)
    typed.content![0].content![0].text = 'Changed '
    output = exportWordFidelity(output, removed as unknown as Record<string, unknown>, typed as unknown as Record<string, unknown>,
      { priorDerived: derived, captureDerived: value => { derived = value } })
    const repeated = exportWordFidelity(output, typed as unknown as Record<string, unknown>, typed as unknown as Record<string, unknown>,
      { priorDerived: derived })
    expect(documentXml(repeated)).toBe(documentXml(output))
    expect(documentXml(output)).toContain('<w:noProof/>')
    expect(model(importWordFidelity(output)).content![0].content!.map(child => child.text).join('')).toBe('Changed tro')
  })

  it('saves, restarts, edits, reorders and removes authored objects without reopening the editor model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-structural-objects-'))
    const source = join(root, 'source.docx'), target = join(root, 'saved.docx'), bindingDirectory = join(root, 'bindings')
    const original = fixture()
    await writeFile(source, original)
    const store = new DocumentStore({ bindingDirectory }), opened = await store.openFile(source)
    const edited = structuredClone(opened.model!) as unknown as Model
    for (const paragraph of [edited.content![0], cellParagraph(edited), noteParagraph(edited)]) addObjects(paragraph)
    const snapshot = (value: Model, path: string) => ({ documentId: 'structural-objects', sourceFilePath: path,
      model: value as unknown as Record<string, unknown> })
    await store.saveFile(target, '', snapshot(edited, source))
    // Same live authored snapshot (placeholders and original run ordinals).
    const again = structuredClone(edited)
    for (const paragraph of [again.content![0], cellParagraph(again), noteParagraph(again)]) {
      const objects = paragraph.content!.filter(child => child.type === 'wordObject')
      objects.at(-3)!.attrs!.text = 'second=2'
      objects.at(-2)!.attrs!.edit = { kind: 'chart', series: [{ values: ['8', '9'] }] }
      objects.at(-1)!.attrs!.edit = { kind: 'diagram', nodeTexts: ['Changed', 'Again'] }
      paragraph.content = [...paragraph.content!.filter(child => child.type === 'text'), ...objects.reverse()]
    }
    const restarted = new DocumentStore({ bindingDirectory })
    await restarted.saveFile(target, '', snapshot(again, target))
    const reopened = model((await restarted.openFile(target)).model!)
    const published = model(importWordFidelity(await readFile(target)))
    for (const paragraph of [published.content![0], cellParagraph(published), noteParagraph(published)]) {
      const objects = paragraph.content!.filter(child => child.type === 'wordObject')
      expect(objects[0].attrs!.wordObject).toMatchObject({ kind: 'diagram', diagram: { nodeTexts: ['Changed', 'Again'] } })
      expect(objects[1].attrs!.wordObject).toMatchObject({ kind: 'chart', chart: { series: [{ values: ['8', '9'] }] } })
    }
    const removed = structuredClone(reopened)
    for (const paragraph of [removed.content![0], cellParagraph(removed), noteParagraph(removed)]) {
      paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
      paragraph.content = []
    }
    await restarted.saveFile(target, '', snapshot(removed, target))
    await restarted.saveFile(target, '', snapshot(removed, target))
    const insertedAgain = structuredClone(removed)
    for (const paragraph of [insertedAgain.content![0], cellParagraph(insertedAgain), noteParagraph(insertedAgain)]) {
      paragraph.content = [authoredObject({ kind: 'equation', text: 'after=empty' }, 200)]
    }
    await restarted.saveFile(target, '', snapshot(insertedAgain, target))
    const emptyRestored = structuredClone(insertedAgain)
    for (const paragraph of [emptyRestored.content![0], cellParagraph(emptyRestored), noteParagraph(emptyRestored)]) paragraph.content = []
    await restarted.saveFile(target, '', snapshot(emptyRestored, target))
    const final = model((await new DocumentStore({ bindingDirectory }).openFile(target)).model!)
    expect(objectOf(final.content![0])).toBeUndefined()
    expect(objectOf(cellParagraph(final))).toBeUndefined()
    expect(objectOf(noteParagraph(final))).toBeUndefined()
    expect(await readFile(source)).toEqual(original)
  })
})

describe('mixed object integration', () => {
  it('imports body, table-cell and note-body objects with exact provenance', () => {
    const baseline = model(importWordFidelity(fixture()))
    const equation = baseline.content![1]
    expect(equation.type).toBe('paragraph')
    expect(equation.content!.map(child => child.type)).toEqual(['text', 'wordObject'])
    expect(equation.content![0].text).toBe('Area ')
    expect(bindingOf(equation)).toMatchObject({ kind: 'equation', childOrdinal: 1, relationshipIds: [], parts: [] })
    expect(objectOf(equation)!.attrs!.text).toBe('A=pi*r^2')
    const table = baseline.content![2]
    expect(table.type).toBe('table')
    const cell = table.content![0].content![0]
    expect(cell.type).toBe('tableCell')
    const cellParagraph = cell.content![0]
    expect(cellParagraph.content!.map(child => child.type)).toEqual(['text', 'wordObject'])
    expect(bindingOf(cellParagraph)).toMatchObject({ kind: 'chart', childOrdinal: 1, docPrId: 11, docPrName: 'Chart 1',
      relationshipIds: ['rId3'], chart: { partName: 'word/charts/chart1.xml', seriesCount: 1, pointCount: 3, externalData: false } })
    expect(objectOf(cellParagraph)!.attrs!.text).toBeNull()
    const noteParagraphBlock = noteParagraph(baseline)
    const noteObject = objectOf(noteParagraphBlock)!
    expect(bindingOf(noteParagraphBlock)).toMatchObject({ kind: 'equation' })
    expect(noteObject.attrs!.text).toBe(noteEquation)
    expect(isWordInlineObject(bindingOf(noteParagraphBlock))).toBe(true)
  })

  it('publishes an unchanged object document byte-identically and reopens to the same model', () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes))
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, baseline as unknown as Record<string, unknown>)
    expect(documentXml(output)).toBe(documentXml(bytes))
    expect(footnotesXml(output)).toBe(footnotesXml(bytes))
    expect(readZipParts(output).find(part => part.name === 'word/charts/chart1.xml')!.data.toString()).toBe(chartPart)
    expect(stripIds(model(importWordFidelity(output)))).toEqual(stripIds(baseline))
  })

  it('applies bounded equation text edits in the body, a table cell and a note body', () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes))
    const next = structuredClone(baseline)
    // Body equation: text and surrounding run text.
    objectOf(next.content![1])!.attrs!.text = 'A=pi*r^2 (area)'
    next.content![1].content![0].text = 'Region '
    // Table-cell chart: surrounding text only (charts are read-only).
    const cellParagraph = next.content![2].content![0].content![0].content![0]
    cellParagraph.content![0].text = 'Revenue '
    // Note-body equation.
    objectOf(noteParagraph(next))!.attrs!.text = 'E=m*c^2'
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const xml = documentXml(output)
    expect(xml).toContain('<m:t>A=pi*r^2 (area)</m:t>')
    expect(xml).toContain('<w:t xml:space="preserve">Region </w:t>')
    expect(xml).toContain('<w:t xml:space="preserve">Revenue </w:t>')
    expect(xml).toContain('<wp:docPr id="11" name="Chart 1"/>')
    expect(footnotesXml(output)).toContain('<m:t>E=m*c^2</m:t>')
    // Every unedited object byte (structure, relationships, chart part) survives.
    expect(footnotesXml(output)).toContain('<w:t xml:space="preserve">Mass </w:t>')
    expect(readZipParts(output).find(part => part.name === 'word/charts/chart1.xml')!.data.toString()).toBe(chartPart)
    expect(stripVolatile(stripDerived(model(importWordFidelity(output))))).toEqual(stripVolatile(stripDerived(next)))
    // The re-imported binding reflects the edited bytes.
    expect(bindingOf(model(importWordFidelity(output)).content![1]).equation)
      .toMatchObject({ tokens: [{ index: 0, text: 'A=pi*r^2 (area)', structure: 'run' }] })
  })

  it('publishes chart series cache side-part edits and structured equation token edits end-to-end', () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes))
    const next = structuredClone(baseline)
    objectOf(next.content![1])!.attrs!.edit = { kind: 'equationTokens', tokens: ['A=2*pi*r'] }
    objectOf(next.content![1])!.attrs!.text = 'A=2*pi*r'
    const cellParagraph = next.content![2].content![0].content![0].content![0]
    objectOf(cellParagraph)!.attrs!.edit = { kind: 'chart', series: [{ values: ['10', '20', '30'] }] }
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    expect(documentXml(output)).toContain('<m:t>A=2*pi*r</m:t>')
    const updatedChartXml = readZipParts(output).find(part => part.name === 'word/charts/chart1.xml')!.data.toString()
    expect(updatedChartXml).toContain('<c:v>10</c:v>')
    expect(updatedChartXml).toContain('<c:v>20</c:v>')
    expect(updatedChartXml).toContain('<c:v>30</c:v>')
    const reopened = model(importWordFidelity(output))
    const reopenedChart = bindingOf(reopened.content![2].content![0].content![0].content![0]).chart as Record<string, unknown>
    expect(reopenedChart.series).toEqual([{ name: null, categories: [], values: ['10', '20', '30'] }])
  })

  it('round-trips object edits through the document store across restarts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-objects-')), source = join(root, 'source.docx'),
      target = join(root, 'saved.docx'), bindingDirectory = join(root, 'bindings')
    const original = fixture()
    await writeFile(source, original)
    const store = new DocumentStore({ bindingDirectory })
    const opened = await store.openFile(source), edited = structuredClone(opened.model!) as unknown as Model
    objectOf(edited.content![1])!.attrs!.text = 'A=r^2*pi'
    await store.saveFile(target, '', { documentId: 'objects-doc', sourceFilePath: source, model: edited as unknown as Record<string, unknown> })
    expect(stripVolatile((await store.openFile(target)).model)).toEqual(stripVolatile(edited))
    const restarted = new DocumentStore({ bindingDirectory })
    const reopened = await restarted.openFile(target), again = structuredClone(reopened.model!) as unknown as Model
    objectOf(again.content![1])!.attrs!.text = 'A=pi*r*r'
    await restarted.saveFile(target, '', { documentId: 'objects-doc', sourceFilePath: target, model: again as unknown as Record<string, unknown> })
    expect(stripVolatile((await restarted.openFile(target)).model)).toEqual(stripVolatile(again))
    expect(documentXml(await readFile(target))).toContain('<m:t>A=pi*r*r</m:t>')
    expect(await readFile(source)).toEqual(original)
  })

  it('refuses authored, removed, reordered and read-only object edits', async () => {
    const bytes = fixture(), baseline = model(importWordFidelity(bytes))
    const authored = structuredClone(baseline)
    const forged = structuredClone(authored.content![1])
    forged.attrs = { blockId: 'forged' }
    ;(authored.content as Model[]).push(forged)
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, authored as unknown as Record<string, unknown>))
      .toThrow(/require their captured source block/)
    const removed = structuredClone(baseline)
    removed.content![1].content!.splice(1, 1)
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, removed as unknown as Record<string, unknown>))
      .toThrow(/cannot add, remove or reorder|object paragraphs cannot be replaced/)
    const duplicated = structuredClone(baseline)
    duplicated.content![1].content!.push(structuredClone(objectOf(duplicated.content![1])!))
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, duplicated as unknown as Record<string, unknown>))
      .toThrow(/cannot add, remove or reorder/)
    const readOnlyText = structuredClone(baseline)
    objectOf(readOnlyText.content![2].content![0].content![0].content![0])!.attrs!.text = 'not editable'
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, readOnlyText as unknown as Record<string, unknown>))
      .toThrow(/without editable text/)
    // A captured object model can never be authored into a NEW document.
    await expect(exportCanonicalDocx({ type: 'doc', content: [baseline.content![1]] as unknown[] }))
      .rejects.toThrow(/requires its original package|require their original package/)
    // Nor into a new table cell (the explicit inline-object refusal).
    const newObject = structuredClone(objectOf(baseline.content![2].content![0].content![0].content![0])!)
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'table', attrs: { blockId: 'new-table' }, content: [
      { type: 'tableRow', attrs: { blockId: 'new-row' }, content: [
        { type: 'tableCell', attrs: { blockId: 'new-cell', colspan: 1, rowspan: 1 }, content: [
          { type: 'paragraph', attrs: { blockId: 'new-cell-paragraph' },
            content: [{ type: 'text', text: 'Sales ' }, newObject] }] }] }] }] }))
      .rejects.toThrow(/require their original package/)
  })

  it('keeps object paragraphs preserved when the payload is outside the bounded subset', () => {
    const unsupported = parts().map(part => part.name === 'word/document.xml'
      ? { name: part.name, data: Buffer.from(part.data.toString().replace(
        `<w:r><w:t xml:space="preserve">Sales </w:t></w:r><w:r>${chartDrawing}</w:r>`,
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t xml:space="preserve">Sales </w:t></w:r><w:r>${chartDrawing}</w:r>`)) }
      : part)
    const bytes = writeZipParts(unsupported), baseline = model(importWordFidelity(bytes))
    const table = baseline.content![2]
    // The table itself refuses the adapter and stays an opaque preserved block.
    expect(table.type).toBe('wordPreservedBlock')
    expect(String(table.attrs?.checksum)).toMatch(/^sha256:[a-f0-9]{64}$/)
    // It still round-trips byte-identically (never silently flattened).
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, baseline as unknown as Record<string, unknown>)
    expect(documentXml(output)).toBe(documentXml(bytes))
  })
})

/** Complex field frame with a cached result and a lock. */
const fieldFrame = (cached: string) =>
  `<w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> REF target \\h </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>${cached}</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
const CELL_EQUATION = 'S=1'
const NOTE_EQUATION = 'E=mc^2'
const CELL_CACHED = '87654'
/** Captured table-cell and note-body paragraphs mixing objects with source slots. */
const combinationParts = () => parts().map(part => {
  if (part.name === 'word/document.xml') return { name: part.name, data: Buffer.from(part.data.toString()
    .replace(chartParagraph, `<w:p><w:bookmarkStart w:id="0" w:name="cell"/>` +
      `<w:r><w:t xml:space="preserve">Total </w:t></w:r>${math(CELL_EQUATION)}` + fieldFrame(CELL_CACHED) +
      `<w:r><w:t xml:space="preserve"> pages</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>`)) }
  if (part.name === 'word/footnotes.xml') return { name: part.name, data: Buffer.from(part.data.toString()
    .replace(`<w:r><w:t xml:space="preserve">Mass </w:t></w:r>${math(noteEquation)}`,
      `<w:r><w:t xml:space="preserve">Mass </w:t></w:r>` +
      `<w:ins w:id="1" w:author="A"><w:r><w:t xml:space="preserve">revised </w:t></w:r></w:ins>` +
      `${math(NOTE_EQUATION)}`)) }
  return part
})
const combinationFixture = () => writeZipParts(combinationParts())
/** `wordObject` kinds in model order; text nodes report as `text`. */
const slotKinds = (node: Model): string[] => (node.content || []).map(child => child.type === 'wordObject'
  ? String((child.attrs!.wordObject as Record<string, unknown>).kind) : 'text')
const cellParagraph = (baseline: Model): Model => baseline.content!.find(node => node.type === 'table')!
  .content![0].content![0].content![0]
const slotOf = (node: Model, kind: string): Model => (node.content || [])
  .find(child => child.type === 'wordObject' && (child.attrs!.wordObject as Record<string, unknown>).kind === kind)!

describe('object/source-slot combinations in captured tables and notes', () => {
  it('removes all movable objects while retaining field/revision/marker slots and their surrounding text', () => {
    const bytes = combinationFixture(), baseline = model(importWordFidelity(bytes)), next = structuredClone(baseline)
    for (const paragraph of [cellParagraph(next), noteParagraph(next)]) {
      paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
      paragraph.content = paragraph.content!.filter(child => child.type !== 'wordObject' ||
        !['equation', 'chart', 'diagram'].includes(String((child.attrs!.wordObject as Record<string, unknown>).kind)))
    }
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const reopened = model(importWordFidelity(output))
    expect(slotKinds(cellParagraph(reopened))).toEqual(['marker', 'text', 'field', 'text', 'marker'])
    expect(slotKinds(noteParagraph(reopened))).toEqual(['text', 'revision'])
    expect(documentXml(output)).toContain(fieldFrame(CELL_CACHED))
  })

  it('fails closed on protected-slot deletion, reorder, forged bindings and stale derived publications', () => {
    const bytes = combinationFixture(), baseline = model(importWordFidelity(bytes))
    for (const kind of ['field', 'marker', 'revision']) {
      for (const operation of ['delete', 'reorder', 'forge']) {
        const next = structuredClone(baseline), paragraph = kind === 'revision' ? noteParagraph(next) : cellParagraph(next)
        paragraph.attrs = { ...paragraph.attrs, wordObjectStructural: true }
        const slot = slotOf(paragraph, kind), index = paragraph.content!.indexOf(slot)
        if (operation === 'delete') paragraph.content!.splice(index, 1)
        if (operation === 'reorder') {
          paragraph.content!.splice(index, 1)
          if (kind === 'revision') paragraph.content!.unshift(slot)
          else paragraph.content!.push(slot)
        }
        if (operation === 'forge') (slot.attrs!.wordObject as Record<string, unknown>).childOrdinal = 999
        expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>))
          .toThrow(/source slots|cannot add, remove or reorder/)
      }
    }
    const next = structuredClone(baseline)
    addObjects(next.content![0])
    let derived: WordDerivedPublication | undefined
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { captureDerived: value => { derived = value } })
    const invalid = structuredClone(derived!)
    Object.values(invalid.objectParagraphs!)[0].checksum = 'sha256:' + '0'.repeat(64)
    expect(() => exportWordFidelity(output, next as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>,
      { priorDerived: invalid })).toThrow(/source checksum changed/)
    const duplicate = structuredClone(next)
    duplicate.content![0].content!.push(structuredClone(objectOf(duplicate.content![0])!))
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, duplicate as unknown as Record<string, unknown>))
      .toThrow(/unique paragraph identities/)
  })

  it('imports table-cell and note-body combinations with exact slot provenance', () => {
    const baseline = model(importWordFidelity(combinationFixture()))
    const cell = cellParagraph(baseline)
    expect(slotKinds(cell)).toEqual(['marker', 'text', 'equation', 'field', 'text', 'marker'])
    expect(slotOf(cell, 'equation').attrs!.text).toBe(CELL_EQUATION)
    expect(slotOf(cell, 'field').attrs!.wordObject)
      .toMatchObject({ kind: 'field', field: { form: 'complex', locked: true }, parts: [], relationshipIds: [] })
    expect(slotOf(cell, 'field').attrs!.text).toBeNull()
    const markers = (cell.content || []).filter(child => child.type === 'wordObject' &&
      (child.attrs!.wordObject as Record<string, unknown>).kind === 'marker')
    expect(markers).toHaveLength(2)
    for (const marker of markers) {
      expect(((marker.attrs!.wordObject as Record<string, unknown>).marker as Record<string, unknown>).checksum)
        .toMatch(/^sha256:[a-f0-9]{64}$/)
    }
    // The slot binding never captures the instruction; the cached result is
    // exposed as an inspection-only copy and never feeds the structure pin.
    const fieldSlotJson = JSON.stringify(slotOf(cell, 'field').attrs!.wordObject)
    expect(fieldSlotJson).not.toContain('REF target')
    expect((slotOf(cell, 'field').attrs!.wordObject as Record<string, unknown>).field)
      .toMatchObject({ cachedText: CELL_CACHED })
    const note = noteParagraph(baseline)
    expect(slotKinds(note)).toEqual(['text', 'revision', 'equation'])
    expect(slotOf(note, 'equation').attrs!.text).toBe(NOTE_EQUATION)
    expect(((slotOf(note, 'revision').attrs!.wordObject as Record<string, unknown>).revision as Record<string, unknown>).change)
      .toBe('insert')
  })

  it('applies equation edits in a captured cell and note while every slot stays byte-exact', () => {
    const bytes = combinationFixture(), baseline = model(importWordFidelity(bytes))
    const next = structuredClone(baseline)
    slotOf(cellParagraph(next), 'equation').attrs!.text = 'S=2'
    slotOf(noteParagraph(next), 'equation').attrs!.text = 'E=m*c^2'
    const output = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)
    const xml = documentXml(output), notes = footnotesXml(output)
    expect(xml).toContain('<m:t>S=2</m:t>')
    expect(xml).toContain('<w:bookmarkStart w:id="0" w:name="cell"/>')
    expect(xml).toContain('<w:bookmarkEnd w:id="0"/>')
    expect(xml).toContain('<w:fldChar w:fldCharType="begin" w:fldLock="1"/>')
    expect(xml).toContain('<w:instrText xml:space="preserve"> REF target \\h </w:instrText>')
    expect(xml).toContain(`<w:t>${CELL_CACHED}</w:t>`)
    expect(xml).toContain('<w:t xml:space="preserve">Total </w:t>')
    expect(notes).toContain('<m:t>E=m*c^2</m:t>')
    expect(notes).toContain('<w:ins w:id="1" w:author="A"><w:r><w:t xml:space="preserve">revised </w:t></w:r></w:ins>')
    expect(stripVolatile(stripDerived(model(importWordFidelity(output))))).toEqual(stripVolatile(stripDerived(next)))
  })

  it('is a byte-exact no-op for unchanged slot paragraphs and refuses slot edits', async () => {
    const bytes = combinationFixture(), baseline = model(importWordFidelity(bytes))
    const unchanged = exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, structuredClone(baseline) as unknown as Record<string, unknown>)
    expect(documentXml(unchanged)).toBe(documentXml(bytes))
    expect(footnotesXml(unchanged)).toBe(footnotesXml(bytes))
    // A slot never carries an editable text value.
    const textOnField = structuredClone(baseline)
    slotOf(cellParagraph(textOnField), 'field').attrs!.text = '8'
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, textOnField as unknown as Record<string, unknown>))
      .toThrow(/cannot carry a text value/)
    // Slots cannot be added, removed or reordered.
    const removed = structuredClone(baseline)
    const cell = cellParagraph(removed)
    cell.content!.splice(cell.content!.indexOf(slotOf(cell, 'field')), 1)
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, removed as unknown as Record<string, unknown>))
      .toThrow(/cannot add, remove or reorder/)
    // A slot binding cannot be forged: checksums are re-derived from the bytes.
    const forged = structuredClone(baseline)
    const forgedBinding = slotOf(cellParagraph(forged), 'marker').attrs!.wordObject as Record<string, unknown>
    forgedBinding.marker = { version: 1, role: 'bookmarkStart', checksum: 'sha256:' + '0'.repeat(64) }
    expect(() => exportWordFidelity(bytes, baseline as unknown as Record<string, unknown>, forged as unknown as Record<string, unknown>))
      .toThrow(/cannot add, remove or reorder|baseline does not match/)
    // Slot content can never be authored into a NEW document.
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'new-slot-paragraph' },
      content: [structuredClone(slotOf(cellParagraph(baseline), 'field'))] }] as unknown[] }))
      .rejects.toThrow(/require their original package/)
  })
})
