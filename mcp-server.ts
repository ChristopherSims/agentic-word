#!/usr/bin/env node
// Lexicon MCP Server — stdio JSON-RPC 2.0, standalone or authenticated live relay
// Exposes document and VCS tools via Model Context Protocol
// Usage: npm run build; node out/main/mcp-server.js [--mode standalone] [--doc path/to/document.docx]
//
// Modes: "standalone" (this CLI, default) holds the document in memory only.
// Canonical live-editor operations on the open document are served by the
// Live mode: --mode live --connection ABSOLUTE_PATH. The desktop app must first
// explicitly enable a private document-bound local connection.

import * as readline from 'readline'
import { readFileSync, statSync } from 'fs'
import { extname } from 'path'
import { SafeRegex } from './src/shared/safe-regex'
import { mutateMcpDocument, mcpVisibleText } from './src/shared/mcp-document'
import { validateToolArguments } from './src/shared/tool-validation'
import { runLiveMcpStdio } from './src/main/live-mcp-stdio'

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

// Tool definitions matching MCP schema
const TOOLS = [
  {
    name: 'document_read',
    description: 'Read the current document content as HTML',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'document_replace',
    description: 'Replace text in the document',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Text to search for' },
        replace: { type: 'string', description: 'Replacement text' },
        useRegex: { type: 'boolean', description: 'Use regex for search' },
        replaceAll: { type: 'boolean', description: 'Replace all occurrences' }
      },
      required: ['search', 'replace']
    }
  },
  {
    name: 'document_insert',
    description: 'Insert content at a specific position',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'HTML content to insert' },
        position: { type: 'string', enum: ['end', 'start'], description: 'Where to insert (standalone has no cursor)' }
      },
      required: ['content', 'position']
    }
  },
  {
    name: 'document_insert_after_element',
    description: 'Insert content after a specific heading or paragraph',
    inputSchema: {
      type: 'object',
      properties: {
        searchText: { type: 'string', description: 'Heading or paragraph text to find' },
        content: { type: 'string', description: 'HTML content to insert' },
        elementType: { type: 'string', enum: ['paragraph', 'heading', 'bullet'], description: 'Type of element to find' }
      },
      required: ['searchText', 'content']
    }
  },
  {
    name: 'document_insert_multiple_locations',
    description: 'Atomically insert content at multiple document locations',
    inputSchema: {
      type: 'object',
      properties: {
        insertions: {
          type: 'array',
          description: 'Array of insertion objects',
          items: {
            type: 'object',
            properties: {
              position: { type: 'string', enum: ['end', 'start'], description: 'Position type' },
              content: { type: 'string', description: 'Content to insert' },
              afterElement: { type: 'string', description: 'Optional: insert after this element' }
            }
          }
        }
      },
      required: ['insertions']
    }
  },
  // v0.5.3: Document intelligence tools
  {
    name: 'document_search',
    description: 'Search the document text. Supports plain text or regex queries and returns matching lines with surrounding context.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query or regex pattern' },
        contextLines: { type: 'number', description: 'Lines before/after match (default 2)' },
        caseSensitive: { type: 'boolean', description: 'Case sensitive search' }
      },
      required: ['query']
    }
  },
  {
    name: 'document_find_and_format',
    description: 'Atomically find text and apply formatting',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Text to find' },
        format: {
          type: 'object',
          properties: {
            bold: { type: 'boolean' },
            italic: { type: 'boolean' },
            heading: { type: 'number', enum: [1, 2, 3] },
            color: { type: 'string' }
          }
        },
        occurrence: { type: 'number', description: '1-based index, 0 = all' }
      },
      required: ['search', 'format']
    }
  },
  {
    name: 'document_batch_replace',
    description: 'Perform multiple find/replace operations atomically',
    inputSchema: {
      type: 'object',
      properties: {
        replacements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              search: { type: 'string' },
              replace: { type: 'string' }
            }
          },
          description: 'Array of find/replace pairs'
        },
        useRegex: { type: 'boolean', description: 'Use regex patterns' }
      },
      required: ['replacements']
    }
  },
  {
    name: 'document_create_list',
    description: 'Create a bullet or numbered list',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'string' }, description: 'List items' },
        type: { type: 'string', enum: ['bullet', 'ordered'], description: 'List type' },
        position: { type: 'string', enum: ['end', 'start'], description: 'Where to insert' }
      },
      required: ['items', 'type']
    }
  },
  {
    name: 'document_format',
    description: 'Apply formatting to text',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['bold', 'italic', 'underline', 'heading1', 'heading2', 'heading3'] },
        selection: { type: 'string', description: 'Text to format' }
      },
      required: ['type', 'selection']
    }
  },
  {
    name: 'document_delete',
    description: 'Delete text from the document',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Text to find and delete' },
        occurrence: { type: 'number', description: 'Which occurrence (1-based), 0 = all' }
      },
      required: ['search']
    }
  },
  {
    name: 'vcs_commit',
    description: 'Create a VCS commit',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'Commit message' } },
      required: ['message']
    }
  },
  {
    name: 'vcs_log',
    description: 'Show VCS commit history',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'vcs_diff',
    description: 'Show diff between versions',
    inputSchema: {
      type: 'object',
      properties: {
        fromId: { type: 'string', description: 'Source commit ID' },
        toId: { type: 'string', description: 'Target commit ID' }
      }
    }
  },
  {
    name: 'vcs_branch_list',
    description: 'List all branches',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'vcs_branch_create',
    description: 'Create a new branch',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Branch name' } },
      required: ['name']
    }
  },
  {
    name: 'scratchpad_write',
    description: 'Write to agent scratchpad',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Content to write' },
        append: { type: 'boolean', description: 'Append instead of replace' }
      },
      required: ['content']
    }
  },
  {
    name: 'scratchpad_read',
    description: 'Read agent scratchpad',
    inputSchema: { type: 'object', properties: {} }
  }
]

