import { describe, expect, it } from 'vitest'
import { canonicalModelHTML } from '../../src/main/canonical-model'

describe('canonical ProseMirror boundary projection', () => {
  it('derives escaped text and marks from the model rather than trusting HTML', () => {
    const html = canonicalModelHTML({ type: 'doc', content: [{
      type: 'paragraph', content: [{ type: 'text', text: '<unsafe> & text', marks: [{ type: 'bold' }] }]
    }] })
    expect(html).toBe('<p><strong>&lt;unsafe&gt; &amp; text</strong></p>')
  })
  it('preserves schema comments, page breaks, tables and footnote data', () => {
    const html = canonicalModelHTML({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Comment', marks: [{ type: 'commentMark', attrs: { 'data-comment-id': 'comment-1' } }] },
        { type: 'footnoteReference', attrs: { id: 'note', number: 1, content: 'Retained' } }
      ] },
      { type: 'pageBreak' },
      { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph' }] }] }] }
    ] })
    expect(html).toContain('footnote-reference')
    expect(html).toContain('Retained')
    expect(html).toContain('data-comment-id="comment-1"')
    expect(html).toContain('data-page-break="true"')
    expect(html).toContain('<table>')
  })
  it('fails closed on unknown nodes, unknown attributes and unsafe media/styles', () => {
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'futureNode' }] })).toThrow('Unsupported')
    expect(() => canonicalModelHTML({ type: 'doc', attrs: { futureAttribute: true }, content: [] })).toThrow('attribute')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'image', attrs: { src: 'javascript:alert(1)' } }] })).toThrow('Unsafe')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'textStyle', attrs: { color: 'red;position:fixed' } }] }] }] })).toThrow('Unsafe')
  })
})

describe('canonical schema additions', () => {
  it('accepts named styles, section flags, section breaks and compatibility metadata', () => {
    const html = canonicalModelHTML({
      type: 'doc',
      attrs: { schemaVersion: 2, generator: 'lexicon-test', sourceFormat: 'docx' },
      content: [
        { type: 'paragraph', attrs: { styleId: 'title', pageBreakBefore: true, keepWithNext: false }, content: [{ type: 'text', text: 'Heading' }] },
        { type: 'sectionBreak', attrs: { sectionType: 'nextPage', orientation: 'landscape' } },
        { type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }
      ]
    })
    expect(html).toContain('data-style-id="title"')
    expect(html).toContain('data-page-break-before="true"')
    expect(html).toContain('data-section-break="true"')
    expect(html).toContain('orientation="landscape"')
  })
  it('accepts citations with matching sources and rejects dangling or duplicate references', () => {
    const withSource = { type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Claim' },
        { type: 'citation', attrs: { sourceId: 'smith-2024', locator: 'p. 12' } }
      ] },
      { type: 'bibliography', content: [
        { type: 'citationSource', attrs: { id: 'smith-2024', kind: 'book', author: 'Smith', title: 'Treatise', year: '2024', url: 'https://example.com/book' },
          content: [{ type: 'text', text: 'Smith, Treatise, 2024' }] }
      ] }
    ] }
    const html = canonicalModelHTML(withSource)
    expect(html).toContain('data-citation="true"')
    expect(html).toContain('data-citation-source="true"')
    expect(() => canonicalModelHTML({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'citation', attrs: { sourceId: 'ghost' } }] }
    ] })).toThrow('Unresolved')
    expect(() => canonicalModelHTML({ type: 'doc', content: [
      { type: 'bibliography', content: [
        { type: 'citationSource', attrs: { id: 'dup' } },
        { type: 'citationSource', attrs: { id: 'dup' } }
      ] }
    ] })).toThrow('duplicate')
  })
  it('fails closed on unknown styles, invalid sections, unsafe source URLs and bad metadata', () => {
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'paragraph', attrs: { styleId: 'fancy-custom' } }] })).toThrow('named style')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'sectionBreak', attrs: { sectionType: 'spiral' } }] })).toThrow('section break type')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'sectionBreak', attrs: { orientation: 'diagonal' } }] })).toThrow('orientation')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'bibliography', content: [{ type: 'citationSource', attrs: { id: 's1', url: 'javascript:alert(1)' } }] }] })).toThrow('Unsafe')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'bibliography', content: [{ type: 'citationSource', attrs: { id: 's1', kind: 'hologram' } }] }] })).toThrow('citation kind')
    expect(() => canonicalModelHTML({ type: 'doc', attrs: { schemaVersion: 0 }, content: [] })).toThrow('numeric')
    expect(() => canonicalModelHTML({ type: 'doc', attrs: { generator: 'x'.repeat(5000) }, content: [] })).toThrow('metadata text')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'paragraph', attrs: { pageBreakBefore: 'yes' } }] })).toThrow('boolean')
  })
})

