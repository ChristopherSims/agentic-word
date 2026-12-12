import { describe, expect, it } from 'vitest'
import {
  authorPageNumberField, classifyFieldInstruction, fieldCacheRegion, fieldInstructionHead,
  importWordFields, isAuthorableFieldInstruction, updateFieldCache
} from '../../src/main/ooxml/fields'
import {
  authorCitationField, citationDisplayRecords, citationFieldReferences,
  citationInstructionSourceKey
} from '../../src/main/ooxml/citations'
import { emptyWordFields, isWordFields } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const WS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const documentXml = (inner: string, strict = false, prefix = 'w') =>
  `<${prefix}:document xmlns:${prefix}="${strict ? WS : W}"><${prefix}:body>${inner}</${prefix}:body></${prefix}:document>`
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)

describe('Word field classification', () => {
  it('classifies the supported instruction heads without executing anything', () => {
    expect(classifyFieldInstruction(' PAGE ')).toBe('page')
    expect(classifyFieldInstruction('NUMPAGES')).toBe('numPages')
    expect(classifyFieldInstruction(' REF bookmark \\h ')).toBe('ref')
    expect(classifyFieldInstruction(' NOTEREF note \\f ')).toBe('ref')
    expect(classifyFieldInstruction(' TOC \\o "1-3" \\h \\z \\u ')).toBe('toc')
    expect(classifyFieldInstruction(' CITATION Doe2024 \\l 1033 ')).toBe('citation')
    expect(classifyFieldInstruction(' BIBLIOGRAPHY \\l 1033 ')).toBe('citation')
    expect(classifyFieldInstruction(' DDE excel sheet ')).toBe('unknown')
    expect(classifyFieldInstruction(' MACROBUTTON RunMacro ')).toBe('unknown')
    expect(classifyFieldInstruction(' HYPERLINK "https://example.com" ')).toBe('unknown')
    expect(fieldInstructionHead(' PAGE \\* MERGEFORMAT ')).toBe('PAGE')
    expect(isAuthorableFieldInstruction(' PAGE ')).toBe(true)
    expect(isAuthorableFieldInstruction(' PAGE \\* MERGEFORMAT ')).toBe(false)
    expect(isAuthorableFieldInstruction(' DDE x ')).toBe(false)
  })
})