// In-memory state for the MCP server (standalone mode, no Electron)
let documentContent = ''
let scratchpadContent = ''
async function start(): Promise<void> {
const modeFlag = process.argv.indexOf('--mode')
const mode = modeFlag >= 0 ? process.argv[modeFlag + 1] : 'standalone'
if (mode === 'live') {
  const flag = process.argv.indexOf('--connection')
  if (flag < 0 || !process.argv[flag + 1] || process.argv.includes('--doc')) throw new Error('Live mode requires --connection PATH and cannot use --doc')
  await runLiveMcpStdio(process.argv[flag + 1])
  return
}
if (mode !== 'standalone') {
  process.stderr.write(
    'Unsupported MCP mode. Use standalone, or live with --connection PATH.\n'
  )
  process.exit(1)
}
const docFlag = process.argv.indexOf('--doc')
if (docFlag >= 0) {
  const filePath = process.argv[docFlag + 1]
  try {
    if (!filePath) throw new Error('--doc requires a file path')
    if (statSync(filePath).size > 32 * 1024 * 1024) throw new Error('Document input exceeds the 32 MB import limit')
    const ext = extname(filePath).toLowerCase()
    if (ext === '.docx') {
      const mammoth = await import('mammoth')
      const converted = await mammoth.convertToHtml({ buffer: readFileSync(filePath) })
      documentContent = converted.value
    } else if (ext === '.txt' || ext === '.md') {
      const plain = readFileSync(filePath, 'utf8').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      documentContent = `<p>${plain.replace(/\r?\n/g, '<br>')}</p>`
      if (ext === '.md') process.stderr.write('Markdown is imported as plain text in standalone MCP mode.\n')
    } else {
      documentContent = readFileSync(filePath, 'utf8')
    }
    if (documentContent.length > 2 * 1024 * 1024) throw new Error('Document exceeds the 2 MB standalone limit')
  } catch (error) {
    process.stderr.write(`Could not load document: ${(error as Error).message}\n`)
    process.exit(1)
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })

function send(msg: JsonRpcResponse): void {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function handleRequest(req: JsonRpcRequest): void {
  const id = req.id ?? null
  if (req.id === undefined) return

  // MCP protocol methods
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agentic-word-mcp', version: '0.2.3' }
      }
    })
    return
  }

  if (req.method === 'notifications/initialized') {
    // No response needed for notifications
    return
  }

  if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS.filter((tool) => !tool.name.startsWith('vcs_')) } })
    return
  }

  if (req.method === 'tools/call') {
    const toolName = req.params?.name as string
    const args = (req.params?.arguments === undefined ? {} : req.params.arguments) as Record<string, unknown>
    try {
      handleToolCall(id, toolName, args)
    } catch (error) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: (error as Error).message }] } })
    }
    return
  }

  if (req.method === 'resources/list') {
    send({ jsonrpc: '2.0', id, result: { resources: [] } })
    return
  }

  if (req.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id, result: { prompts: [] } })
    return
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } })
}

