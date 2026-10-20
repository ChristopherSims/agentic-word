import { describe, expect, it } from 'vitest'
import { importWordAnnotations, importWordCommentThreads, resolveWordRevision, removeWordCommentThreadEntry, nextRevisionSourceId } from '../../src/main/ooxml/annotations'
import { applyWordCatalogOperation } from '../../src/main/ooxml/annotation-preparation'
import { isWordAnnotations } from '../../src/shared/ooxml-annotations'
import { splitWordScriptRuns } from '../../src/main/ooxml/script-font-selection'
import { resolveThemeFont, type OoxmlTheme } from '../../src/main/ooxml/theme'
import { resolveEffectiveRunProperties } from '../../src/main/ooxml/style-resolution'
import { readStyleCatalog } from '../../src/main/ooxml/styles'
import { createBodyScriptFontPreview, createStoryScriptFontProbe, requiresSupplementalScriptFont } from '../../src/main/ooxml/body-script-font-preview'
import { assertBodyDrawingEffectsPreview } from '../../src/main/ooxml/advanced-images'
import { children, find, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import { parseDocument } from 'htmlparser2'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const doc = (body: string) => `<w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`
const ids = ['block-1', 'block-2']
const move = (tag: 'From' | 'To', id: string, range: string, value = 'Moved') =>
  `<w:move${tag}RangeStart w:id="${range}" w:name="pair"/><w:move${tag} w:id="${id}" w:author="Ann"><w:r><w:t>${value}</w:t></w:r></w:move${tag}><w:move${tag}RangeEnd w:id="${range}"/>`
const moved = doc(`<w:p>${move('From', '1', '10')}</w:p><w:p>${move('To', '2', '20')}</w:p>`)

describe('bounded property revisions and atomic moves', () => {
  it.each([
    ['run-format', 'rPr', 'rPrChange', (pr: string) => `<w:p><w:r>${pr}<w:t>Text</w:t></w:r></w:p>`],
    ['paragraph-format', 'pPr', 'pPrChange', (pr: string) => `<w:p>${pr}<w:r><w:t>Text</w:t></w:r></w:p>`],
    ['table-format', 'tblPr', 'tblPrChange', (pr: string) => `<w:tbl>${pr}<w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>`],
    ['row-format', 'trPr', 'trPrChange', (pr: string) => `<w:tbl><w:tr>${pr}<w:tc><w:p/></w:tc></w:tr></w:tbl>`],
    ['cell-format', 'tcPr', 'tcPrChange', (pr: string) => `<w:tbl><w:tr><w:tc>${pr}<w:p/></w:tc></w:tr></w:tbl>`]
  ] as const)('captures and restores exact %s property snapshots', (kind, parent, tag, wrap) => {
    const old = `<w:${parent}><w:custom xmlns:z="urn:keep" z:attribute="OLD"/></w:${parent}>`
    const source = doc(wrap(`<w:${parent}><w:custom w:val="NEW"/><w:${tag} w:id="4" w:author="Ann">${old}</w:${tag}></w:${parent}>`))
    const before = importWordAnnotations(source, null, [ids[0]])
    expect(before.revisions[0]).toMatchObject({ kind, readOnly: false })
    expect(resolveWordRevision(source, '4', 'reject')).toContain(old)
    const accepted = resolveWordRevision(source, '4', 'accept')
    expect(accepted).toContain('NEW')
    expect(accepted).not.toContain('OLD')
    expect(accepted).not.toContain(tag)
  })

  it.each(['accept', 'reject'] as const)('resolves both text-move halves atomically on %s', action => {
    const annotations = importWordAnnotations(moved, null, ids)
    expect(annotations.revisions).toMatchObject([{ kind: 'move-from', pairedSourceId: '2', readOnly: false }, { kind: 'move-to', pairedSourceId: '1', readOnly: false }])
    const snapshot = JSON.stringify(annotations)
    const result = applyWordCatalogOperation([{ name: 'word/document.xml', data: Buffer.from(moved) }], ids,
      { annotations }, { op: 'revision-resolve', id: 'revision-1', action })
    const xml = result.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml.match(/Moved/g)).toHaveLength(1)
    expect(xml).not.toContain('move')
    expect(xml).toContain(action === 'accept' ? '<w:p></w:p><w:p><w:r>' : '<w:p><w:r>')
    expect(result.receipt.resolvedRevisions).toHaveLength(2)
    expect(result.receipt.touchedBlockIds).toEqual(ids)
    expect(importWordAnnotations(xml, null, ids).revisions).toEqual([])
    expect(JSON.stringify(annotations)).toBe(snapshot)
  })

  it('preserves mismatched or multiply-owned move pairs read-only', () => {
    const mismatched = moved.replace('<w:t>Moved</w:t></w:r></w:moveTo>', '<w:t>Different</w:t></w:r></w:moveTo>')
    expect(importWordAnnotations(mismatched, null, ids).revisions.every(revision => revision.readOnly)).toBe(true)
    expect(() => resolveWordRevision(mismatched, '1', 'accept')).toThrow(/read-only/)
    const duplicate = moved.replace('</w:p></w:body>', `${move('From', '1', '30')}</w:p></w:body>`)
    expect(importWordAnnotations(duplicate, null, ids).revisions.every(revision => revision.readOnly)).toBe(true)
    expect(() => resolveWordRevision(duplicate, '1', 'accept')).toThrow(/read-only/)
  })

  it('rejects one-sided move decisions and forged pairing metadata', () => {
    const annotations = importWordAnnotations(moved, null, ids)
    annotations.revisions[0].state = 'accepted'
    expect(isWordAnnotations(annotations)).toBe(false)
    annotations.revisions[0].state = 'pending'
    annotations.revisions[0].pairedSourceId = '99'
    expect(isWordAnnotations(annotations)).toBe(false)
  })

  it('captures root section and numbering changes and keeps unprovable structural changes read-only', () => {
    const source = doc('<w:tbl><w:tr><w:trPr><w:ins w:id="1"/></w:trPr><w:tc><w:tcPr><w:cellDel w:id="2"/></w:tcPr><w:p><w:pPr><w:numPr><w:numberingChange w:id="3"/></w:numPr></w:pPr></w:p></w:tc></w:tr></w:tbl><w:sectPr><w:sectPrChange w:id="4"><w:sectPr/></w:sectPrChange></w:sectPr>')
    // The row and cell markers share one subtree with competing records, so
    // dropping their object stays preserved while keeping the object (dropping
    // only the marker) is provable in one direction; the section snapshot and
    // the numbering record are source-owned and captured as resolvable.
    expect(importWordAnnotations(source, null, [ids[0]]).revisions.map(revision =>
      [revision.kind, revision.readOnly, revision.resolvableActions ?? null])).toEqual([
      ['row-insert', false, ['accept']], ['cell-delete', false, ['reject']],
      ['numbering', false, ['accept']], ['section-format', false, null]
    ])
    expect(() => resolveWordRevision(source, '1', 'reject')).toThrow(/read-only/)
    expect(() => resolveWordRevision(source, '2', 'accept')).toThrow(/read-only/)
    expect(resolveWordRevision(source, '1', 'accept')).not.toContain('<w:ins w:id="1"')
    // A numbering revision keeps the new numbering; the previous numbering is
    // recorded only as a display label and is never guessed.
    expect(resolveWordRevision(source, '3', 'accept')).not.toContain('numberingChange')
    expect(() => resolveWordRevision(source, '3', 'reject')).toThrow(/display label/)
    expect(nextRevisionSourceId(doc('<w:p/><w:sectPr><w:sectPrChange w:id="0"><w:sectPr/></w:sectPrChange></w:sectPr>'))).toBe('1')
  })

  it('restores exact root section property snapshots', () => {
    const old = '<w:sectPr><w:pgSz w:w="100" w:h="200"/></w:sectPr>'
    const source = doc(`<w:p/><w:sectPr><w:pgSz w:w="300" w:h="400"/><w:sectPrChange w:id="4" w:author="Ann">${old}</w:sectPrChange></w:sectPr>`)
    expect(importWordAnnotations(source, null, [ids[0]]).revisions[0]).toMatchObject({ kind: 'section-format', readOnly: false })
    expect(resolveWordRevision(source, '4', 'reject')).toContain('w:w="100"')
    const accepted = resolveWordRevision(source, '4', 'accept')
    expect(accepted).toContain('w:w="300"')
    expect(accepted).not.toContain('sectPrChange')
    expect(importWordAnnotations(accepted, null, [ids[0]]).revisions).toEqual([])
  })

  it('never resolves a nested historical snapshot or competing property changes', () => {
    const source = doc('<w:p><w:r><w:rPr><w:rPrChange w:id="1"><w:rPr><w:rPrChange w:id="2"><w:rPr/></w:rPrChange></w:rPr></w:rPrChange></w:rPr><w:t>A</w:t></w:r></w:p>')
    expect(importWordAnnotations(source, null, [ids[0]]).revisions.every(revision => revision.readOnly)).toBe(true)
    expect(() => resolveWordRevision(source, '2', 'reject')).toThrow(/snapshot/)
    const carrier = doc('<w:p><w:pPr><w:sectPr/><w:pPrChange w:id="3"><w:pPr/></w:pPrChange></w:pPr></w:p>')
    expect(importWordAnnotations(carrier, null, [ids[0]]).revisions[0].readOnly).toBe(true)
    expect(() => resolveWordRevision(carrier, '3', 'reject')).toThrow(/snapshot/)
  })
})

