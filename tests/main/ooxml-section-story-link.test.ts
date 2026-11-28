import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { prepareRichStoryMutation } from '../../src/main/ooxml/rich-story-integration'
import { effectiveStorySlots, type WordSections } from '../../src/shared/ooxml-sections'
import { isWordRichStoryOperation, type WordRichStoryOperation } from '../../src/shared/word-story-rich-request'
import { isBlankWordStoryModel, type WordStories } from '../../src/shared/word-stories'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P = 'http://schemas.openxmlformats.org/package/2006/relationships'
function fixture(kind = 'header', variant = 'default', opaque = false, strict = false, titlePage = true) {
  const w = strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : W
  const r = strict ? 'http://purl.oclc.org/ooxml/officeDocument/relationships' : R
  const root = kind === 'header' ? 'hdr' : 'ftr'
  const sect = (id?: string) => `<w:sectPr>${id ? `<w:${kind}Reference w:type="${variant}" r:id="${id}"/>` : ''}` +
    '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
    (titlePage ? '<w:titlePg/>' : '') + '<w:pgNumType w:start="4"/><w:docGrid w:linePitch="360"/></w:sectPr>'
  const header = (text: string) => `<a:${root} xmlns:a="${w}" xmlns:x="urn:opaque">` +
    (opaque ? '<x:opaque x:preserve="yes"/>' : `<a:p><a:r><a:rPr><a:b/></a:rPr><a:t>${text}</a:t></a:r></a:p>`) + `</a:${root}>`
  return writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      [1, 2].map(n => `<Override PartName="/word/${kind}${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/>`).join('') + '</Types>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${w}" xmlns:r="${r}"><w:body>` +
      ['h1', undefined, undefined].map((id, index) =>
        `<w:p><w:pPr>${sect(id)}</w:pPr><w:r><w:t>Body ${index}</w:t></w:r></w:p>`).join('') +
      `<w:p><w:r><w:t>Body 3</w:t></w:r></w:p>${sect('h2')}</w:body></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${P}">` +
      [1, 2].map(n => `<Relationship Id="h${n}" Type="${r}/${kind}" Target="${kind}${n}.xml"/>`).join('') + '</Relationships>') },
    ...[1, 2].map(n => ({ name: `word/${kind}${n}.xml`, data: Buffer.from(header(n === 1 ? 'Original' : 'Boundary')) })),
    { name: `word/_rels/${kind}1.xml.rels`, data: Buffer.from(`<Relationships xmlns="${P}">${opaque ?
      '<Relationship Id="opaque1" Type="urn:kept" Target="media/opaque.bin"/>' : ''}</Relationships>`) },
    { name: 'word/media/opaque.bin', data: Buffer.from('Opaque shared asset') },
    { name: 'customXml/item1.xml', data: Buffer.from('<kept>Original</kept>') }
  ])
}
const sections = (model: Record<string, unknown>) => (model.attrs as any).wordSections as WordSections
const stories = (model: Record<string, unknown>) => (model.attrs as any).wordStories as WordStories
const target = (model: Record<string, unknown>, index: number) => effectiveStorySlots(sections(model), index)[0]?.target
const slotTarget = (model: Record<string, unknown>, index: number, kind: string, variant = 'default') =>
  effectiveStorySlots(sections(model), index).find(slot => slot.kind === kind && slot.variant === variant)?.target
function mutate(bytes: Buffer, baseline: Record<string, unknown>, operation: WordRichStoryOperation) {
  return prepareRichStoryMutation({ bytes, baseline, operation, draftId: 'section-story' })
}