function handleToolCall(id: string | number | null, name: string, args: Record<string, unknown>): void {
  const definition = TOOLS.find((tool) => tool.name === name)
  if (!definition) throw new Error(`Unknown tool: ${name}`)
  validateToolArguments(args, definition.inputSchema)
  if (name.startsWith('document_') && !['document_read', 'document_search'].includes(name)) {
    const result = mutateMcpDocument(documentContent, name, args)
    documentContent = result.html
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Applied ${result.affected} document changes` }], affected: result.affected } })
    return
  }
  switch (name) {
    case 'document_read':
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: documentContent || '(empty document)' }] } })
      break

    // v0.5.3: Document intelligence tools
    case 'document_search': {
      const query = args.query as string
      const contextLines = typeof args.contextLines === 'number' ? Math.min(20, Math.max(0, Math.floor(args.contextLines))) : 2
      const caseSensitive = args.caseSensitive === true

      // Aligned with the in-app agent tool: regex with literal fallback, capped results
      let regex: SafeRegex
      try {
        regex = new SafeRegex(query, caseSensitive ? '' : 'i')
      } catch {
        regex = new SafeRegex(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i')
      }

      const lines = mcpVisibleText(documentContent).split('\n')
      const results: Array<{ line: number; match: string; before: string; after: string }> = []
      const MAX_RESULTS = 20
      for (let i = 0; i < lines.length; i++) {
        if (!regex.test(lines[i])) continue
        results.push({
          line: i + 1,
          match: lines[i].trim(),
          before: lines.slice(Math.max(0, i - contextLines), i).join('\n'),
          after: lines.slice(i + 1, i + 1 + contextLines).join('\n')
        })
        if (results.length >= MAX_RESULTS) break
      }
      send({
        jsonrpc: '2.0', id,
        result: {
          content: [{ type: 'text', text: results.length > 0 ? `Found ${results.length} matching line${results.length !== 1 ? 's' : ''}` : 'No matches found' }],
          matchCount: results.length,
          truncated: results.length >= MAX_RESULTS,
          results
        }
      })
      break
    }

    case 'scratchpad_write': {
      const content = args.content as string
      const append = args.append as boolean
      if (append) scratchpadContent += '\n' + content
      else scratchpadContent = content
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Scratchpad updated' }] } })
      break
    }

    case 'scratchpad_read':
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: scratchpadContent || '(empty)' }] } })
      break

    case 'vcs_commit':
    case 'vcs_log':
    case 'vcs_diff':
    case 'vcs_branch_list':
    case 'vcs_branch_create':
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'VCS operations are unavailable in standalone MCP mode.' }] } })
      break

    default:
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } })
  }
}

rl.on('line', (line: string) => {
  if (line.length > 2 * 1024 * 1024) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds size limit' } })
    return
  }
  let req: JsonRpcRequest
  try {
    req = JSON.parse(line.trim())
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string' ||
      (req.id !== undefined && req.id !== null && typeof req.id !== 'string' && (typeof req.id !== 'number' || !Number.isFinite(req.id))) ||
      (req.params !== undefined && (!req.params || typeof req.params !== 'object' || Array.isArray(req.params)))) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } })
    return
  }
  handleRequest(req)
})

rl.on('close', () => {
  process.exit(0)
})
}

void start().catch((error) => {
  process.stderr.write(`MCP startup failed: ${(error as Error).message}\n`)
  process.exit(1)
})
