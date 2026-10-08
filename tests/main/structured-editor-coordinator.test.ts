import { describe, it, expect } from 'vitest'
import { StructuredEditorCoordinator } from '../../src/main/structured-editor-coordinator'
import { canonicalModelJSON, canonicalModelHTML } from '../../src/main/canonical-model'
import { hashDocumentContent } from '../../src/shared/document-hash'

describe('reviewed structured editor coordinator', () => {
  const model = canonicalModelJSON({ type: 'doc', content: [{ type: 'heading', attrs: { level: 1, blockId: 'heading' }, content: [{ type: 'text', text: 'Before' }] }] })
  const request = { baseModelHash: hashDocumentContent(JSON.stringify(model)), ops: [{ op: 'heading_set_text', target: { blockId: 'heading' }, text: 'After' }] }
  it('reports success only after matching canonical model and content receipts', async () => {
    let current = { model, content: canonicalModelHTML(model) }
    let coordinator: StructuredEditorCoordinator
    coordinator = new StructuredEditorCoordinator(async () => current, operation => {
      const next = operation.model as Record<string, unknown>
      current = { model: next, content: canonicalModelHTML(next) }
      coordinator.resolve(String(operation.requestId), { status: 'applied', snapshotHash: hashDocumentContent(current.content) })
    }, () => {})
    const result = await coordinator.apply('document', request)
    expect(result.status).toBe('applied')
    expect(coordinator.coverage(result.runId!, 'document').documentId).toBe('document')
  })
  it('reserves the document before asynchronous reads and refuses retired work', async () => {
    let release!: (value: null) => void
    const coordinator = new StructuredEditorCoordinator(() => new Promise(resolve => { release = resolve }), () => { throw new Error('Must not review') }, () => {})
    const first = coordinator.apply('document', request)
    await expect(coordinator.apply('document', request)).rejects.toThrow('capacity')
    coordinator.dispose()
    release(null)
    await expect(first).rejects.toThrow('cancelled')
  })
})
