import { createHash } from 'crypto'
import { describe, expect, it, vi } from 'vitest'
import { TrustedMeasurementAuthority, type TrustedMeasurementInput } from '../../src/main/ooxml/trusted-measurement-authority'

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
function fixture(): TrustedMeasurementInput {
  const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Measured' }] }] }
  const sourceBytes = Buffer.from('main-owned captured bytes')
  return {
    documentId: 'doc-measured', revision: digest(JSON.stringify(model)),
    sourceHash: digest(sourceBytes), geometryHash: digest('geometry'),
    model, sourceBytes, query: { field: 'page-count' }
  }
}

describe('main-owned trusted measurement authority', () => {
  it('seals immutable output from copied main inputs and pins the query', async () => {
    const input = fixture()
    const output = { pageCount: 3, headingPages: [{ blockId: 'heading-1', physicalPage: 2 }] }
    const produce = vi.fn(async (owned: TrustedMeasurementInput) => {
      expect(owned.sourceBytes).not.toBe(input.sourceBytes)
      expect(owned.model).not.toBe(input.model)
      expect(Object.isFrozen(owned.model)).toBe(true)
      return output
    })
    const authority = new TrustedMeasurementAuthority({ produce, readIdentity: async () => input })
    const receipt = await authority.measure(input)
    expect(receipt).toMatchObject({ documentId: input.documentId, revision: input.revision,
      sourceHash: input.sourceHash, geometryHash: input.geometryHash,
      queryHash: digest(JSON.stringify(input.query)), payloadHash: digest(JSON.stringify(output)), payload: output })
    expect(receipt.payload).not.toBe(output)
    expect(Object.isFrozen(receipt.payload.headingPages[0])).toBe(true)
    expect(Object.isFrozen(receipt)).toBe(true)
  })

  it('refuses wrong bytes and wrong model revision before invoking the producer', async () => {
    const input = fixture()
    const produce = vi.fn(async () => ({ pageCount: 1 }))
    const authority = new TrustedMeasurementAuthority({ produce, readIdentity: async () => input })
    await expect(authority.measure({ ...input, sourceBytes: Buffer.from('different') })).rejects.toThrow(/binding/)
    await expect(authority.measure({ ...input, model: { type: 'doc' } })).rejects.toThrow(/binding/)
    expect(produce).not.toHaveBeenCalled()
  })

  it('refuses a stale or missing main snapshot before measuring', async () => {
    const input = fixture()
    const produce = vi.fn(async () => ({ pageCount: 1 }))
    const authority = new TrustedMeasurementAuthority({ produce, readIdentity: async () => null })
    await expect(authority.measure(input)).rejects.toThrow(/stale/)
    expect(produce).not.toHaveBeenCalled()
  })

  it('rechecks main document/source/geometry identity after asynchronous measurement', async () => {
    const input = fixture()
    let current = input
    const authority = new TrustedMeasurementAuthority({
      readIdentity: async () => current,
      produce: async () => {
        current = { ...input, geometryHash: digest('changed geometry') }
        return { pageCount: 2 }
      }
    })
    await expect(authority.measure(input)).rejects.toThrow(/changed during/)
  })

  it('detects writes to copied package bytes without changing the original', async () => {
    const input = fixture(), before = Buffer.from(input.sourceBytes)
    const authority = new TrustedMeasurementAuthority({
      readIdentity: async () => input,
      produce: async owned => {
        owned.sourceBytes.fill(0)
        return { pageCount: 1 }
      }
    })
    await expect(authority.measure(input)).rejects.toThrow(/changed during/)
    expect(input.sourceBytes).toEqual(before)
  })

  it('aborts a hung isolated producer within its bounded lifetime', async () => {
    const input = fixture()
    let producerSignal: AbortSignal | undefined
    const authority = new TrustedMeasurementAuthority({
      timeoutMs: 10, readIdentity: async () => input,
      produce: async (_owned, signal) => {
        producerSignal = signal
        return new Promise<{ pageCount: number }>(() => {})
      }
    })
    await expect(authority.measure(input)).rejects.toThrow(/timed out/)
    expect(producerSignal?.aborted).toBe(true)
  })

  it('propagates caller cancellation while measuring and refuses pre-aborted calls', async () => {
    const input = fixture(), controller = new AbortController()
    const produce = vi.fn(async () => {
      controller.abort(new Error('Document closed'))
      return { pageCount: 2 }
    })
    const authority = new TrustedMeasurementAuthority({ produce, readIdentity: async () => input })
    await expect(authority.measure(input, controller.signal)).rejects.toThrow(/Document closed/)
    await expect(authority.measure(input, controller.signal)).rejects.toThrow(/Document closed/)
    expect(produce).toHaveBeenCalledOnce()
  })

  it('refuses excessive query nesting and oversized producer output', async () => {
    const input = fixture()
    const produce = vi.fn(async () => ({ text: 'x'.repeat(4 * 1024 * 1024) }))
    const authority = new TrustedMeasurementAuthority({ produce, readIdentity: async () => input })
    await expect(authority.measure(input)).rejects.toThrow(/budget/)
    let query: Record<string, unknown> = {}
    for (let i = 0; i < 65; i++) query = { child: query }
    await expect(authority.measure({ ...input, query })).rejects.toThrow(/depth/)
  })
  it('never converts non-finite measurements or drops undefined query properties into trusted output', async () => {
    const input = fixture()
    const authority = new TrustedMeasurementAuthority({
      readIdentity: async () => input, produce: async () => ({ pageCount: NaN })
    })
    await expect(authority.measure(input)).rejects.toThrow(/finite JSON/)
    await expect(authority.measure({ ...input, query: { field: undefined } })).rejects.toThrow(/finite JSON/)
  })
})