describe('section-specific story link and unlink', () => {
  it.each(['header', 'footer'] as const)('clones %s and its local relationships exactly, preserving downstream inheritance and the next boundary', kind => {
    const bytes = fixture(kind), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'unlink', kind, variant: 'default', section: 1 })
    const cloned = target(result.model, 1)!
    expect(cloned).not.toBe(`word/${kind}1.xml`)
    expect(target(result.model, 0)).toBe(`word/${kind}1.xml`)
    expect(target(result.model, 2)).toBe(cloned)
    expect(target(result.model, 3)).toBe(`word/${kind}2.xml`)
    const before = readZipParts(bytes), after = readZipParts(result.bytes)
    expect(after.find(part => part.name === cloned)?.data).toEqual(before.find(part => part.name === `word/${kind}1.xml`)?.data)
    expect(after.find(part => part.name === `word/_rels/${cloned.slice(5)}.rels`)?.data)
      .toEqual(before.find(part => part.name === `word/_rels/${kind}1.xml.rels`)?.data)
    for (const part of before.filter(part => !['word/document.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml'].includes(part.name))) {
      expect(after.find(next => next.name === part.name)?.data).toEqual(part.data)
    }
    sections(result.model).sections.forEach((section, index) => {
      expect({ ...section, stories: undefined }).toEqual({ ...sections(baseline).sections[index], stories: undefined })
    })
    const reopened = importWordFidelity(result.bytes)
    expect(sections(reopened)).toEqual(sections(result.model))
    const edited = { type: 'doc', content: [{ type: 'paragraph',
      content: [{ type: 'text', text: 'Independent edit', marks: [{ type: 'bold' }] }] }] }
    const updated = mutate(result.bytes, result.model, { op: 'update', kind, variant: 'default', section: 1, model: edited })
    const saved = exportWordFidelity(updated.bytes, updated.model, updated.model)
    const savedParts = readZipParts(saved)
    expect(savedParts.find(part => part.name === cloned)?.data.toString()).toContain('Independent edit')
    expect(savedParts.find(part => part.name === `word/${kind}1.xml`)?.data).toEqual(before.find(part => part.name === `word/${kind}1.xml`)?.data)
    expect(target(importWordFidelity(saved), 2)).toBe(cloned)
    const linked = mutate(updated.bytes, updated.model, { op: 'link', kind, variant: 'default', section: 1 })
    expect([0, 1, 2].map(index => target(linked.model, index))).toEqual(Array(3).fill(`word/${kind}1.xml`))
    expect(target(linked.model, 3)).toBe(`word/${kind}2.xml`)
    expect(sections(importWordFidelity(linked.bytes))).toEqual(sections(linked.model))
  })
  it.each(['first', 'even'] as const)('keeps %s activation unchanged and supports Strict namespaces', variant => {
    const bytes = fixture('header', variant, false, true), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'unlink', kind: 'header', variant, section: 1 })
    expect(sections(result.model).sections[1].titlePage).toBe(true)
    expect(readZipParts(result.bytes).some(part => part.name.includes('settings'))).toBe(false)
    expect(target(importWordFidelity(result.bytes), 2)).toBe(target(result.model, 1))
  })
  it('refuses to duplicate opaque source objects and leaves their source bytes intact', () => {
    const bytes = fixture('header', 'default', true), baseline = importWordFidelity(bytes)
    const original = Buffer.from(bytes)
    expect(stories(baseline).stories[0].model).toBeNull()
    expect(() => mutate(bytes, baseline, { op: 'unlink', kind: 'header', variant: 'default', section: 1 }))
      .toThrow(/preserved read-only/)
    expect(bytes).toEqual(original)
  })
  it('copies a supported source part and its local relationship graph without rewriting targets or dropping unused entries', () => {
    const parts = readZipParts(fixture()), rels = parts.find(part => part.name === 'word/_rels/header1.xml.rels')!
    rels.data = Buffer.from(`<Relationships xmlns="${P}"><Relationship Id="opaque1" Type="urn:kept" Target="media/opaque.bin"/></Relationships>`)
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'unlink', kind: 'header', variant: 'default', section: 1 })
    expect(readZipParts(result.bytes).find(part => part.name === target(result.model, 1))?.data)
      .toEqual(readZipParts(bytes).find(part => part.name === 'word/header1.xml')?.data)
    expect(readZipParts(result.bytes).find(part => part.name === `word/_rels/${target(result.model, 1)!.slice(5)}.rels`)?.data)
      .toEqual(readZipParts(bytes).find(part => part.name === 'word/_rels/header1.xml.rels')?.data)
  })
  it('reserves orphan parts and relationship content-type entries while allocating the copy', () => {
    const parts = readZipParts(fixture())
    const orphan = Buffer.from(`<Relationships xmlns="${P}"><!-- Orphan --></Relationships>`)
    parts.push({ name: 'word/lexicon-header-default-1.xml', data: Buffer.from('<orphan/>') })
    parts.push({ name: 'word/_rels/lexicon-header-default-1.xml.rels', data: orphan })
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    types.data = Buffer.from(types.data.toString().replace('</Types>',
      '<Override PartName="/word/_rels/lexicon-header-default-2.xml.rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>'))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'unlink', kind: 'header', variant: 'default', section: 1 })
    expect(target(result.model, 1)).toBe('word/lexicon-header-default-3.xml')
    expect(readZipParts(result.bytes).find(part => part.name === parts.at(-1)!.name)?.data).toEqual(orphan)
  })
  it('refuses inherited editing, first-section operations, stale checksums and redundant unlink', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    const model = stories(baseline).stories[0].model!
    expect(() => mutate(bytes, baseline, { op: 'update', kind: 'header', variant: 'default', section: 1, model })).toThrow(/Unlink/)
    for (const section of [0, 3, 4]) {
      expect(() => mutate(bytes, baseline, { op: 'unlink', kind: 'header', variant: 'default', section })).toThrow()
    }
    const stale = structuredClone(baseline)
    stories(stale).stories[0].checksum = 'sha256:' + '0'.repeat(64)
    expect(() => mutate(bytes, stale, { op: 'unlink', kind: 'header', variant: 'default', section: 1 })).toThrow(/checksum/)
  })
  it('validates section targeting without accepting raw paths, models or malformed indices on link operations', () => {
    const operation = { op: 'unlink', kind: 'header', variant: 'default', section: 1 }
    expect(isWordRichStoryOperation(operation)).toBe(true)
    for (const patch of [{ section: -1 }, { section: 256 }, { section: 0.5 }, { section: '1' }, { partName: 'word/header1.xml' }, { model: {} }]) {
      expect(isWordRichStoryOperation({ ...operation, ...patch })).toBe(false)
    }
  })
  it('creates an explicit blank boundary when unlinking an implicitly blank variant', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'unlink', kind: 'footer', variant: 'default', section: 1 })
    const slots = (model: Record<string, unknown>, index: number) => effectiveStorySlots(sections(model), index).find(slot => slot.kind === 'footer')
    expect(slots(result.model, 0)).toBeUndefined()
    expect(slots(result.model, 1)?.target).toMatch(/^word\/lexicon-footer-default-/)
    expect(slots(result.model, 2)?.target).toBe(slots(result.model, 1)?.target)
    const linked = mutate(result.bytes, result.model, { op: 'link', kind: 'footer', variant: 'default', section: 1 })
    expect(slots(linked.model, 1)).toBeUndefined()
    expect(slots(linked.model, 2)).toBeUndefined()
    expect(sections(importWordFidelity(linked.bytes))).toEqual(sections(linked.model))
    expect(stories(linked.model).stories.some(story => story.kind === 'footer')).toBe(false)
  })
  it('refuses section-specific edits to a part reused by another explicit owner', () => {
    const parts = readZipParts(fixture())
    const document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('r:id="h2"', 'r:id="h1"'))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    expect(() => mutate(bytes, baseline, { op: 'update', kind: 'header', variant: 'default', section: 0,
      model: { type: 'doc', content: [] } })).toThrow(/another explicit section/)
  })
})

