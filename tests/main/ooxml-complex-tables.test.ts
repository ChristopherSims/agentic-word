import { describe, expect, it } from 'vitest'
import {
  importComplexTable, compileComplexTable, parseTableFragment,
  type ComplexTableAdapters, type ModelNode
} from '../../src/main/ooxml/complex-tables'
import { children, escapeXml, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

/** Minimal plain-run paragraph adapter matching the word-fidelity contract. */
const testAdapters: ComplexTableAdapters = {
  editableParagraph(block) {
    const elements = children(block).filter(node => !(node.type === 'text' && !node.data.trim()))
    return elements.every(node => {
      if (name(node) === 'w:pPr') return true
      if (name(node) !== 'w:r') return false
      return children(node).filter(child => !(child.type === 'text' && !child.data.trim()))
        .every(child => name(child) === 'w:rPr' || name(child) === 'w:t' || name(child) === 'w:br')
    })
  },
  importInline(block) {
    return children(block).filter(node => name(node) === 'w:r').flatMap(run =>
      children(run).filter(node => ['w:t', 'w:br'].includes(name(node))).map(node => {
        if (name(node) === 'w:br') return { type: 'hardBreak' } as ModelNode
        const bold = children(run).some(child => name(child) === 'w:rPr' &&
          children(child).some(grand => name(grand) === 'w:b'))
        const text = (n: XmlNode): string => n.type === 'text' ? n.data : children(n).map(text).join('')
        return { type: 'text', text: text(node), ...(bold ? { marks: [{ type: 'bold' }] } : {}) } as ModelNode
      })).filter(node => node.type !== 'text' || !!node.text)
  },
  paragraphAttributes() { return {} },
  renderParagraph(node) {
    const inline = (node.content || []).map(child => {
      if (child.type === 'hardBreak') return '<w:r><w:br/></w:r>'
      const bold = (child.marks || []).some(mark => (mark as { type: string }).type === 'bold')
      const rPr = bold ? '<w:rPr><w:b/></w:rPr>' : ''
      return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(child.text || '')}</w:t></w:r>`
    }).join('')
    return `<w:p>${inline}</w:p>`
  }
}

const parseBlock = (bodyXml: string, ns = W): { xml: string; block: XmlNode } => {
  const xml = `<w:document xmlns:w="${ns}"><w:body>${bodyXml}</w:body></w:document>`
  const body = children(parseXml(xml).children.find(node => name(node) === 'w:document')!).find(node => name(node) === 'w:body')!
  const block = children(body).find(node => !(node.type === 'text' && !node.data.trim()))!
  return { xml, block }
}

/** Deep-compare models ignoring generated identities. */
const comparable = (node: ModelNode): unknown => {
  const clone = structuredClone(node) as ModelNode
  const walk = (value: ModelNode) => {
    if (value.attrs) delete value.attrs.blockId
    value.content?.forEach(walk)
  }
  walk(clone)
  return clone
}

const cellText = (cell: ModelNode): string =>
  (cell.content || []).map(block => (block.content || []).map(inline => inline.text || '').join('')).join('|')

describe('authored nested table combinations', () => {
  it('inserts a bounded table in a captured cell, with explicit closing paragraph and source property preservation', () => {
    const { xml, block } = parseBlock('<w:tbl><w:tblPr><w:custom w:val="KEEP"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Before</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
    const before = importComplexTable(block, 0, testAdapters)!
    const after = structuredClone(before)
    const cell = after.content![0].content![0]
    const nested: ModelNode = { type: 'table', attrs: { blockId: 'new-table' }, content: [
      { type: 'tableRow', attrs: { blockId: 'new-row' }, content: [{ type: 'tableCell', attrs: { blockId: 'new-cell', colspan: 1, rowspan: 1 }, content: [
        { type: 'paragraph', attrs: { blockId: 'new-p' }, content: [{ type: 'text', text: 'Nested' }] }
      ] }] }
    ] }
    cell.content!.push(nested, { type: 'paragraph', attrs: { blockId: 'close-p' } })
    const ctx = { xml, wordNamespace: W }
    expect(() => compileComplexTable(after, before, block, ctx, testAdapters)).toThrow(/structural adapter/)
    const result = compileComplexTable(after, before, block, ctx, testAdapters, { structuralNestedTables: true })
    expect(result).toContain('<w:custom w:val="KEEP"/>')
    const reopened = importComplexTable(parseBlock(result).block, 0, testAdapters)!
    expect(reopened.content![0].content![0].content!.map(node => node.type)).toEqual(['paragraph', 'table', 'paragraph'])
    expect(result).toContain('Nested')
    cell.content!.pop()
    expect(() => compileComplexTable(after, before, block, ctx, testAdapters, { structuralNestedTables: true })).toThrow(/closing cell paragraph/)
  })
})

describe('complex table import', () => {
  it('imports horizontal merges, grid widths and repeat headers', () => {
    const tbl = '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>' +
      '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
      '<w:tr><w:trPr><w:tblHeader/></w:trPr>' +
      '<w:tc><w:tcPr><w:gridSpan w:val="2"/><w:shd w:fill="EEEEEE"/></w:tcPr><w:p><w:r><w:t>Wide</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    const { block } = parseBlock(tbl)
    const model = importComplexTable(block, 0, testAdapters)!
    expect(model.type).toBe('table')
    expect(model.attrs?.wordBlock).toBe(0)
    expect(model.attrs?.wordTableLayout).toEqual({ version: 1, columns: [2160, 2160], layout: 'fixed', width: 4320 })
    const [header, second] = model.content!
    expect(header.attrs?.wordRepeatHeader).toBe(true)
    expect(header.content![0].type).toBe('tableHeader')
    expect(header.content![0].attrs?.colspan).toBe(2)
    expect(header.content![0].attrs?.colwidth).toEqual([144, 144])
    expect(cellText(header.content![0])).toBe('Wide')
    expect(second.content!.map(cellText)).toEqual(['A', 'B'])
  })

  it('imports vertical merges with continuation cells collapsed into rowspan', () => {
    const tbl = '<w:tbl><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="1500"/></w:tblGrid>' +
      '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Tall</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:p><w:r><w:t>R1</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>' +
      '<w:tc><w:p><w:r><w:t>R2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    const { block } = parseBlock(tbl)
    const model = importComplexTable(block, 0, testAdapters)!
    expect(model.content).toHaveLength(2)
    expect(model.content![0].content![0].attrs?.rowspan).toBe(2)
    expect(model.content![1].content).toHaveLength(1)
    expect(cellText(model.content![1].content![0])).toBe('R2')
  })

  it('imports nested tables recursively', () => {
    const nested = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    const tbl = `<w:tbl><w:tr><w:tc>${nested}<w:p/></w:tc><w:tc><w:p><w:r><w:t>Outer</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    const { block } = parseBlock(tbl)
    const model = importComplexTable(block, 0, testAdapters)!
    const nestedModel = model.content![0].content![0].content![0]
    expect(nestedModel.type).toBe('table')
    expect(nestedModel.attrs?.wordBlock).toBeUndefined()
    expect(cellText(nestedModel.content![0].content![0])).toBe('Inner')
  })

  it('returns null for opaque content so the caller preserves it', () => {
    const cases = [
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:drawing/></w:r></w:p></w:tc></w:tr></w:tbl>', // drawing
      '<w:tbl><w:tblGrid><w:gridCol w:w="1500"/></w:tblGrid><w:tr>' +
        '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p/></w:tc></w:tr>' +
        '<w:tr><w:tc><w:tcPr><w:vMerge/><w:shd w:fill="FF0000"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>', // styled continuation
      '<w:tbl><w:tr><w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>', // hMerge
      '<w:tbl><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="1500"/></w:tblGrid>' +
        '<w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>', // row narrower than grid
      '<w:tbl><w:sdt/></w:tbl>' // unknown child
    ]
    for (const body of cases) {
      const { block } = parseBlock(body)
      expect(importComplexTable(block, 0, testAdapters), body).toBeNull()
    }
  })
})

