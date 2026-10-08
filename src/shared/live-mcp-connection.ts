export interface LiveMcpConnection {
  format: 'lexicon-live-mcp'
  version: 1
  endpoint: string
  token: string
  documentId: string
}
export const LIVE_MCP_MAX_FRAME = 2 * 1024 * 1024
export function validateLiveMcpConnection(value: unknown): LiveMcpConnection {
  const connection = value as LiveMcpConnection
  if (!connection || connection.format !== 'lexicon-live-mcp' || connection.version !== 1 ||
      typeof connection.token !== 'string' || !/^[a-f0-9]{64}$/.test(connection.token) ||
      typeof connection.documentId !== 'string' || !connection.documentId || connection.documentId.length > 512 ||
      typeof connection.endpoint !== 'string' ||
      !( /^\\\\\.\\pipe\\lexicon-mcp-[a-f0-9-]{36}$/.test(connection.endpoint) ||
         /^\/.*\/lexicon-mcp-[a-f0-9-]{36}\.sock$/.test(connection.endpoint))) throw new Error('Invalid live MCP connection file')
  return connection
}