describe('trusted nested reply linkage', () => {
  const comments = `<w:comments xmlns:w="${W}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">${['AABBCC01', 'AABBCC02', 'AABBCC03'].map((id, index) => `<w:comment w:id="${index}"><w:p w14:paraId="${id}"><w:r><w:t>Text</w:t></w:r></w:p></w:comment>`).join('')}</w:comments>`
  const extended = '<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:commentEx w15:paraId="AABBCC01"/><w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/><w15:commentEx w15:paraId="AABBCC03" w15:paraIdParent="AABBCC02"/><!--keep--></w15:commentsEx>'
  it('captures replies to replies and deletes only proven leaf metadata', () => {
    expect(importWordCommentThreads(comments, extended).get('2')?.paraIdParent).toBe('AABBCC02')
    expect(removeWordCommentThreadEntry(extended, 'AABBCC03')).toBe(extended.replace('<w15:commentEx w15:paraId="AABBCC03" w15:paraIdParent="AABBCC02"/>', ''))
    expect(() => removeWordCommentThreadEntry(extended, 'AABBCC01')).toThrow(/leaf/)
    const xml = doc('<w:p><w:r><w:t>Body</w:t></w:r></w:p>')
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(xml) },
      { name: 'word/comments.xml', data: Buffer.from(comments) },
      { name: 'word/commentsExtended.xml', data: Buffer.from(extended) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="comments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/><Relationship Id="extended" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>') }
    ]
    const annotations = importWordAnnotations(xml, comments, [ids[0]], extended)
    const result = applyWordCatalogOperation(parts, [ids[0]], { annotations }, { op: 'comment-delete', id: 'comment-2' })
    const changedComments = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    const changedExtended = result.parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString()
    expect(changedExtended).not.toContain('AABBCC03')
    expect(importWordCommentThreads(changedComments, changedExtended).size).toBe(2)
    expect(() => applyWordCatalogOperation(parts, [ids[0]], { annotations }, { op: 'comment-delete', id: 'comment-0' })).toThrow(/leaf|anchors/)
  })
  it('does not grant thread authority to cycles or dangling parents', () => {
    const cycle = extended.replace('w15:paraId="AABBCC01"', 'w15:paraId="AABBCC01" w15:paraIdParent="AABBCC03"')
    expect(importWordCommentThreads(comments, cycle).size).toBe(0)
    const dangling = extended.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="DEADBEEF"')
    expect(importWordCommentThreads(comments, dangling).size).toBe(1)
  })
})