describe('complex table compile', () => {
  const grid2 = '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>'
  const simple2x2 = '<w:tbl>' + grid2 +
    '<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'

  it('is a byte-identical no-op for unchanged models', () => {
    const { xml, block } = parseBlock(simple2x2)
    const model = importComplexTable(block, 0, testAdapters)!
    expect(compileComplexTable(structuredClone(model), model, block, { xml, wordNamespace: W }, testAdapters)).toBe(simple2x2)
  })

  it('edits merged-cell text while retaining cell and table properties', () => {
    const tbl = '<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/></w:tblPr>' + grid2 +
      '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:shd w:fill="EEEEEE"/></w:tcPr><w:p><w:r><w:t>Before</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    const { xml, block } = parseBlock(tbl)
    const before = importComplexTable(block, 0, testAdapters)!
    const next = structuredClone(before)
    next.content![0].content![0].content![0].content = [{ type: 'text', text: 'After' }]
    const output = compileComplexTable(next, before, block, { xml, wordNamespace: W }, testAdapters)
    expect(output).toContain('<w:tblStyle w:val="Grid"/>')
    expect(output).toContain('<w:shd w:fill="EEEEEE"/>')
    expect(output).toContain('<w:gridSpan w:val="2"/>')
    expect(output).toContain('After')
    expect(output).toContain('<w:t>C</w:t>') // untouched row reused raw
    const reparsed = parseTableFragment(output, W)
    expect(comparable(importComplexTable(reparsed, 0, testAdapters)!)).toEqual(comparable(next))
  })

  it('supports inserting and removing rows', () => {
    const { xml, block } = parseBlock(simple2x2)
    const before = importComplexTable(block, 0, testAdapters)!
    const next = structuredClone(before)
    next.content!.splice(1, 0, { type: 'tableRow', attrs: { blockId: 'new-row' }, content: [
      { type: 'tableCell', attrs: { blockId: 'n1', colwidth: [144] }, content: [{ type: 'paragraph', attrs: { blockId: 'p1' }, content: [{ type: 'text', text: 'N1' }] }] },
      { type: 'tableCell', attrs: { blockId: 'n2', colwidth: [144] }, content: [{ type: 'paragraph', attrs: { blockId: 'p2' }, content: [{ type: 'text', text: 'N2' }] }] }
    ] })
    const output = compileComplexTable(next, before, block, { xml, wordNamespace: W }, testAdapters)
    const reimported = importComplexTable(parseTableFragment(output, W), 0, testAdapters)!
    expect(reimported.content!.map(row => row.content!.map(cellText))).toEqual([['A', 'B'], ['N1', 'N2'], ['C', 'D']])
    // Removal of the same row restores the original bytes.
    const reparsedXml = `<w:document xmlns:w="${W}"><w:body>${output}</w:body></w:document>`
    const reparsedBlock = children(children(parseXml(reparsedXml).children.find(node => name(node) === 'w:document')!)
      .find(node => name(node) === 'w:body')!).find(node => name(node) === 'w:tbl')!
    const removed = compileComplexTable(before, next, reparsedBlock, { xml: reparsedXml, wordNamespace: W }, testAdapters)
    expect(removed).toBe(simple2x2)
  })

  it('creates and removes vertical merges, generating continuation cells', () => {
    const { xml, block } = parseBlock(simple2x2)
    const before = importComplexTable(block, 0, testAdapters)!
    const next = structuredClone(before)
    // Merge A over C vertically: keep A's cell with rowspan 2, drop the C cell.
    next.content![0].content![0].attrs!.rowspan = 2
    next.content![1].content!.splice(0, 1)
    const output = compileComplexTable(next, before, block, { xml, wordNamespace: W }, testAdapters)
    expect(output).toContain('<w:vMerge w:val="restart"/>')
    expect(output).toContain('<w:vMerge/>')
    const reimported = importComplexTable(parseTableFragment(output, W), 0, testAdapters)!
    expect(reimported.content![0].content![0].attrs?.rowspan).toBe(2)
    expect(reimported.content![1].content).toHaveLength(1)
    expect(cellText(reimported.content![1].content![0])).toBe('D')
  })

  it('creates horizontal merges by combining adjacent cells', () => {
    const { xml, block } = parseBlock(simple2x2)
    const before = importComplexTable(block, 0, testAdapters)!
    const next = structuredClone(before)
    const [first, second] = next.content![0].content!
    first.attrs!.colspan = 2
    first.attrs!.colwidth = [144, 144]
    first.content = [...first.content!, ...second.content!]
    next.content![0].content = [first]
    const output = compileComplexTable(next, before, block, { xml, wordNamespace: W }, testAdapters)
    const reimported = importComplexTable(parseTableFragment(output, W), 0, testAdapters)!
    expect(reimported.content![0].content).toHaveLength(1)
    expect(reimported.content![0].content![0].attrs?.colspan).toBe(2)
    expect(cellText(reimported.content![0].content![0])).toBe('A|B')
  })

  it('toggles repeat-header rows and rewrites grid widths with cell widths', () => {
    const { xml, block } = parseBlock(simple2x2)
    const before = importComplexTable(block, 0, testAdapters)!
    const next = structuredClone(before)
    next.content![0].attrs!.wordRepeatHeader = true
    next.content![0].content!.forEach(cell => { cell.type = 'tableHeader' })
    next.attrs!.wordTableLayout = { ...(next.attrs!.wordTableLayout as any), columns: [1500, 2820] }
    next.content!.forEach(row => row.content!.forEach((cell, index) => { cell.attrs!.colwidth = [[100], [188]][index] }))
    const output = compileComplexTable(next, before, block, { xml, wordNamespace: W }, testAdapters)
    expect(output).toContain('<w:tblHeader/>')
    expect(output).toContain('<w:gridCol w:w="1500"/><w:gridCol w:w="2820"/>')
    const reimported = importComplexTable(parseTableFragment(output, W), 0, testAdapters)!
    expect((reimported.attrs?.wordTableLayout as any)?.columns).toEqual([1500, 2820])
    expect(reimported.content![0].attrs?.wordRepeatHeader).toBe(true)
  })

  it('refuses inconsistent grids, style changes and identity tampering', () => {
    const { xml, block } = parseBlock(simple2x2)
    const before = importComplexTable(block, 0, testAdapters)!
    const styled = structuredClone(before)
    styled.attrs!.wordTableLayout = { ...(styled.attrs!.wordTableLayout as any), styleId: 'Other' }
    expect(() => compileComplexTable(styled, before, block, { xml, wordNamespace: W }, testAdapters)).toThrow(/style adapter/)
    const shrunk = structuredClone(before)
    shrunk.content![0].content!.pop()
    expect(() => compileComplexTable(shrunk, before, block, { xml, wordNamespace: W }, testAdapters)).toThrow(/grid|geometry|inconsistent/)
    const mismatched = structuredClone(before)
    mismatched.content![0].content![0].attrs!.colwidth = [999]
    expect(() => compileComplexTable(mismatched, before, block, { xml, wordNamespace: W }, testAdapters)).toThrow(/column metadata/)
    const foreign = structuredClone(before)
    foreign.content![0].content![0].attrs!.blockId = 'foreign'
    expect(() => compileComplexTable(foreign, before, block, { xml, wordNamespace: W }, testAdapters)).toThrow(/identities changed/)
  })

  it('honors alternate Word namespace prefixes in generated elements', () => {
    const ns = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
    const tbl = simple2x2.replace(/w:/g, 'q:')
    const xml = `<w:document xmlns:w="${W}" xmlns:q="${ns}"><w:body>${tbl}</w:body></w:document>`
    const body = children(parseXml(xml).children.find(node => name(node) === 'w:document')!).find(node => name(node) === 'w:body')!
    const block = children(body).find(node => name(node) === 'w:tbl')!
    const before = importComplexTable(block, 0, testAdapters)!
    expect(before).not.toBeNull()
    const next = structuredClone(before)
    next.content![0].content![0].content![0].content = [{ type: 'text', text: 'Edited' }]
    const output = compileComplexTable(next, before, block, { xml, wordNamespace: ns }, testAdapters)
    expect(output).toContain('Edited')
    // Generated structure adopts the captured prefix; unchanged rows are raw.
    expect(output).toContain('<q:tr>')
    expect(output).toContain('<q:tc>')
    expect(output).toContain('<q:t>C</q:t>')
    expect(output).not.toContain('<w:tbl>')
  })

  it('round-trips through a real ZIP package without touching unrelated parts', () => {
    const tbl = '<w:tbl>' + grid2 +
      '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Wide</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body>${tbl}<w:sectPr/></w:body></w:document>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>') },
      { name: 'word/header1.xml', data: Buffer.from('<retained>bytes</retained>') }
    ]
    const bytes = writeZipParts(parts)
    const pkg = new OoxmlPackage(bytes) // validates relationships
    const documentXml = pkg.part('word/document.xml')!.toString('utf8')
    const root = parseXml(documentXml).children.find(node => name(node) === 'w:document')!
    const block = children(children(root).find(node => name(node) === 'w:body')!).find(node => name(node) === 'w:tbl')!
    const before = importComplexTable(block, 0, testAdapters)!
    const next = structuredClone(before)
    next.content![0].content![0].content![0].content = [{ type: 'text', text: 'ZIP' }]
    const compiled = compileComplexTable(next, before, block, { xml: documentXml, wordNamespace: W }, testAdapters)
    const newDocument = documentXml.slice(0, block.startIndex!) + compiled + documentXml.slice(block.endIndex! + 1)
    const outParts = readZipParts(bytes).map(part => part.name === 'word/document.xml' ? { ...part, data: Buffer.from(newDocument) } : part)
    const output = new OoxmlPackage(writeZipParts(outParts))
    expect(output.part('word/header1.xml')).toEqual(pkg.part('word/header1.xml'))
    const reimported = importComplexTable(
      parseTableFragment(compiled, W), 0, testAdapters)!
    expect(cellText(reimported.content![0].content![0])).toBe('ZIP')
  })
})
