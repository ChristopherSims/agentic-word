import { describe, expect, it } from 'vitest'
import AdmZip from 'adm-zip'
import { exportDocx } from '../../src/main/docx-export'
import {
  analyzeDocxPackage, mergeDocxPreservingPackage, OoxmlPreservationError
} from '../../src/main/ooxml-preservation'

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const R_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
const BMP = Buffer.from('Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA////AA==', 'base64')

interface FixtureOptions {
  bodyContent?: string
  sectPr?: string
  stylesXml?: string
  numberingXml?: string
  extraParts?: { name: string; data: Buffer | string }[]
  extraRels?: string
  extraContentTypes?: string
}

/** Build a minimal but realistic original Word package. */
function makeOriginalDocx(options: FixtureOptions = {}): Buffer {
  const sectPr = options.sectPr ?? '<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000"/></w:sectPr>'
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS} ${R_NS}><w:body>${options.bodyContent ?? '<w:p><w:r><w:t>Original first paragraph</w:t></w:r></w:p>'}${sectPr}</w:body></w:document>`
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>${options.extraRels ?? ''}</Relationships>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>${options.extraContentTypes ?? ''}</Types>`
  const stylesXml = options.stylesXml ?? `<w:styles ${W_NS}><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`
  const zip = new AdmZip(undefined, { noSort: true })
  const add = (name: string, data: string | Buffer) => zip.addFile(name, typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
  add('[Content_Types].xml', contentTypes)
  add('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  add('word/document.xml', documentXml)
  add('word/_rels/document.xml.rels', relsXml)
  add('word/styles.xml', stylesXml)
  add('word/header1.xml', `<w:hdr ${W_NS} ${R_NS}><w:p><w:r><w:t>CONFIDENTIAL HEADER</w:t></w:r></w:p></w:hdr>`)
  add('word/media/logo.png', PNG)
  add('docProps/core.xml', '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Quarterly</dc:title></cp:coreProperties>')
  add('customXml/item1.xml', '<invoice xmlns="https://example.com/x"><id>42</id></invoice>')
  if (options.numberingXml) add('word/numbering.xml', options.numberingXml)
  for (const part of options.extraParts ?? []) add(part.name, part.data)
  return zip.toBuffer()
}

const partNames = (bytes: Buffer): string[] => new AdmZip(bytes).getEntries().filter((e: { isDirectory: boolean }) => !e.isDirectory).map((e: { entryName: string }) => e.entryName)
const readPart = (bytes: Buffer, name: string): string => new AdmZip(bytes).readAsText(name)
const readPartBytes = (bytes: Buffer, name: string): Buffer => new AdmZip(bytes).getEntry(name)!.getData()

describe('analyzeDocxPackage', () => {
  it('reports features, digests and mergeability for a typical document', () => {
    const bytes = makeOriginalDocx()
    const analysis = analyzeDocxPackage(bytes)
    expect(analysis.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(analysis.partCount).toBe(9)
    expect(analysis.features.headersFooters).toBe(true)
    expect(analysis.features.images).toBe(true)
    expect(analysis.features.customXml).toBe(true)
    expect(analysis.features.trackedChanges).toBe(false)
    expect(analysis.mergeable).toBe(true)
    expect(analysis.blockers).toEqual([])
    expect(analysis.parts.find((p) => p.name === 'word/header1.xml')?.bytes).toBeGreaterThan(0)
  })

  it('flags tracked changes, comments and fields as merge blockers', () => {
    const tracked = analyzeDocxPackage(makeOriginalDocx({ bodyContent: '<w:p><w:ins w:id="1" w:author="a" w:date="2024-01-01"><w:r><w:t>added</w:t></w:r></w:ins></w:p>' }))
    expect(tracked.mergeable).toBe(false)
    expect(tracked.blockers.join('; ')).toMatch(/tracked changes/)
    const commented = analyzeDocxPackage(makeOriginalDocx({ bodyContent: '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>x</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>' }))
    expect(commented.mergeable).toBe(false)
    expect(commented.blockers.join('; ')).toMatch(/comment/)
    const fields = analyzeDocxPackage(makeOriginalDocx({ bodyContent: '<w:p><w:fldSimple w:instr=" TOC "><w:r><w:t>t</w:t></w:r></w:fldSimple></w:p>' }))
    expect(fields.mergeable).toBe(false)
    const multi = analyzeDocxPackage(makeOriginalDocx({ bodyContent: '<w:p><w:pPr><w:sectPr><w:pgSz w:w="1" w:h="1"/></w:sectPr></w:pPr></w:p>' }))
    expect(multi.mergeable).toBe(false)
    expect(multi.blockers.join('; ')).toMatch(/section/)
  })

  it('rejects non-ZIP and non-Word input', () => {
    expect(() => analyzeDocxPackage(Buffer.from('this is not a zip'))).toThrow(OoxmlPreservationError)
    const zip = new AdmZip()
    zip.addFile('readme.txt', Buffer.from('hello'))
    expect(() => analyzeDocxPackage(zip.toBuffer())).toThrow(OoxmlPreservationError)
  })

  it('rejects packages with unsafe entry names', () => {
    // adm-zip normalizes names on write, so patch a valid archive's bytes instead.
    const zip = new AdmZip()
    zip.addFile('xxxevil.xml', Buffer.from('<x/>'))
    const bytes = zip.toBuffer()
    const evil = Buffer.from('../evil.xml') // same length, so offsets stay valid
    const patched: number[] = []
    for (let i = 0; i <= bytes.length - evil.length; i++) {
      if (bytes.subarray(i, i + evil.length).equals(Buffer.from('xxxevil.xml'))) patched.push(i)
    }
    expect(patched.length).toBe(2) // local header + central directory
    for (const offset of patched) evil.copy(bytes, offset)
    expect(() => analyzeDocxPackage(bytes)).toThrow(/Unsafe part name/)
  })
})

// Legacy coverage: `mergeDocxPreservingPackage` is the HTML round-trip era
// merge with no production caller. Native publication compiles captured DOCX
// content through the source-bound WordprocessingML compiler instead; these
// tests pin the retained legacy contract only.
describe('mergeDocxPreservingPackage (legacy HTML round-trip merge)', () => {
  it('replaces the body and preserves every unsupported part byte-for-byte', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<p>Edited <strong>bold</strong> text</p>')
    const result = mergeDocxPreservingPackage(original, exported)

    expect(readPart(result.bytes, 'word/header1.xml')).toContain('CONFIDENTIAL HEADER')
    expect(readPartBytes(result.bytes, 'word/media/logo.png').equals(PNG)).toBe(true)
    expect(readPart(result.bytes, 'customXml/item1.xml')).toContain('<id>42</id>')
    expect(readPart(result.bytes, 'docProps/core.xml')).toContain('Quarterly')

    const document = readPart(result.bytes, 'word/document.xml')
    expect(document).toContain('Edited ')
    expect(document).toContain('<w:b/>')
    expect(document).not.toContain('Original first paragraph')
    // Original section properties (page layout + header reference) survive verbatim.
    expect(document).toContain('<w:headerReference w:type="default" r:id="rId2"/>')
    expect(document).toContain('<w:pgMar w:top="1000"')

    expect(result.preservedParts).toContain('word/header1.xml')
    expect(result.preservedParts).toContain('word/media/logo.png')
    expect(result.preservedParts).toContain('customXml/item1.xml')
    expect(result.replacedParts).toEqual(['word/document.xml'])
  })

  it('merges hyperlinks by appending external relationships to the original rels', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<p>See <a href="https://example.com/docs">the docs</a></p>')
    const result = mergeDocxPreservingPackage(original, exported)
    const rels = readPart(result.bytes, 'word/_rels/document.xml.rels')
    expect(rels).toContain('Target="https://example.com/docs"')
    expect(rels).toContain('TargetMode="External"')
    const match = /<Relationship Id="([^"]+)"[^>]*Target="https:\/\/example\.com\/docs"/.exec(rels)!
    const document = readPart(result.bytes, 'word/document.xml')
    expect(document).toContain(`r:id="${match[1]}"`)
    // Original relationships are untouched.
    expect(rels).toContain('Target="header1.xml"')
  })

  it('copies new images into the package with fresh relationships and content types', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx(`<p><img src="data:image/bmp;base64,${BMP.toString('base64')}" width="2" height="2"></p>`)
    const result = mergeDocxPreservingPackage(original, exported)
    const media = partNames(result.bytes).filter((name) => name.startsWith('word/media/'))
    expect(media.length).toBe(2) // original logo.png + merged bmp
    const bmpName = media.find((name) => name.endsWith('.bmp'))!
    expect(readPartBytes(result.bytes, bmpName).equals(BMP)).toBe(true)
    const rels = readPart(result.bytes, 'word/_rels/document.xml.rels')
    const rel = new RegExp(`<Relationship Id="([^"]+)"[^>]*Target="${bmpName.replace('word/', '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).exec(rels)!
    expect(readPart(result.bytes, 'word/document.xml')).toContain(`r:embed="${rel[1]}"`)
    expect(readPart(result.bytes, '[Content_Types].xml')).toMatch(/Extension="bmp" ContentType="image\/bmp"/)
  })

  it('merges list numbering into an original numbering part with remapped ids', async () => {
    const originalNumbering = `<w:numbering ${W_NS}><w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="9"><w:abstractNumId w:val="7"/></w:num></w:numbering>`
    const original = makeOriginalDocx({
      numberingXml: originalNumbering,
      extraContentTypes: '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>',
      extraRels: '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
    })
    const exported = await exportDocx('<ol><li><p>first</p></li></ol><ul><li><p>second</p></li></ul>')
    const result = mergeDocxPreservingPackage(original, exported)
    const numbering = readPart(result.bytes, 'word/numbering.xml')
    // Original definitions survive.
    expect(numbering).toContain('w:abstractNumId="7"')
    expect(numbering).toContain('w:numId="9"')
    // Exported definitions are appended with ids that cannot collide.
    const document = readPart(result.bytes, 'word/document.xml')
    const usedIds = [...document.matchAll(/<w:numId w:val="(\d+)"/g)].map((m) => m[1])
    expect(usedIds.length).toBe(2)
    for (const id of usedIds) {
      expect(Number(id)).toBeGreaterThan(9)
      expect(numbering).toContain(`w:numId="${id}"`)
    }
    expect(result.updatedParts).toContain('word/numbering.xml')
  })

  it('adds a numbering part when the original package has none', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<ul><li><p>bullet</p></li></ul>')
    const result = mergeDocxPreservingPackage(original, exported)
    expect(readPart(result.bytes, 'word/numbering.xml')).toContain('<w:abstractNum')
    expect(readPart(result.bytes, 'word/_rels/document.xml.rels')).toContain('relationships/numbering')
    expect(readPart(result.bytes, '[Content_Types].xml')).toContain('numbering+xml')
    expect(result.addedParts).toContain('word/numbering.xml')
    const document = readPart(result.bytes, 'word/document.xml')
    const numId = /<w:numId w:val="(\d+)"/.exec(document)![1]
    expect(readPart(result.bytes, 'word/numbering.xml')).toContain(`w:numId="${numId}"`)
  })

  it('adds a footnotes part when the edited content has footnotes', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<p>Text<footnote-reference id="f1" number="1" content="note body"></footnote-reference></p>')
    const result = mergeDocxPreservingPackage(original, exported)
    expect(readPart(result.bytes, 'word/footnotes.xml')).toContain('note body')
    expect(readPart(result.bytes, 'word/_rels/document.xml.rels')).toContain('relationships/footnotes')
    expect(readPart(result.bytes, '[Content_Types].xml')).toContain('footnotes+xml')
    expect(result.addedParts).toContain('word/footnotes.xml')
    expect(readPart(result.bytes, 'word/document.xml')).toContain('<w:footnoteReference')
  })

  it('warns when the edited content references styles the original does not define', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<h1>Title</h1>')
    const result = mergeDocxPreservingPackage(original, exported)
    expect(result.warnings.join('\n')).toMatch(/Heading1/)
  })

  it('refuses to merge packages with tracked changes, comments, controls, fields, bookmarks, math, signatures', async () => {
    const exported = await exportDocx('<p>edit</p>')
    const cases: [string, FixtureOptions, RegExp][] = [
      ['tracked changes', { bodyContent: '<w:p><w:del w:id="1" w:author="a" w:date="d"><w:r><w:delText>old</w:delText></w:r></w:del></w:p>' }, /tracked changes/],
      ['comments', { bodyContent: '<w:p><w:r><w:commentReference w:id="0"/></w:r></w:p>' }, /comment/],
      ['content controls', { bodyContent: '<w:sdt><w:sdtContent><w:p><w:r><w:t>x</w:t></w:r></w:p></w:sdtContent></w:sdt>' }, /content controls/],
      ['fields', { bodyContent: '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:p>' }, /fields/],
      ['bookmarks', { bodyContent: '<w:p><w:bookmarkStart w:id="0" w:name="b"/><w:r><w:t>x</w:t></w:r></w:p>' }, /bookmarks/],
      ['math', { bodyContent: '<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath></w:p>' }, /equations/],
      ['text boxes', { bodyContent: '<w:p><w:r><w:txbxContent><w:p/></w:txbxContent></w:r></w:p>' }, /text boxes/],
      ['endnotes', { bodyContent: '<w:p><w:r><w:endnoteReference w:id="2"/></w:r></w:p>' }, /endnote/],
      ['alt chunks', { bodyContent: '<w:altChunk r:id="rId9"/>' }, /altChunk|chunks/],
      ['signatures', { extraParts: [{ name: '_xmlsignatures/sig1.xml', data: '<Signature/>' }] }, /signed/]
    ]
    for (const [, options, pattern] of cases) {
      const original = makeOriginalDocx(options)
      try {
        mergeDocxPreservingPackage(original, exported)
        expect.unreachable(`expected merge to be blocked for ${pattern}`)
      } catch (error) {
        expect(error).toBeInstanceOf(OoxmlPreservationError)
        const preservation = error as OoxmlPreservationError
        expect(preservation.code).toBe('merge-blocked')
        expect(preservation.blockers.join('; ')).toMatch(pattern)
        expect(preservation.message).toMatch(/cannot be safely merged/)
      }
    }
  })

  it('refuses when the exported package references missing relationships', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<p><a href="https://example.com">link</a></p>')
    const zip = new AdmZip(exported)
    // Corrupt the export: point the body at a relationship id that does not exist.
    const document = zip.readAsText('word/document.xml').replace(/r:id="[^"]+"/, 'r:id="rIdDoesNotExist"')
    zip.updateFile('word/document.xml', Buffer.from(document))
    expect(() => mergeDocxPreservingPackage(original, zip.toBuffer())).toThrow(/relationship rIdDoesNotExist/)
  })

  it('refuses non-ZIP input on either side', async () => {
    const original = makeOriginalDocx()
    const exported = await exportDocx('<p>edit</p>')
    expect(() => mergeDocxPreservingPackage(Buffer.from('junk'), exported)).toThrow(OoxmlPreservationError)
    expect(() => mergeDocxPreservingPackage(original, Buffer.from('junk'))).toThrow(OoxmlPreservationError)
  })

  it('round-trips: merged output can be analyzed and merged again', async () => {
    const original = makeOriginalDocx()
    const first = mergeDocxPreservingPackage(original, await exportDocx('<p>Revision one</p>'))
    const analysis = analyzeDocxPackage(first.bytes)
    expect(analysis.mergeable).toBe(true)
    const second = mergeDocxPreservingPackage(first.bytes, await exportDocx('<p>Revision two</p>'))
    expect(readPart(second.bytes, 'word/document.xml')).toContain('Revision two')
    expect(readPart(second.bytes, 'word/header1.xml')).toContain('CONFIDENTIAL HEADER')
  })
})
