import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { applyObjectSidePartUpdates, type ObjectSidePartUpdate } from '../../src/main/ooxml/inline-objects'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import { children, namespace, parseXml, type XmlNode } from '../../src/main/ooxml/xml'

const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const CHART = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'
const relsName = 'word/_rels/document.xml.rels'
const part = (name: string, xml: string): OoxmlZipPart => ({ name, data: Buffer.from(xml) })
const packageParts = (): OoxmlZipPart[] => [
  part('[Content_Types].xml', `<Types xmlns="${TYPES}"/>`),
  part(relsName, `<Relationships xmlns="${RELS}"/>`)
]
const authored = (index = 1): ObjectSidePartUpdate => ({
  partName: `word/charts/chart${index}.xml`,
  previousChecksum: null,
  data: Buffer.from('<chart/>'),
  relationship: {
    relationshipsPart: relsName, id: `rId${index}`,
    type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
    target: `charts/chart${index}.xml`
  },
  contentType: CHART
})
const snapshot = (parts: OoxmlZipPart[]) => parts.map(entry => [entry.name, entry.data.toString('hex')])
const checksum = (data: Buffer) => 'sha256:' + createHash('sha256').update(data).digest('hex')
const attr = (node: XmlNode, key: string) => 'attribs' in node ? node.attribs[key] : undefined

describe('inline object side-part publication', () => {
  it('creates multiple chart parts with their owner relationships and content types', () => {
    const parts = packageParts()
    applyObjectSidePartUpdates(parts, [authored(1), authored(2)])
    expect(parts.map(entry => entry.name)).toContain('word/charts/chart2.xml')
    const relationships = parseXml(parts.find(entry => entry.name === relsName)!.data.toString())
    const root = children(relationships).find(node => node.type === 'tag')!
    expect(children(root).map(node => attr(node, 'Id'))).toEqual(['rId1', 'rId2'])
    const types = parseXml(parts[0].data.toString())
    const typesRoot = children(types).find(node => node.type === 'tag')!
    expect(children(typesRoot).map(node => attr(node, 'PartName')))
      .toEqual(['/word/charts/chart1.xml', '/word/charts/chart2.xml'])
  })

  it('creates a missing owner relationships part', () => {
    const parts = packageParts().slice(0, 1)
    applyObjectSidePartUpdates(parts, [authored()])
    expect(parts.find(entry => entry.name === relsName)?.data.toString()).toContain('Id="rId1"')
  })

  it('does not mistake an unrelated element for a content-type override', () => {
    const parts = packageParts()
    parts[0].data = Buffer.from(`<Types xmlns="${TYPES}"><Other xmlns="urn:other" ` +
      `PartName="/word/charts/chart1.xml" ContentType="${CHART}"/></Types>`)
    applyObjectSidePartUpdates(parts, [authored()])
    expect(parts[0].data.toString()).toContain(`<Override PartName="/word/charts/chart1.xml" ContentType="${CHART}"/>`)
  })

  it('preserves prefixed package namespaces and recognizes single-quoted overrides', () => {
    const parts = [
      part('[Content_Types].xml', `<ct:Types xmlns:ct="${TYPES}"><ct:Override ` +
        `PartName='/word/charts/chart1.xml' ContentType='${CHART}'/></ct:Types>`),
      part(relsName, `<p:Relationships xmlns:p="${RELS}"/>`)
    ]
    applyObjectSidePartUpdates(parts, [authored()])
    expect(parts[0].data.toString().match(/ct:Override/g)).toHaveLength(1)
    const root = children(parseXml(parts[1].data.toString()))[0]
    const relationship = children(root)[0]
    expect('name' in relationship ? relationship.name : '').toBe('p:Relationship')
    expect(namespace(relationship, 'p')).toBe(RELS)
  })

  it('rejects a duplicate relationship ID even when XML-escaped', () => {
    const parts = packageParts()
    parts[1].data = Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id='rId&#49;' Type='other' Target='other.xml'/></Relationships>`)
    const before = snapshot(parts)
    expect(() => applyObjectSidePartUpdates(parts, [authored()])).toThrow(/identifier already exists/)
    expect(snapshot(parts)).toEqual(before)
  })

  it('does not mutate earlier parts when a later checksum fails', () => {
    const parts = packageParts()
    parts.push(part('word/charts/chart9.xml', '<original/>'))
    const before = snapshot(parts)
    const originalData = parts[2].data
    expect(() => applyObjectSidePartUpdates(parts, [
      { partName: parts[2].name, previousChecksum: checksum(originalData), data: Buffer.from('<edited/>') },
      authored(),
      { partName: parts[2].name, previousChecksum: 'stale', data: Buffer.from('<wrong/>') }
    ])).toThrow(/drifted/)
    expect(snapshot(parts)).toEqual(before)
    expect(parts[2].data).toBe(originalData)
  })

  it.each(['missing', 'duplicate', 'conflicting', 'wrong namespace'])('refuses %s content-type metadata atomically', mode => {
    const parts = packageParts()
    if (mode === 'missing') parts.shift()
    if (mode === 'duplicate') parts.push({ ...parts[0] })
    if (mode === 'conflicting') {
      parts[0].data = Buffer.from(`<Types xmlns="${TYPES}">` +
        `<Override PartName="/word/charts/chart1.xml" ContentType="wrong"/></Types>`)
    }
    if (mode === 'wrong namespace') parts[0].data = Buffer.from('<Types xmlns="wrong"/>')
    const before = snapshot(parts)
    expect(() => applyObjectSidePartUpdates(parts, [authored()])).toThrow()
    expect(snapshot(parts)).toEqual(before)
  })

  it.each(['duplicate ID', 'duplicate part', 'duplicate owner'])('refuses %s in a batch without partial publication', mode => {
    const parts = packageParts()
    const first = authored()
    const second = authored(2)
    if (mode === 'duplicate ID') second.relationship!.id = first.relationship!.id
    if (mode === 'duplicate part') second.partName = first.partName
    if (mode === 'duplicate owner') parts.push({ ...parts[1] })
    const before = snapshot(parts)
    expect(() => applyObjectSidePartUpdates(parts, [first, second])).toThrow()
    expect(snapshot(parts)).toEqual(before)
  })

  it.each(['../chart.xml', '/word/chart.xml', 'word//chart.xml', 'word/./chart.xml', 'word\\chart.xml'])(
    'refuses invalid part name %s', partName => {
      const parts = packageParts()
      const before = snapshot(parts)
      expect(() => applyObjectSidePartUpdates(parts, [{ ...authored(), partName }])).toThrow(/name is invalid/)
      expect(snapshot(parts)).toEqual(before)
    }
  )

  it('refuses a relationship pointing elsewhere and new parts without registration metadata', () => {
    for (const update of [
      { ...authored(), relationship: { ...authored().relationship!, target: 'charts/other.xml' } },
      { ...authored(), relationship: undefined },
      { ...authored(), contentType: undefined }
    ]) {
      const parts = packageParts()
      const before = snapshot(parts)
      expect(() => applyObjectSidePartUpdates(parts, [update])).toThrow()
      expect(snapshot(parts)).toEqual(before)
    }
  })

  it('updates an existing checksum-bound part without replacing the part object', () => {
    const parts = [part('word/charts/chart1.xml', '<original/>')]
    const original = parts[0]
    applyObjectSidePartUpdates(parts, [{
      partName: original.name, previousChecksum: checksum(original.data), data: Buffer.from('<edited/>')
    }])
    expect(parts[0]).toBe(original)
    expect(original.data.toString()).toBe('<edited/>')
  })
})
