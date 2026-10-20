import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { Document, Packer, Paragraph } from 'docx'
import {
  importStandaloneDocxHtml, loadStandaloneDocument,
  STANDALONE_DOCUMENT_LIMIT_BYTES, STANDALONE_IMPORT_LIMIT_BYTES
} from '../../src/main/standalone-document-import'

/**
 * Standalone MCP (`--doc`) import boundary. These are the exact functions
 * `mcp-server.ts` calls; `scripts/mcp-safety-smoke.mjs` covers the built CLI
 * end-to-end. The `.docx` fixture is generated with the `docx` package, the
 * same way the CLI smoke generates its input.
 */
describe('standalone MCP document import boundary', () => {
  const fixtureDir = () => mkdtemp(join(tmpdir(), 'lexicon-standalone-import-'))
  const docx = async (dir: string, text: string) => {
    const path = join(dir, 'document.docx')
    await writeFile(path, await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph(text)] }] })))
    return path
  }

  it('loads a DOCX through the native importer with no Mammoth round-trip', async () => {
    const path = await docx(await fixtureDir(), 'DOCX loaded')
    const loaded = loadStandaloneDocument(path)
    expect(loaded.warnings).toEqual([])
    expect(loaded.html).toContain('DOCX loaded')
    // Same native route as the CLI branch; block identities are per-import.
    expect(importStandaloneDocxHtml(await readFile(path))).toContain('DOCX loaded')
  })

  it('fails closed for input the native importer cannot represent', async () => {
    const dir = await fixtureDir()
    const path = join(dir, 'not-word.docx')
    await writeFile(path, Buffer.from('this is not a Word package'))
    expect(() => loadStandaloneDocument(path)).toThrow()
  })

  it('keeps the plain-text and markdown compatibility behavior', async () => {
    const dir = await fixtureDir()
    const markdown = join(dir, 'notes.md')
    await writeFile(markdown, 'a < b\nsecond')
    const loaded = loadStandaloneDocument(markdown)
    expect(loaded.html).toBe('<p>a &lt; b<br>second</p>')
    expect(loaded.warnings).toEqual(['Markdown is imported as plain text in standalone MCP mode.'])
    const text = join(dir, 'notes.txt')
    await writeFile(text, 'plain & simple')
    expect(loadStandaloneDocument(text)).toEqual({ html: '<p>plain &amp; simple</p>', warnings: [] })
  })

  it('enforces the standalone import limits', async () => {
    const dir = await fixtureDir()
    const path = join(dir, 'document.txt')
    await writeFile(path, 'x'.repeat(STANDALONE_DOCUMENT_LIMIT_BYTES + 1))
    expect(() => loadStandaloneDocument(path)).toThrow('2 MB standalone limit')
    expect(() => loadStandaloneDocument('')).toThrow('--doc requires a file path')
    expect(STANDALONE_IMPORT_LIMIT_BYTES).toBe(32 * 1024 * 1024)
  })
})