describe('canonical asset manifest', () => {
  const checksum = `sha256:${'a'.repeat(64)}`
  const manifest = (entry: Record<string, unknown>) => ({
    type: 'doc', content: [{ type: 'assetManifest', content: [{ type: 'assetEntry', attrs: entry }] }]
  })
  it('accepts a bounded manifest entry and a resolving image reference', () => {
    const html = canonicalModelHTML({ type: 'doc', content: [
      { type: 'image', attrs: { src: 'https://example.com/a.png', assetId: 'hero-1' } },
      { type: 'assetManifest', content: [{ type: 'assetEntry', attrs: {
        assetId: 'hero-1', kind: 'image', location: 'assets/hero-1.png', mediaType: 'image/png', byteSize: 2048, checksum, label: 'Hero'
      } }] }
    ] })
    expect(html).toContain('data-asset-manifest="true"')
    expect(html).toContain('data-asset-entry="true"')
    expect(html).toContain('data-asset-id="hero-1"')
    expect(html).toContain(`checksum="${checksum}"`)
  })
  it('keeps legacy src-only images valid without a manifest', () => {
    expect(() => canonicalModelHTML({ type: 'doc', content: [
      { type: 'image', attrs: { src: 'https://example.com/legacy.png' } }
    ] })).not.toThrow()
  })
  it('rejects duplicate asset ids and dangling image references', () => {
    expect(() => canonicalModelHTML({ type: 'doc', content: [
      { type: 'assetManifest', content: [
        { type: 'assetEntry', attrs: { assetId: 'dup', location: 'assets/a.png' } },
        { type: 'assetEntry', attrs: { assetId: 'dup', location: 'assets/b.png' } }
      ] }
    ] })).toThrow('Duplicate canonical asset identity')
    expect(() => canonicalModelHTML({ type: 'doc', content: [
      { type: 'image', attrs: { src: 'https://example.com/a.png', assetId: 'ghost' } }
    ] })).toThrow('Unresolved canonical asset reference')
  })
  it('fails closed on unsafe locations, media types, sizes and checksums', () => {
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: '../outside.png' }))).toThrow('Unsafe canonical asset location')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'C:\\\\temp\\\\x.png' }))).toThrow('Unsafe canonical asset location')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: '/absolute/x.png' }))).toThrow('Unsafe canonical asset location')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'javascript:alert(1)' }))).toThrow('Unsafe canonical asset location')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'http://example.com/x.png' }))).toThrow('Unsafe canonical asset location')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'assets/x.svg', mediaType: 'image/svg+xml' }))).toThrow('media type')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'assets/x.png', kind: 'video' }))).toThrow('asset kind')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'assets/x.png', byteSize: -1 }))).toThrow('byte size')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'assets/x.png', byteSize: 128 * 1024 * 1024 }))).toThrow('byte size')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'assets/x.png', checksum: 'md5:abc123' }))).toThrow('checksum')
    expect(() => canonicalModelHTML(manifest({ assetId: 'a1', location: 'assets/x.png', checksum: `sha256:${'g'.repeat(64)}` }))).toThrow('checksum')
    expect(() => canonicalModelHTML({ type: 'doc', content: [{ type: 'assetManifest', content: [{ type: 'assetEntry', attrs: { assetId: 'bad id!', location: 'assets/x.png' } }] }] })).toThrow('asset identity')
  })
})
