import { hashDocumentContent } from '../../shared/document-hash'

export interface SourceBinding {
  documentId: string
  packageHash: string
  modelHash: string
  blocks: ReadonlyMap<string, number>
}
/** Identities are bound to a verified baseline, not renderer-supplied XML offsets. */
export function bindSource(documentId: string, packageHash: string, baseline: Record<string, unknown>): SourceBinding {
  if (!documentId || !/^[a-f0-9]{64}$/.test(packageHash) || baseline.type !== 'doc' || !Array.isArray(baseline.content)) throw new Error('Invalid OOXML source binding')
  const blocks = new Map<string, number>()
  const content = baseline.content as Array<{ type: string; attrs?: { blockId?: string } }>
  content.filter(node => node.type !== 'assetManifest').forEach((node, index) => {
    const id = node.attrs?.blockId
    if (!id || blocks.has(id)) throw new Error('OOXML source requires unique block identities')
    blocks.set(id, index)
  })
  return { documentId, packageHash, modelHash: hashDocumentContent(JSON.stringify(baseline)), blocks }
}