describe('section story creation, suppression and isolation', () => {
  it('accepts typed suppress/isolate requests and rejects raw bindings, models and forged indices', () => {
    for (const op of ['suppress', 'isolate'] as const) {
      expect(isWordRichStoryOperation({ op, kind: 'header', variant: 'default', section: 1 })).toBe(true)
      for (const patch of [{ section: -1 }, { section: 256 }, { section: 0.5 }, { section: '1' },
        { model: {} }, { partName: 'word/header1.xml' }, { relationshipId: 'h1' },
        { checksum: 'sha256:' + '0'.repeat(64) }, { target: 'word/header1.xml' }]) {
        expect(isWordRichStoryOperation({ op, kind: 'header', variant: 'default', section: 1, ...patch })).toBe(false)
      }
    }
    const base = { op: 'create', kind: 'header', variant: 'default', model: { type: 'doc', content: [] } }
    expect(isWordRichStoryOperation(base)).toBe(true)
    expect(isWordRichStoryOperation({ ...base, section: 0 })).toBe(true)
    expect(isWordRichStoryOperation({ ...base, section: 2 })).toBe(true)
    for (const patch of [{ section: -1 }, { section: 256 }, { section: 0.5 }, { section: '1' }, { partName: 'word/header1.xml' }]) {
      expect(isWordRichStoryOperation({ ...base, ...patch })).toBe(false)
    }
    expect(isWordRichStoryOperation({ op: 'update', kind: 'header', variant: 'default',
      model: { type: 'doc', content: [] }, section: 1 })).toBe(true)
  })

  it.each(['header', 'footer'] as const)('creates a story in only the selected %s placement and follows downstream inheritance', kind => {
    const bytes = fixture(kind), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'create', kind, variant: 'default', section: 1,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Section story' }] }] } })
    const created = slotTarget(result.model, 1, kind)!
    expect(created).toMatch(new RegExp(`^word/lexicon-${kind}-default-\\d+\\.xml$`))
    expect(slotTarget(result.model, 0, kind)).toBe(`word/${kind}1.xml`)
    expect(slotTarget(result.model, 2, kind)).toBe(created)
    expect(slotTarget(result.model, 3, kind)).toBe(`word/${kind}2.xml`)
    const before = readZipParts(bytes), after = readZipParts(result.bytes)
    expect(after.find(part => part.name === created)?.data.toString()).toContain('Section story')
    expect(after.find(part => part.name === `word/${kind}1.xml`)?.data)
      .toEqual(before.find(part => part.name === `word/${kind}1.xml`)?.data)
    expect(after.some(part => part.name.includes('settings'))).toBe(false)
    expect(sections(importWordFidelity(result.bytes))).toEqual(sections(result.model))
  })

  it('creates a story in the first section when it declares no same-kind reference', () => {
    const bytes = fixture('footer'), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'default', section: 0,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First header' }] }] } })
    const created = slotTarget(result.model, 0, 'header')!
    expect(created).toMatch(/^word\/lexicon-header-default-\d+\.xml$/)
    expect(slotTarget(result.model, 1, 'header')).toBe(created)
    expect(slotTarget(result.model, 3, 'header')).toBe(created)
    expect(sections(importWordFidelity(result.bytes))).toEqual(sections(result.model))
  })

  it('refuses section-scoped creation that duplicates the selected section reference', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    expect(() => mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'default', section: 0,
      model: { type: 'doc', content: [] } })).toThrow(/already references/)
    expect(() => mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'default', section: 4,
      model: { type: 'doc', content: [] } })).toThrow(/Invalid story section/)
  })

  it('section-scoped creation never activates first-page or even-page flags', () => {
    const bytes = fixture('header', 'default', false, false, false), baseline = importWordFidelity(bytes)
    const even = mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'even', section: 1,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Even' }] }] } })
    expect(readZipParts(even.bytes).some(part => part.name.includes('settings'))).toBe(false)
    expect(sections(even.model).sections[1].titlePage).toBeUndefined()
    const first = mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'first', section: 1,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] }] } })
    expect(readZipParts(first.bytes).some(part => part.name.includes('settings'))).toBe(false)
    expect(sections(first.model).sections[1].titlePage).toBeUndefined()
    // The legacy global creation still activates even stories as before.
    const global = mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'even',
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Global' }] }] } })
    expect(readZipParts(global.bytes).some(part => part.name.includes('settings'))).toBe(true)
  })

  it.each(['header', 'footer'] as const)('suppresses an inherited %s with an explicit blank in only the selected section', kind => {
    const bytes = fixture(kind), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'suppress', kind, variant: 'default', section: 1 })
    const blank = slotTarget(result.model, 1, kind)!
    expect(blank).toMatch(new RegExp(`^word/lexicon-${kind}-default-\\d+\\.xml$`))
    expect(slotTarget(result.model, 0, kind)).toBe(`word/${kind}1.xml`)
    expect(slotTarget(result.model, 2, kind)).toBe(blank)
    expect(slotTarget(result.model, 3, kind)).toBe(`word/${kind}2.xml`)
    expect(isBlankWordStoryModel(stories(result.model).stories.find(story => story.partName === blank)?.model ?? null))
      .toBe(true)
    const before = readZipParts(bytes), after = readZipParts(result.bytes)
    expect(after.find(part => part.name === `word/${kind}1.xml`)?.data)
      .toEqual(before.find(part => part.name === `word/${kind}1.xml`)?.data)
    expect(sections(importWordFidelity(result.bytes))).toEqual(sections(result.model))
  })

  it('fails closed on unknown, blank and unlinked suppression sources', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    expect(() => mutate(bytes, baseline, { op: 'suppress', kind: 'header', variant: 'default', section: 0 })).toThrow()
    // footer default is implicitly blank here: there is no inherited story.
    expect(() => mutate(bytes, baseline, { op: 'suppress', kind: 'footer', variant: 'default', section: 1 })).toThrow(/inherited/)
    // the final section owns header2, which is not inherited from section 2.
    expect(() => mutate(bytes, baseline, { op: 'suppress', kind: 'header', variant: 'default', section: 3 })).toThrow(/inherited/)
    // unsupported (opaque) inherited source.
    const opaqueBytes = fixture('header', 'default', true), opaqueBaseline = importWordFidelity(opaqueBytes)
    expect(() => mutate(opaqueBytes, opaqueBaseline, { op: 'suppress', kind: 'header', variant: 'default', section: 1 }))
      .toThrow(/supported captured source/)
    // explicit but already blank inherited source.
    const parts = readZipParts(fixture())
    parts.find(part => part.name === 'word/header1.xml')!.data = Buffer.from(`<w:hdr xmlns:w="${W}"><w:p/></w:hdr>`)
    const blankBytes = writeZipParts(parts), blankBaseline = importWordFidelity(blankBytes)
    expect(() => mutate(blankBytes, blankBaseline, { op: 'suppress', kind: 'header', variant: 'default', section: 1 }))
      .toThrow(/already blank/)
  })

  it.each(['header', 'footer'] as const)('isolates a shared %s part into the first section and leaves other explicit owners', kind => {
    const parts = readZipParts(fixture(kind))
    const document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('r:id="h2"', 'r:id="h1"'))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    const result = mutate(bytes, baseline, { op: 'isolate', kind, variant: 'default', section: 0 })
    const clone = slotTarget(result.model, 0, kind)!
    expect(clone).toMatch(new RegExp(`^word/lexicon-${kind}-default-\\d+\\.xml$`))
    expect(slotTarget(result.model, 1, kind)).toBe(clone)
    expect(slotTarget(result.model, 2, kind)).toBe(clone)
    expect(slotTarget(result.model, 3, kind)).toBe(`word/${kind}1.xml`)
    const before = readZipParts(bytes), after = readZipParts(result.bytes)
    expect(after.find(part => part.name === clone)?.data)
      .toEqual(before.find(part => part.name === `word/${kind}1.xml`)?.data)
    expect(after.find(part => part.name === `word/${kind}1.xml`)?.data)
      .toEqual(before.find(part => part.name === `word/${kind}1.xml`)?.data)
    expect(sections(importWordFidelity(result.bytes))).toEqual(sections(result.model))
  })

  it('isolates a nonadjacent explicit owner and enables an independent edit afterwards', () => {
    const parts = readZipParts(fixture())
    const document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('r:id="h2"', 'r:id="h1"'))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    const isolated = mutate(bytes, baseline, { op: 'isolate', kind: 'header', variant: 'default', section: 3 })
    const clone = slotTarget(isolated.model, 3, 'header')!
    expect(clone).not.toBe('word/header1.xml')
    expect(slotTarget(isolated.model, 0, 'header')).toBe('word/header1.xml')
    expect(slotTarget(isolated.model, 1, 'header')).toBe('word/header1.xml')
    expect(slotTarget(isolated.model, 2, 'header')).toBe('word/header1.xml')
    const edited = mutate(isolated.bytes, isolated.model, { op: 'update', kind: 'header', variant: 'default', section: 3,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Independent' }] }] } })
    const after = readZipParts(edited.bytes)
    expect(after.find(part => part.name === clone)?.data.toString()).toContain('Independent')
    expect(after.find(part => part.name === 'word/header1.xml')?.data.toString()).toContain('Original')
  })

  it('resolves a bound part captured under another variant and clones it under the selected variant', () => {
    const parts = readZipParts(fixture())
    const document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString()
      .replace('<w:headerReference w:type="default" r:id="h2"/>', '<w:headerReference w:type="even" r:id="h1"/>'))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    // The catalog records header1 under `default`; section 3 references it as `even`.
    expect(stories(baseline).stories.find(story => story.partName === 'word/header1.xml')?.variant).toBe('default')
    // Section-specific editing of the shared original is refused across variants.
    expect(() => mutate(bytes, baseline, { op: 'update', kind: 'header', variant: 'default', section: 0,
      model: { type: 'doc', content: [] } })).toThrow(/another explicit section/)
    const result = mutate(bytes, baseline, { op: 'isolate', kind: 'header', variant: 'even', section: 3 })
    const clone = slotTarget(result.model, 3, 'header', 'even')!
    expect(clone).toMatch(/^word\/lexicon-header-even-\d+\.xml$/)
    expect(slotTarget(result.model, 0, 'header', 'default')).toBe('word/header1.xml')
    const before = readZipParts(bytes), after = readZipParts(result.bytes)
    expect(after.find(part => part.name === clone)?.data)
      .toEqual(before.find(part => part.name === 'word/header1.xml')?.data)
    expect(sections(importWordFidelity(result.bytes))).toEqual(sections(result.model))
  })

  it('isolate refuses an opaque source and a section with no effective story', () => {
    const opaqueBytes = fixture('header', 'default', true), opaqueBaseline = importWordFidelity(opaqueBytes)
    expect(() => mutate(opaqueBytes, opaqueBaseline, { op: 'isolate', kind: 'header', variant: 'default', section: 0 }))
      .toThrow(/read-only/)
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    expect(() => mutate(bytes, baseline, { op: 'isolate', kind: 'footer', variant: 'default', section: 1 }))
      .toThrow(/effective captured story/)
    expect(() => mutate(bytes, baseline, { op: 'isolate', kind: 'header', variant: 'default', section: 4 })).toThrow()
  })

  it('refuses isolate with a stale captured checksum and forged requests that smuggle bindings or models', () => {
    const parts = readZipParts(fixture())
    const document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('r:id="h2"', 'r:id="h1"'))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes)
    const stale = structuredClone(baseline)
    stories(stale).stories.find(story => story.partName === 'word/header1.xml')!.checksum = 'sha256:' + '0'.repeat(64)
    expect(() => mutate(bytes, stale, { op: 'isolate', kind: 'header', variant: 'default', section: 0 }))
      .toThrow(/checksum/)
    expect(() => mutate(bytes, baseline, { op: 'isolate', kind: 'header', variant: 'default', section: 0,
      partName: 'word/header1.xml' } as unknown as WordRichStoryOperation)).toThrow(/Invalid rich story operation/)
    expect(() => mutate(bytes, baseline, { op: 'suppress', kind: 'header', variant: 'default', section: 1,
      model: { type: 'doc', content: [] } } as unknown as WordRichStoryOperation)).toThrow(/Invalid rich story operation/)
  })

  it('survives a save and reopen with the created and suppressed placements intact', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    const created = mutate(bytes, baseline, { op: 'create', kind: 'header', variant: 'default', section: 1,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Saved story' }] }] } })
    const createdPart = slotTarget(created.model, 1, 'header')!
    const saved = exportWordFidelity(created.bytes, created.model, created.model)
    const reopened = importWordFidelity(saved)
    expect(sections(reopened)).toEqual(sections(created.model))
    expect(slotTarget(reopened, 1, 'header')).toBe(createdPart)
    expect(readZipParts(saved).find(part => part.name === createdPart)?.data.toString()).toContain('Saved story')
    const suppressed = mutate(created.bytes, created.model, { op: 'suppress', kind: 'header', variant: 'default', section: 2 })
    const blank = slotTarget(suppressed.model, 2, 'header')!
    expect(blank).not.toBe(createdPart)
    expect(isBlankWordStoryModel(stories(suppressed.model).stories.find(story => story.partName === blank)?.model ?? null))
      .toBe(true)
    const suppressedSaved = exportWordFidelity(suppressed.bytes, suppressed.model, suppressed.model)
    expect(sections(importWordFidelity(suppressedSaved))).toEqual(sections(suppressed.model))
  })
})