describe('source script-font selection', () => {
  const theme: OoxmlTheme = { partName: 'word/theme/theme1.xml', colors: {}, fonts: {
    major: { latin: 'Latin', cs: 'Complex', ea: 'East', supplemental: { Arab: 'Arabic', Hans: 'Simplified', Hant: 'Traditional' } }
  } }
  it('segments exact text, selects regional Han and distinguishes ASCII from high ANSI', () => {
    const text = 'Abcé 中文 العربية'
    const segments = splitWordScriptRuns(text, 'zh-TW')
    expect(segments.map(segment => segment.text).join('')).toBe(text)
    expect(segments.map(segment => segment.script)).toEqual(['Latn', 'Latn', 'Latn', 'Hant', 'Arab'])
    expect(splitWordScriptRuns('中文', 'zh-CN')[0].script).toBe('Hans')
    expect(resolveThemeFont(theme, 'majorBidi', 'Arab')).toBe('Arabic')
    expect(() => resolveThemeFont(theme, 'majorEastAsia', 'Hani')).toThrow(/ambiguous|language/i)
    expect(() => splitWordScriptRuns('𐎀')).toThrow(/Unmodeled/)
  })
  it('uses direct slots and complex typography independently of property child order', () => {
    const parts = [
      { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Ascii" w:hAnsi="Ansi" w:cs="ArabicDirect"/><w:szCs w:val="30"/><w:sz w:val="20"/><w:bCs w:val="0"/><w:b/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`) }
    ]
    const catalog = readStyleCatalog(parts)!
    expect(resolveEffectiveRunProperties(parts, { catalog, theme, script: 'Arab' })).toMatchObject({ fontFamily: 'ArabicDirect', fontSize: 30, bold: false })
    expect(resolveEffectiveRunProperties(parts, { catalog, theme, script: 'Latn', ascii: false }).fontFamily).toBe('Ansi')
    expect(resolveEffectiveRunProperties(parts, { catalog, theme, script: 'Latn', ascii: true }).fontFamily).toBe('Ascii')
  })
  it('projects source-owned body scripts without changing text or trusting supplied HTML fonts', () => {
    const xml = doc('<w:p><w:r><w:t>A中文</w:t></w:r></w:p>')
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(xml) },
      { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="majorAscii" w:eastAsiaTheme="majorEastAsia"/><w:lang w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="theme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>') },
      { name: 'word/theme/theme1.xml', data: Buffer.from('<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:fontScheme name="Fonts"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/><a:font script="Hans" typeface="SimSun"/></a:majorFont></a:fontScheme></a:themeElements></a:theme>') }
    ]
    const source = find(parseXml(xml).children[0], 'w:p')[0]
    const render = (html: string) => parseDocument(html, { withStartIndices: true, withEndIndices: true }).children[0] as XmlNode
    const project = createBodyScriptFontPreview(parts)
    const html = '<p><strong>A中文</strong></p>'
    const edits = project(source, render(html), null)
    expect(edits.map(edit => edit.value).join('')).toContain('Arial')
    expect(edits.map(edit => edit.value).join('')).toContain('SimSun')
    expect(() => project(source, render('<p>Forged</p>'), null)).toThrow(/correspondence/)
    expect(children(source).length).toBe(1)
  })
  it('refuses unknown effects and unmodeled inline effects rather than omitting them in print', () => {
    const drawing = (effect: string, anchor = 'anchor') => `<wp:${anchor} xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:effectLst>${effect}</a:effectLst></wp:${anchor}>`
    const glow = '<a:glow rad="9525"><a:srgbClr val="FF0000"/></a:glow>'
    expect(() => assertBodyDrawingEffectsPreview(parseXml(drawing(glow)).children[0])).not.toThrow()
    expect(() => assertBodyDrawingEffectsPreview(parseXml(drawing('<a:reflection/>')).children[0])).toThrow(/preserved/)
    expect(() => assertBodyDrawingEffectsPreview(parseXml(drawing(glow, 'inline')).children[0])).toThrow(/preserved/)
    expect(() => assertBodyDrawingEffectsPreview(parseXml(drawing('').replace('<a:effectLst></a:effectLst>', '<a:effectRef idx="2"/>')).children[0])).toThrow(/preserved/)
  })

  it('probes any captured story for exact script spans and supplemental-font need', () => {
    const parts = [
      { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="majorAscii" w:hAnsiTheme="majorHAnsi" w:csTheme="majorBidi"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="theme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>') },
      { name: 'word/theme/theme1.xml', data: Buffer.from('<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:fontScheme name="Fonts">' +
        '<a:majorFont><a:latin typeface="LatinTheme"/><a:ea typeface=""/><a:cs typeface=""/><a:font script="Arab" typeface="ArabicTheme"/></a:majorFont>' +
        '<a:minorFont><a:latin typeface="LatinTheme"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
        '</a:fontScheme></a:themeElements></a:theme>') }
    ]
    const run = (text: string) => `<w:ftr xmlns:w="${W}"><w:p><w:r><w:rPr>` +
      `<w:rFonts w:asciiTheme="majorAscii" w:hAnsiTheme="majorHAnsi" w:csTheme="majorBidi"/></w:rPr>` +
      `<w:t>${text}</w:t></w:r></w:p></w:ftr>`
    const probe = createStoryScriptFontProbe(parts)
    const arabic = probe(run('مرحبا'))
    expect(arabic.base).toBe('LatinTheme')
    expect(arabic.spans).toEqual([{ text: 'مرحبا', script: 'Arab', fontFamily: 'ArabicTheme' }])
    expect(requiresSupplementalScriptFont(parts, run('مرحبا'))).toBe(true)
    // Greek stays on the base typeface, so the note does not need source-owned typography.
    const greek = probe(run('Αθήνα'))
    expect(greek.spans).toEqual([{ text: 'Αθήνα', script: 'Grek', fontFamily: 'LatinTheme' }])
    expect(requiresSupplementalScriptFont(parts, run('Αθήνα'))).toBe(false)
    // Character styles still require positional resolution instead of guessing.
    const styled = `<w:ftr xmlns:w="${W}"><w:p><w:r><w:rPr><w:rStyle w:val="Strong"/></w:rPr><w:t>Text</w:t></w:r></w:p></w:ftr>`
    expect(() => probe(styled)).toThrow(/positional resolution/)
    expect(() => probe(undefined as unknown as string)).toThrow(/script-font probe/)
  })
})
