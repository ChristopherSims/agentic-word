import { describe, expect, it } from 'vitest'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { prepareRichStoryMutation, readRichStoryCatalogs } from '../../src/main/ooxml/rich-story-integration'
import { isWordRichStories } from '../../src/shared/word-story-rich'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'
import { importRichWordStoryPart, renderRichWordStoryPartBound, richStoryModelProjection,
  wordStoryRichContext } from '../../src/main/ooxml/story-rich-authoring'
import { mergeStoryCells } from '../../src/renderer/utils/rich-story-cell-edit'
import { renderSourceOwnedStoryPreview } from '../../src/main/ooxml/story-preview'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
function source(): Buffer {
  return writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Type="${R}/styles" Target="styles.xml"/></Relationships>`) },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/></w:style>' +
      '<w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style>' +
      '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>' +
      '</w:styles>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>Original body</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/></w:sectPr></w:body></w:document>`) }
  ])
}
function model(text: string): Record<string, unknown> {
  return { type: 'doc', content: [
    { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text }] },
    { type: 'wordStoryTable', content: [{ type: 'wordStoryTableRow', content: [
      { type: 'wordStoryTableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell' }] }] }
    ] }] }
  ] }
}
describe('reviewed rich story integration', () => {
  it('publishes and reopens reviewed combined merges, cell properties and richer range marks', () => {
    const bytes = source()
    const original: any = { type: 'doc', content: [{ type: 'wordStoryTable', content: [0, 1].map(row => ({
      type: 'wordStoryTableRow', content: [0, 1].map(column => ({ type: 'wordStoryTableCell',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `${row}${column}` }] }] }))
    })) }] }
    const created = prepareRichStoryMutation({ bytes, baseline: importWordFidelity(bytes), draftId: 'merge-create',
      operation: { op: 'create', kind: 'header', variant: 'default', model: original } })
    const candidate: any = { type: 'doc', content: [mergeStoryCells(
      (created.model.attrs as any).wordStories.stories[0].model.content[0], 0, 0, 1, 1)] }
    const cell = candidate.content[0].content[0].content[0]
    cell.attrs.shading = { fill: '#FFFF00', color: 'auto', pattern: 'clear' }
    cell.attrs.borders = { top: { style: 'dashed', size: 8, color: '#123456' } }
    cell.content[0].content[0].marks = [{ type: 'textStyle', attrs: { color: '#123456', fontFamily: 'Calibri', fontSize: '19.5pt' } },
      { type: 'highlight', attrs: { color: '#FFFF00' } }]
    const result = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'merge-edit',
      operation: { op: 'update', kind: 'header', variant: 'default', model: candidate } })
    const reopened = importWordFidelity(result.bytes)
    expect(richStoryModelProjection((reopened.attrs as any).wordStories.stories[0].model)).toEqual(richStoryModelProjection(candidate))
    const preview = renderSourceOwnedStoryPreview(readZipParts(result.bytes), (reopened.attrs as any).wordStories, 'a'.repeat(64))
    expect(preview.html[0]).toContain('rowspan="2"')
    expect(preview.html[0]).toContain('background-color:#FFFF00')
    expect(preview.html[0]).toContain('font-size:26px')
    const badParts = readZipParts(result.bytes)
    const target = badParts.find(part => part.name === (reopened.attrs as any).wordStories.stories[0].partName)!
    target.data = Buffer.from(target.data.toString().replaceAll('w:fill="FFFF00"', 'w:fill="FFFF00" w:themeFill="accent1"'))
    expect(() => renderSourceOwnedStoryPreview(badParts, (reopened.attrs as any).wordStories, 'a'.repeat(64))).toThrow(/shading/)
    const partName = (created.model.attrs as any).wordStories.stories[0].partName
    for (const part of readZipParts(created.bytes).filter(part => part.name !== partName)) {
      expect(readZipParts(result.bytes).find(next => next.name === part.name)?.data).toEqual(part.data)
    }
  })
  it.each([
    ['invalid table width', '<w:tblPr/>', '<w:tblPr><w:tblW w:w="-9000" w:type="dxa"/></w:tblPr>'],
    ['invalid cell width', '<w:tcPr/>', '<w:tcPr><w:tcW w:w="bad" w:type="dxa"/></w:tcPr>'],
    ['unknown width type', '<w:tcPr/>', '<w:tcPr><w:tcW w:w="3000" w:type="foreign"/></w:tcPr>'],
    ['foreign width payload', '<w:tcPr/>', '<w:tcPr><w:tcW w:w="0" w:type="auto" xmlns:x="urn:foreign" x:w="3000"/></w:tcPr>'],
    ['invalid grid', '<w:gridCol/>', '<w:gridCol w:w="-3000"/>'],
    ['mismatched grid', '<w:gridCol/>', '<w:gridCol/><w:gridCol/>'],
    ['unknown row layout', '<w:tr>', '<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>'],
    ['unknown table content', '<w:tblPr/>', '<w:tblPr/><w:tblPrEx/>']
  ])('refuses %s rather than flattening table-cell edits', (_label, from, to) => {
    const ctx = wordStoryRichContext(readZipParts(source()), W)
    const xml = `<w:hdr xmlns:w="${W}"><w:tbl><w:tblPr/><w:tblGrid><w:gridCol/></w:tblGrid>` +
      '<w:tr><w:tc><w:tcPr/><w:p><w:r><w:t>CELL</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:hdr>'
    expect(() => importRichWordStoryPart(Buffer.from(xml.replace(from, to)), null, ctx)).toThrow(/Unsupported Word story/)
  })
  it.each(['dxa', 'pct'] as const)('preserves source %s widths, grid and row properties through reviewed styled-cell edits', type => {
    const bytes = source()
    const created = prepareRichStoryMutation({ bytes, baseline: importWordFidelity(bytes), draftId: 'layout-source',
      operation: { op: 'create', kind: 'header', variant: 'default', model: model('Header') } })
    const parts = readZipParts(created.bytes), partName = (created.model.attrs as any).wordStories.stories[0].partName
    const part = parts.find(part => part.name === partName)!
    part.data = Buffer.from(part.data.toString()
      .replace('<w:tblW w:w="0" w:type="auto"/>', `<w:tblW w:w="${type === 'pct' ? '3750' : '9000'}" w:type="${type}"/><w:tblLayout w:type="${type === 'pct' ? 'autofit' : 'fixed'}"/>`)
      .replace('<w:gridCol/>', '<w:gridCol w:w="7200"/>')
      .replace('<w:tr>', '<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="480" w:hRule="exact"/><w:tblHeader w:val="false"/><w:jc w:val="center"/></w:trPr>')
      .replace('<w:tcW w:w="0" w:type="auto"/>', '<w:tcW w:w="7200" w:type="dxa"/>'))
    const pinned = writeZipParts(parts), baseline = importWordFidelity(pinned)
    const candidate = structuredClone((baseline.attrs as any).wordStories.stories[0].model)
    const layout = candidate.content[1].attrs.layout
    expect(layout).toEqual({
      algorithm: type === 'pct' ? 'autofit' : 'fixed',
      width: { type, value: type === 'pct' ? '3750' : '9000' }, grid: ['7200'],
      cells: [[{ type: 'dxa', value: '7200' }]],
      rows: [{ cantSplit: true, height: { value: '480', rule: 'exact' }, header: false, alignment: 'center' }]
    })
    candidate.content[1].content[0].content[0].content[0] = {
      type: 'paragraph', attrs: { styleId: 'Heading1', textAlign: 'right' },
      content: [{ type: 'text', text: 'Edited cell', marks: [{ type: 'bold' }] }]
    }
    const edited = prepareRichStoryMutation({ bytes: pinned, baseline, draftId: 'layout-edit',
      operation: { op: 'update', kind: 'header', variant: 'default', model: candidate } })
    const reopened = importWordFidelity(edited.bytes)
    expect((reopened.attrs as any).wordStories.stories[0].model.content[1].attrs.layout).toEqual(layout)
    for (const original of parts.filter(part => part.name !== partName)) {
      expect(readZipParts(edited.bytes).find(part => part.name === original.name)?.data).toEqual(original.data)
    }
    for (const mutate of [
      (draft: any) => { draft.content[1].attrs.layout.width.value = '1000' },
      (draft: any) => { delete draft.content[1].attrs.layout },
      (draft: any) => { draft.content[1].attrs.blockId = 'another-table' },
      (draft: any) => { draft.content.splice(1, 1) },
      (draft: any) => { draft.content.push(structuredClone(draft.content[1])) }
    ]) {
      const forged = structuredClone(candidate); mutate(forged)
      expect(() => prepareRichStoryMutation({ bytes: pinned, baseline, draftId: 'layout-forged',
        operation: { op: 'update', kind: 'header', variant: 'default', model: forged } })).toThrow(/layout|ownership/)
    }
    expect(() => prepareRichStoryMutation({ bytes, baseline: importWordFidelity(bytes), draftId: 'layout-create',
      operation: { op: 'create', kind: 'header', variant: 'default', model: candidate } })).toThrow(/source ownership/)
  })
  it.each([W, 'http://purl.oclc.org/ooxml/wordprocessingml/main'])('round-trips alternate-prefix textWrapping breaks in %s', wordNamespace => {
    const parts = readZipParts(source()).map(part => ({ ...part, data: Buffer.from(part.data.toString()
      .replaceAll(W, wordNamespace).replaceAll(R, wordNamespace === W ? R : 'http://purl.oclc.org/ooxml/officeDocument/relationships')) }))
    const ctx = wordStoryRichContext(parts, wordNamespace)
    const xml = `<q:hdr xmlns:q="${wordNamespace}"><q:p><q:r><q:rPr><q:i/></q:rPr><q:t>A</q:t><q:br q:type="textWrapping"/><q:t>B</q:t></q:r></q:p></q:hdr>`
    const captured = importRichWordStoryPart(Buffer.from(xml), null, ctx)
    const rendered = renderRichWordStoryPartBound({ kind: 'header', variant: 'default', model: captured }, ctx)
    expect(richStoryModelProjection(importRichWordStoryPart(rendered.bytes, null, ctx))).toEqual(richStoryModelProjection(captured))
    expect(() => importRichWordStoryPart(Buffer.from(xml.replace('q:type="textWrapping"',
      'q:type="textWrapping" xmlns:x="urn:foreign" x:type="hidden"')), null, ctx)).toThrow(/break payload/)
  })
  it('retains empty marked source runs rather than silently dropping their properties', () => {
    const ctx = wordStoryRichContext(readZipParts(source()), W)
    const captured = importRichWordStoryPart(Buffer.from(`<w:hdr xmlns:w="${W}"><w:p>` +
      '<w:r><w:rPr><w:b/></w:rPr><w:t/></w:r></w:p></w:hdr>'), null, ctx)
    expect((captured.content as any[])[0].content).toEqual([{ type: 'text', text: '', marks: [{ type: 'bold' }] }])
    const rendered = renderRichWordStoryPartBound({ kind: 'header', variant: 'default', model: captured }, ctx)
    expect(richStoryModelProjection(importRichWordStoryPart(rendered.bytes, null, ctx))).toEqual(richStoryModelProjection(captured))
  })
  it('imports every mixed-run text and marked line break in order, then proves the exact formatting', () => {
    const ctx = wordStoryRichContext(readZipParts(source()), W)
    const xml = Buffer.from(`<w:hdr xmlns:w="${W}"><w:p><w:r><w:rPr><w:b/></w:rPr>` +
      '<w:t>Before</w:t><w:br/><w:t>After</w:t><w:cr/><w:t>Last</w:t></w:r></w:p></w:hdr>')
    const original = importRichWordStoryPart(xml, null, ctx)
    const content = (original.content as any[])[0].content
    expect(content).toEqual([
      { type: 'text', text: 'Before', marks: [{ type: 'bold' }] },
      { type: 'hardBreak', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'After', marks: [{ type: 'bold' }] },
      { type: 'hardBreak', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'Last', marks: [{ type: 'bold' }] }
    ])
    const rendered = renderRichWordStoryPartBound({ kind: 'header', variant: 'default', model: original }, ctx)
    expect(richStoryModelProjection(importRichWordStoryPart(rendered.bytes, null, ctx)))
      .toEqual(richStoryModelProjection(original))
    for (const br of ['<w:br w:type="page"/>', '<w:br w:clear="all"/>', '<w:br foreign="x"/>']) {
      expect(() => importRichWordStoryPart(Buffer.from(xml.toString().replace('<w:br/>', br)), null, ctx)).toThrow(/break payload/)
    }
    expect(() => importRichWordStoryPart(Buffer.from(xml.toString().replace('<w:br/>', '<w:unknown/>')), null, ctx)).toThrow(/run content/)
  })
  it('saves text edits around captured marked breaks without dropping text, marks or unrelated bytes', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const original = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Before', marks: [{ type: 'bold' }] },
      { type: 'hardBreak', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'After' }
    ] }] }
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'break',
      operation: { op: 'create', kind: 'header', variant: 'default', model: original } })
    const candidate = structuredClone(original)
    candidate.content[0].content[2].text = 'Edited after'
    const result = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'break-edit',
      operation: { op: 'update', kind: 'header', variant: 'default', model: candidate } })
    const before = readZipParts(created.bytes), after = readZipParts(result.bytes)
    const partName = (created.model.attrs as any).wordStories.stories[0].partName
    expect(richStoryModelProjection(importRichWordStoryPart(after.find(part => part.name === partName)!.data, null,
      wordStoryRichContext(after, W)))).toEqual(richStoryModelProjection(candidate))
    for (const part of before.filter(part => part.name !== partName)) expect(after.find(next => next.name === part.name)?.data).toEqual(part.data)
  })
  it('compares adjacent equal-property text runs semantically but keeps breaks, order and property differences significant', () => {
    const model = (content: unknown[]) => ({ type: 'doc', content: [{ type: 'paragraph', content }] })
    expect(richStoryModelProjection(model([{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }])))
      .toEqual(richStoryModelProjection(model([{ type: 'text', text: 'AB' }])))
    for (const content of [
      [{ type: 'text', text: 'BA' }],
      [{ type: 'text', text: 'AB', marks: [{ type: 'bold' }] }],
      [{ type: 'text', text: 'A' }, { type: 'hardBreak' }, { type: 'text', text: 'B' }]
    ]) expect(richStoryModelProjection(model(content))).not.toEqual(richStoryModelProjection(model([{ type: 'text', text: 'AB' }])))
  })
  it('saves styled multi-paragraph cell edits and split text ranges while keeping other package parts exact', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const original = model('Header')
    const cell = (original.content as any[])[1].content[0].content[0]
    cell.content = [
      { type: 'paragraph', attrs: { styleId: 'Heading1', textAlign: 'center' },
        content: [{ type: 'text', text: 'Cell', marks: [{ type: 'italic' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Neighbor' }] }
    ]
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'styled-cell',
      operation: { op: 'create', kind: 'header', variant: 'default', model: original } })
    const candidate = structuredClone(original), changed = (candidate.content as any[])[1].content[0].content[0]
    changed.content[0].attrs.textAlign = 'right'
    changed.content[0].content = [
      { type: 'text', text: 'Ed', marks: [{ type: 'italic' }, { type: 'bold' }] },
      { type: 'text', text: 'ited', marks: [{ type: 'italic' }] }
    ]
    const result = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'cell-edit',
      operation: { op: 'update', kind: 'header', variant: 'default', model: candidate } })
    const before = readZipParts(created.bytes), after = readZipParts(result.bytes)
    const header = (created.model.attrs as any).wordStories.stories[0].partName
    expect(richStoryModelProjection(importRichWordStoryPart(after.find(part => part.name === header)!.data, null,
      wordStoryRichContext(after, W)))).toEqual(richStoryModelProjection(candidate))
    for (const part of before.filter(part => part.name !== header)) expect(after.find(next => next.name === part.name)?.data).toEqual(part.data)
  })
  it('round-trips imported marked text through rich serialization', () => {
    const parts = readZipParts(source())
    const headerXml = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:rPr><w:b/><w:i/><w:u w:val="single"/><w:color w:val="345678"/><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/><w:lang w:val="en-US"/></w:rPr><w:t>Before</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:t>Plain</w:t></w:r></w:p></w:hdr>`
    const ctx = wordStoryRichContext(parts, W)
    parts.push({ name: 'word/header1.xml', data: Buffer.from(headerXml) })
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    types.data = Buffer.from(types.data.toString().replace('</Types>',
      '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>'))
    const relationships = parts.find(part => part.name === 'word/_rels/document.xml.rels')!
    relationships.data = Buffer.from(relationships.data.toString().replace('</Relationships>',
      `<Relationship Id="header" Type="${R}/header" Target="header1.xml"/></Relationships>`))
    const document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('<w:sectPr>',
      '<w:sectPr><w:headerReference w:type="default" r:id="header"/>'))
    const baseline = importWordFidelity(writeZipParts(parts))
    const stories = (baseline.attrs as Record<string, unknown>).wordStories as { stories: Array<{ model: Record<string, unknown> }> }
    // Dialog rebuilds paragraph attrs without inert schema nulls, while run
    // marks remain verbatim, including null language slots from the editor.
    const candidate = { type: 'doc', content: (stories.stories[0].model.content as Array<Record<string, unknown>>)
      .map(paragraph => ({ ...paragraph, attrs: Object.fromEntries(Object.entries(
        paragraph.attrs as Record<string, unknown>).filter(([, value]) => value !== null)) })) }
    const rendered = renderRichWordStoryPartBound({ kind: 'header', variant: 'default', model: candidate }, ctx)
    expect(richStoryModelProjection(importRichWordStoryPart(rendered.bytes, null, ctx)))
      .toEqual(richStoryModelProjection(candidate))
  })
  it('normalizes only absent language slots, not meaningful values or unknown attributes', () => {
    const mark = (attrs: Record<string, unknown>) => ({ type: 'doc', content: [{ type: 'paragraph',
      content: [{ type: 'text', text: 'Text', marks: [{ type: 'wordLanguage', attrs }] }]
    }] })
    expect(richStoryModelProjection(mark({ latin: 'en-US', eastAsia: null, bidi: null })))
      .toEqual(richStoryModelProjection(mark({ latin: 'en-US' })))
    expect(richStoryModelProjection(mark({ latin: 'fr-FR' })))
      .not.toEqual(richStoryModelProjection(mark({ latin: 'en-US' })))
    expect(richStoryModelProjection(mark({ latin: 'en-US', unknown: null })))
      .not.toEqual(richStoryModelProjection(mark({ latin: 'en-US' })))
  })
  it('admits only the versioned reviewed rich request', () => {
    const request = { version: 1, domain: 'storyRich', operation: { op: 'create', kind: 'header', variant: 'default', model: model('Title') } }
    expect(isOoxmlMutationDomainRequest(request)).toBe(true)
    expect(isOoxmlMutationDomainRequest({ ...request, bytes: 'renderer package' })).toBe(false)
  })
  it('saves mixed run text changes and deletions without flattening neighboring marks', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const original = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'mixed' }, content: [
      { type: 'text', text: 'Bold', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'Plain' },
      { type: 'text', text: 'Styled', marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis' } }] }
    ] }] }
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'mixed',
      operation: { op: 'create', kind: 'header', variant: 'default', model: original } })
    for (const content of [
      [original.content[0].content[0], { type: 'text', text: 'Résumé <&> 世界' }, original.content[0].content[2]],
      [original.content[0].content[0], original.content[0].content[2]],
      []
    ]) {
      const candidate = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'mixed' },
        ...(content.length ? { content } : {}) }] }
      const updated = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'mixed-update',
        operation: { op: 'update', kind: 'header', variant: 'default', model: candidate } })
      const before = readZipParts(created.bytes), after = readZipParts(updated.bytes)
      const header = after.find(part => /^word\/lexicon-header-default-\d+\.xml$/.test(part.name))!
      const reread = importRichWordStoryPart(header.data, null, wordStoryRichContext(after, W))
      expect(richStoryModelProjection(reread)).toEqual(richStoryModelProjection(candidate))
      for (const part of before.filter(part => part.name !== header.name)) {
        expect(after.find(item => item.name === part.name)?.data).toEqual(part.data)
      }
    }
  })
  it('projects source-owned catalogs without package paths', () => {
    const catalogs = readRichStoryCatalogs(readZipParts(source()))
    expect(catalogs.styles).toContainEqual({ styleId: 'Heading1', type: 'paragraph', name: 'Heading 1' })
    expect(JSON.stringify(catalogs)).not.toContain('word/')
  })
  it('creates, reimports and updates a bound rich part without changing media or relationships', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'rich-test',
      operation: { op: 'create', kind: 'header', variant: 'default', model: model('Title') } })
    const stories = (created.model.attrs as Record<string, unknown>).wordStories
    expect(isWordRichStories(stories)).toBe(true)
    const imported = importWordFidelity(created.bytes)
    const reimported = (imported.attrs as Record<string, unknown>).wordStories
    expect(isWordRichStories(reimported)).toBe(true)
    expect(JSON.stringify(reimported)).toContain('wordStoryTable')
    expect(JSON.stringify(reimported)).toContain('Title')
    const updated = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'unused',
      operation: { op: 'update', kind: 'header', variant: 'default', model: model('Changed') } })
    const before = readZipParts(created.bytes), after = readZipParts(updated.bytes)
    expect(after.find(part => part.name === 'word/_rels/document.xml.rels')?.data)
      .toEqual(before.find(part => part.name === 'word/_rels/document.xml.rels')?.data)
    expect(after.find(part => part.name === 'word/document.xml')?.data)
      .toEqual(before.find(part => part.name === 'word/document.xml')?.data)
    expect(JSON.stringify(updated.model)).toContain('Changed')
    expect(() => prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'duplicate',
      operation: { op: 'create', kind: 'header', variant: 'default', model: model('Duplicate') } })).toThrow(/already exists/)
  })
  it('publishes and updates character-style runs and custom tab stops in a rich story', () => {
    const styled = (text: string) => ({ type: 'doc', content: [
      { type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } },
        content: [{ type: 'text', text, marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis' } }] }] },
      { type: 'wordStoryTable', attrs: { styleId: 'TableGrid' }, content: [{ type: 'wordStoryTableRow', content: [
        { type: 'wordStoryTableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell' }] }] }
      ] }] }
    ] })
    const bytes = source(), baseline = importWordFidelity(bytes)
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'rich-styled',
      operation: { op: 'create', kind: 'header', variant: 'default', model: styled('Title') } })
    const part = readZipParts(created.bytes).find(item => /^word\/lexicon-header-default-\d+\.xml$/.test(item.name))!
    const xml = part.data.toString('utf8')
    expect(xml).toContain('<w:rStyle w:val="Emphasis"/>')
    expect(xml).toContain('<w:tabs><w:tab w:pos="720" w:val="left"/></w:tabs>')
    expect(xml).toContain('<w:tblStyle w:val="TableGrid"/>')
    const reimported = (importWordFidelity(created.bytes).attrs as Record<string, unknown>).wordStories
    expect(JSON.stringify(reimported)).toContain('characterStyleId')
    expect(JSON.stringify(reimported)).toContain('"tabs"')
    const updated = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'unused',
      operation: { op: 'update', kind: 'header', variant: 'default', model: styled('Changed') } })
    const updatedPart = readZipParts(updated.bytes).find(item => /^word\/lexicon-header-default-\d+\.xml$/.test(item.name))!
    expect(updatedPart.data.toString('utf8')).toContain('<w:rStyle w:val="Emphasis"/>')
    expect(JSON.stringify(updated.model)).toContain('Changed')
  })
  it('publishes custom tab stops through the plain story renderer without a rich trigger', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'plain-tabs',
      operation: { op: 'create', kind: 'footer', variant: 'default', model: { type: 'doc', content: [
        { type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } },
          content: [{ type: 'text', text: 'Tabbed' }] }
      ] } } })
    const part = readZipParts(created.bytes).find(item => /^word\/lexicon-footer-default-\d+\.xml$/.test(item.name))!
    expect(part.data.toString('utf8')).toContain('<w:tabs><w:tab w:pos="720" w:val="left"/></w:tabs>')
    const reimported = (importWordFidelity(created.bytes).attrs as Record<string, unknown>).wordStories
    expect(JSON.stringify(reimported)).toContain('"tabs"')
  })
  it('routes a character-style-only story through the source-bound rich renderer', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const result = prepareRichStoryMutation({ bytes, baseline, draftId: 'styled-only',
      operation: { op: 'create', kind: 'footer', variant: 'default', model: { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'x',
          marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis' } }] }] }
      ] } } })
    expect(JSON.stringify((importWordFidelity(result.bytes).attrs as Record<string, unknown>).wordStories))
      .toContain('"characterStyleId":"Emphasis"')
  })
})
