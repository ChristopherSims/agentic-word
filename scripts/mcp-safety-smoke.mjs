import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Document, Packer, Paragraph } from 'docx'

const root = mkdtempSync(join(tmpdir(), 'lexicon-mcp-'))
const htmlPath = join(root, 'document.html')
const original = '<p title="Hello world"><strong>Hello </strong><em>world</em></p>'
writeFileSync(htmlPath, original)
const children = []
function client(path) {
  const child = spawn(process.execPath, [resolve('out/main/mcp-server.js'), '--doc', path], { stdio: ['pipe', 'pipe', 'pipe'] })
  children.push(child)
  const pending = new Map()
  let id = 0
  let errors = ''
  child.stderr.on('data', (chunk) => { errors += chunk.toString() })
  createInterface({ input: child.stdout }).on('line', (line) => {
    const response = JSON.parse(line)
    const request = pending.get(response.id)
    if (request) { clearTimeout(request.timer); pending.delete(response.id); request.resolve(response) }
  })
  child.on('exit', (code) => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`MCP exited ${code}: ${errors}`)) }
    pending.clear()
  })
  return {
    call(method, params) {
      return new Promise((resolve, reject) => {
        const key = ++id
        const timer = setTimeout(() => { pending.delete(key); reject(new Error(`MCP response timed out: ${errors}`)) }, 15000)
        pending.set(key, { resolve, reject, timer })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n')
      })
    },
    tool(name, args = {}) { return this.call('tools/call', { name, arguments: args }) }
  }
}
try {
  const mcp = client(htmlPath)
  assert.equal((await mcp.call('initialize')).result.serverInfo.name, 'agentic-word-mcp')
  const tools = (await mcp.call('tools/list')).result.tools
  assert.equal(tools.some((tool) => tool.name.startsWith('vcs_')), false)
  const replaced = await mcp.tool('document_replace', { search: 'Hello world', replace: '<new>&' })
  assert.equal(replaced.result.affected, 1)
  const read = (await mcp.tool('document_read')).result.content[0].text
  assert.match(read, /title="Hello world"/)
  assert.match(read, /&lt;new&gt;&amp;/)
  const failed = await mcp.tool('document_batch_replace', {
    replacements: [{ search: '<new>&', replace: 'partial' }, { search: 'missing', replace: 'X' }]
  })
  assert.equal(failed.result.isError, true)
  assert.equal((await mcp.tool('document_read')).result.content[0].text, read)
  assert.equal((await mcp.tool('document_insert', { position: 'cursor', content: 'X' })).result.isError, true)
  assert.equal((await mcp.tool('vcs_commit', { message: 'Unavailable' })).result.isError, true)
  assert.equal((await mcp.tool('document_replace', { search: 5, replace: 'X' })).result.isError, true)
  assert.equal(readFileSync(htmlPath, 'utf8'), original)
  console.log('PASS: actual stdio MCP preserves markup, rolls back failed batches and reports unsupported tools')

  const docxPath = join(root, 'document.docx')
  writeFileSync(docxPath, await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('DOCX loaded')] }] })))
  const docx = client(docxPath)
  assert.match((await docx.tool('document_read')).result.content[0].text, /DOCX loaded/)
  console.log('PASS: built Node CLI loads DOCX through the native importer without Electron')
  console.log('MCP SAFETY SMOKE PASSED')
} finally {
  await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null) { resolve(); return }
    child.once('exit', resolve)
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2000)
    child.once('exit', () => clearTimeout(timer))
  })))
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
