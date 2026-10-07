import { describe, expect, it } from 'vitest'
import { mutateMcpDocument, mcpVisibleText } from '../../src/shared/mcp-document'

describe('structured standalone MCP document mutations', () => {
  it('replaces visible text across marks without modifying HTML attributes', () => {
    const result = mutateMcpDocument('<p title="hello world"><strong>hello </strong><em>world</em></p>', 'document_replace', { search: 'hello world', replace: '<new>&' })
    expect(result.html).toContain('title="hello world"')
    expect(result.html).toContain('<strong>&lt;new&gt;&amp;</strong>')
    expect(mcpVisibleText(result.html)).toBe('<new>&')
  })
  it('applies all batch edits or refuses the complete candidate', () => {
    const original = '<p>A B</p>'
    expect(() => mutateMcpDocument(original, 'document_batch_replace', {
      replacements: [{ search: 'A', replace: 'changed' }, { search: 'missing', replace: 'X' }]
    })).toThrow('not found')
    expect(original).toBe('<p>A B</p>')
    expect(mutateMcpDocument(original, 'document_batch_replace', {
      replacements: [{ search: 'A', replace: 'changed' }, { search: 'B', replace: 'done' }]
    }).html).toBe('<p>changed done</p>')
  })
  it('honors deletion occurrence instead of deleting every occurrence', () => {
    expect(mutateMcpDocument('<p>A A A</p>', 'document_delete', { search: 'A', occurrence: 2 }).html).toBe('<p>A  A</p>')
    expect(() => mutateMcpDocument('<p>A</p>', 'document_delete', { search: 'A', occurrence: 2 })).toThrow('not found')
  })
  it('inserts after the actual attributed element and refuses missing targets or cursors', () => {
    expect(mutateMcpDocument('<h2 id="target"><em>Heading</em></h2><p>Body</p>', 'document_insert_after_element', {
      searchText: 'Heading', elementType: 'heading', content: '<p>Inserted</p>'
    }).html).toContain('</h2><p>Inserted</p><p>Body</p>')
    expect(() => mutateMcpDocument('<p>A</p>', 'document_insert', { position: 'cursor', content: 'X' })).toThrow('no cursor')
    expect(() => mutateMcpDocument('<p>A</p>', 'document_insert_after_element', { searchText: 'missing', content: 'X' })).toThrow('not found')
  })
  it('refuses an entire multi-insertion when a later target is missing', () => {
    expect(() => mutateMcpDocument('<p>A</p>', 'document_insert_multiple_locations', {
      insertions: [{ position: 'end', content: '<p>B</p>' }, { afterElement: 'missing', content: '<p>C</p>' }]
    })).toThrow('not found')
  })
  it('escapes list text and rejects active insertion content', () => {
    expect(mutateMcpDocument('', 'document_create_list', { items: ['<script>'], type: 'bullet' }).html).toBe('<ul><li>&lt;script&gt;</li></ul>')
    for (const content of ['<script>alert(1)</script>', '<img onerror="alert(1)">', '<a href="java&#x73;cript:alert(1)">X</a>', '<p style="background:url(x)">X</p>']) {
      expect(() => mutateMcpDocument('', 'document_insert', { content, position: 'end' })).toThrow('Unsafe')
    }
  })
  it('applies combined marks and every occurrence within the same text node', () => {
    const result = mutateMcpDocument('<p>cat cat</p>', 'document_find_and_format', { search: 'cat', format: { bold: true, italic: true, color: '#f00' } })
    expect(result.affected).toBe(2)
    expect(result.html.match(/<strong>/g)).toHaveLength(2)
    expect(result.html.match(/<em>/g)).toHaveLength(2)
    expect(mcpVisibleText(result.html)).toBe('cat cat')
  })
  it('uses bounded regex captures and rejects searches that cross block boundaries', () => {
    expect(mutateMcpDocument('<p>foo 12</p>', 'document_replace', { search: '(foo) (\\d+)', replace: '$2 $1', useRegex: true }).html).toBe('<p>12 foo</p>')
    expect(() => mutateMcpDocument('<p>A</p><p>B</p>', 'document_replace', { search: 'A\nB', replace: 'X' })).toThrow('not found')
    expect(mcpVisibleText('<p title="private">Visible</p><script>hidden</script>')).toBe('Visible')
  })
  it('preserves mixed root-text order and inserts inside full HTML bodies', () => {
    expect(mcpVisibleText('before<p>Middle</p>after')).toBe('before\nMiddle\nafter')
    expect(() => mutateMcpDocument('before<p>Middle</p>after', 'document_replace', { search: 'beforeafter', replace: 'X' })).toThrow('not found')
    expect(mutateMcpDocument('<html><head><title>Title</title></head><body><p>A</p></body></html>', 'document_insert', { content: '<p>B</p>', position: 'end' }).html).toContain('<body><p>A</p><p>B</p></body>')
  })
  it('can target a list item containing paragraphs', () => {
    expect(mutateMcpDocument('<ul><li><p>A</p></li></ul>', 'document_insert_after_element', { searchText: 'A', elementType: 'bullet', content: '<li><p>B</p></li>' }).html).toBe('<ul><li><p>A</p></li><li><p>B</p></li></ul>')
  })
})