describe('Word field import', () => {
  it('imports simple and complex fields with verbatim instructions, caches and read-only flags', () => {
    const xml = documentXml(
      `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple></w:p>` +
      `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Contents</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
      `<w:p><w:r><w:fldChar w:fldCharType="begin" w:fldLock="true"/></w:r><w:r><w:instrText> DDE excel data </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`)
    const model = importWordFields(xml, ids(3))
    expect(isWordFields(model)).toBe(true)
    expect(model.fields.map(field => [field.id, field.kind, field.form, field.cached, field.readOnly])).toEqual([
      ['field-1', 'page', 'simple', '3', false],
      ['field-2', 'toc', 'complex', 'Contents', false],
      ['field-3', 'unknown', 'complex', null, true]
    ])
    expect(model.fields[1].instruction).toBe('TOC \\o "1-3"')
    expect(model.fields[2].instruction).toBe('DDE excel data')
    expect(model.fields[0].anchor).toEqual({ blockId: 'block-1', start: 0, end: 0 })
    expect(model.fields[1].anchor.blockId).toBe('block-2')
  })

  it('imports Strict-namespace fields and CITATION references', () => {
    const xml = documentXml(
      `<q:p><q:fldSimple q:instr=" CITATION Doe2024 \\l 1033 "><q:r><q:t>(Doe, 2024)</q:t></q:r></q:fldSimple></q:p>` +
      `<q:p><q:fldSimple q:instr=" BIBLIOGRAPHY \\l 1033 "><q:r><q:t>Works</q:t></q:r></q:fldSimple></q:p>`, true, 'q')
    const model = importWordFields(xml, ids(2))
    const references = citationFieldReferences(model)
    expect(references).toEqual([
      { fieldId: 'field-1', sourceKey: 'Doe2024', bibliography: false, displayText: '(Doe, 2024)' },
      { fieldId: 'field-2', sourceKey: '', bibliography: true, displayText: 'Works' }
    ])
  })

  it('empty documents produce the exact empty field model', () => {
    expect(importWordFields(documentXml('<w:p><w:r><w:t>plain</w:t></w:r></w:p>'), ids(1))).toEqual(emptyWordFields())
    expect(isWordFields({ version: 1, fields: [] })).toBe(true)
    expect(isWordFields({ version: 1, fields: [{ id: 'f', kind: 'page' }] })).toBe(false)
  })
})

describe('explicit field cache refresh', () => {
  const simple = () => documentXml(
    `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:rPr><w:b/></w:rPr><w:t>3</w:t></w:r></w:fldSimple></w:p>`)

  it('replaces the simple-field cache run, retaining run properties and the instruction', () => {
    const next = updateFieldCache(simple(), 'field-1', '5')
    expect(next).toContain('<w:t xml:space="preserve">5</w:t>')
    expect(next).toContain('<w:rPr><w:b/></w:rPr>')
    expect(next).toContain('w:instr=" PAGE "')
    expect(next).not.toContain('>3<')
    expect(importWordFields(next, ids(1)).fields[0].cached).toBe('5')
  })

  it('rewrites the complex-field cache between separate and end only', () => {
    const xml = documentXml(
      `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> NUMPAGES </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>12</w:t></w:r><w:r><w:t> pages</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`)
    const next = updateFieldCache(xml, 'field-1', '42')
    expect(next).toContain('<w:instrText> NUMPAGES </w:instrText>')
    expect(next).toContain('<w:t xml:space="preserve">42</w:t>')
    expect(next).not.toContain('>12<')
    expect(next).not.toContain('> pages<')
    expect(importWordFields(next, ids(1)).fields[0].cached).toBe('42')
  })

  it('refuses unknown, locked and fabricated fields and oversized caches', () => {
    const locked = documentXml(
      `<w:p><w:fldSimple w:instr=" DDE excel sheet " w:fldLock="true"><w:r><w:t>x</w:t></w:r></w:fldSimple></w:p>`)
    expect(() => updateFieldCache(locked, 'field-1', 'y')).toThrow(/read-only/)
    expect(() => updateFieldCache(simple(), 'field-9', 'y')).toThrow(/not found/)
    expect(() => updateFieldCache(simple(), 'field-1', 'y'.repeat(2000))).toThrow(/cache/)
  })
})

describe('nested field regions', () => {
  const run = (instruction: string) =>
    `<w:r><w:instrText xml:space="preserve">${instruction}</w:instrText></w:r>`
  const marker = (type: 'begin' | 'separate' | 'end') =>
    `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
  /** One complex field; `instruction` and `result` are raw run XML for each region. */
  const field = (instruction: string, result: string) =>
    marker('begin') + instruction + marker('separate') + result + marker('end')
  const nested = (instruction: string, result: string) =>
    marker('begin') + run(instruction) + (result ? marker('separate') + result : '') + marker('end')

  it('folds a nested field inside the instruction region into the outer instruction', () => {
    const xml = documentXml(
      `<w:p>${field(run(' TOC ') + nested('PAGEREF Example', ''), '<w:r><w:t>Cached contents</w:t></w:r>')}</w:p>`)
    const imported = importWordFields(xml, ids(1)).fields
    expect(imported).toHaveLength(1)
    expect(imported[0].instruction).toBe('TOC { PAGEREF Example }')
    expect(imported[0].cached).toBe('Cached contents')
    expect(imported[0].kind).toBe('toc')
  })

  it('keeps a nested field in the cached result out of the outer instruction', () => {
    const xml = documentXml(`<w:p>${field(run(' TOC \\o "1-3" '),
      `<w:r><w:t>Example</w:t></w:r><w:r><w:tab/></w:r>` +
      nested(' PAGEREF Example \\h ', '<w:r><w:t>1</w:t></w:r>'))}</w:p>`)
    const outer = importWordFields(xml, ids(1)).fields.find(item => item.kind === 'toc')!
    expect(outer.instruction).toBe('TOC \\o "1-3"')
    expect(outer.cached).toBe('Example\t1')
    // The structured result stays preserved instead of being flattened by an edit.
    expect(fieldCacheRegion(xml, outer.id)).toBe('unsupported')
    expect(() => updateFieldCache(xml, outer.id, 'Flattened')).toThrow(/structured/)
  })

  it('keeps a simple field inside the cached result out of the outer instruction', () => {
    const xml = documentXml(`<w:p>${field(run(' TOC '),
      `<w:r><w:t>Intro</w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple>`)}</w:p>`)
    const fields = importWordFields(xml, ids(1)).fields
    const outer = fields.find(item => item.kind === 'toc')!
    expect(outer.instruction).toBe('TOC')
    expect(outer.cached).toBe('Intro2')
    expect(fields.find(item => item.kind === 'page')).toMatchObject({ instruction: ' PAGE ', cached: '2' })
  })

  it('keeps a top-level simple field cache and instruction unchanged', () => {
    const xml = documentXml(
      `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple></w:p>`)
    expect(importWordFields(xml, ids(1)).fields[0]).toMatchObject({ instruction: ' PAGE ', cached: '3' })
  })
})

describe('native page-number authoring', () => {
  it('authors simple and complex PAGE fields that reimport as page fields', () => {
    const base = documentXml('<w:p><w:r><w:t>Page </w:t></w:r></w:p>')
    const withSimple = authorPageNumberField(base, 0, 'page')
    expect(withSimple).toContain('<w:fldSimple w:instr=" PAGE ">')
    const simpleModel = importWordFields(withSimple, ids(1))
    expect(simpleModel.fields[0]).toMatchObject({ kind: 'page', form: 'simple', cached: '1', readOnly: false })
    const withComplex = authorPageNumberField(base, 0, 'numPages', 'complex')
    const complexModel = importWordFields(withComplex, ids(1))
    expect(complexModel.fields[0]).toMatchObject({ kind: 'numPages', form: 'complex', cached: '1' })
    expect(complexModel.fields[0].instruction).toBe('NUMPAGES')
    // Authored fields participate in explicit cache refresh like captured ones.
    const refreshed = updateFieldCache(withSimple, 'field-1', '7')
    expect(importWordFields(refreshed, ids(1)).fields[0].cached).toBe('7')
  })

  it('authors into Strict-namespace documents with the document prefix', () => {
    const strict = documentXml('<q:p><q:r><q:t>x</q:t></q:r></q:p>', true, 'q')
    const next = authorPageNumberField(strict, 0, 'page')
    expect(next).toContain('<q:fldSimple q:instr=" PAGE ">')
    expect(importWordFields(next, ids(1)).fields[0].kind).toBe('page')
  })

  it('refuses non-paragraph blocks and non-plain paragraphs', () => {
    const table = documentXml('<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>')
    expect(() => authorPageNumberField(table, 0, 'page')).toThrow(/paragraph/)
    const fieldy = documentXml('<w:p><w:fldSimple w:instr=" PAGE "/></w:p>')
    expect(() => authorPageNumberField(fieldy, 0, 'page')).toThrow(/plain/)
    expect(() => authorPageNumberField(documentXml('<w:p/>'), 3, 'page')).toThrow(/block/)
  })
})

describe('citation field evidence separation', () => {
  it('parses source keys without executing instructions', () => {
    expect(citationInstructionSourceKey(' CITATION Doe2024 \\l 1033 ')).toBe('Doe2024')
    expect(citationInstructionSourceKey(' CITATION "Doe 2024" \\l 1033 '.replace('Doe 2024', 'Doe_2024'))).toBe('Doe_2024')
    expect(() => citationInstructionSourceKey(' PAGE ')).toThrow(/citation/)
    expect(() => citationInstructionSourceKey(' CITATION \\l 1033 ')).toThrow(/source key|Invalid/)
  })

  it('display records are explicitly non-evidence and use a distinct shape', () => {
    const xml = documentXml(
      `<w:p><w:fldSimple w:instr=" CITATION Doe2024 \\l 1033 "><w:r><w:t>(Doe, 2024)</w:t></w:r></w:fldSimple></w:p>`)
    const records = citationDisplayRecords(importWordFields(xml, ids(1)))
    expect(records).toEqual([{
      fieldId: 'field-1', sourceKey: 'Doe2024', bibliography: false,
      displayText: '(Doe, 2024)', verification: 'none', note: expect.stringContaining('not retrieval evidence')
    }])
    // The display record can never be mistaken for citation-verification evidence:
    // no status/finalUrl/decodedSourceHash/quotes fields exist on it.
    expect(Object.keys(records[0]).sort()).toEqual(
      ['bibliography', 'displayText', 'fieldId', 'note', 'sourceKey', 'verification'])
  })

  it('citation field authoring refuses until a bibliography adapter exists', () => {
    expect(authorCitationField).toThrow(/bibliography adapter/)
  })
})
