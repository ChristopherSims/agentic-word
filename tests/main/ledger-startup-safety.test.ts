import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createLedgerDriver, WorkerLedgerDriver } from '../../src/main/memory/ledger-driver'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexicon-ledger-startup-')) })
afterEach(async () => { vi.useRealTimers(); await rm(root, { recursive: true, force: true }) })

describe('ledger startup transport safety', () => {
  it.each(['throw new Error("worker initialization failed")', 'process.exit(0)'])('fails promptly when the worker cannot serve RPCs: %s', async (source) => {
    const entry = join(root, 'failed.cjs')
    await writeFile(entry, source)
    const driver = createLedgerDriver(join(root, 'unused.sqlite'), { useWorker: true, workerPath: entry })
    try {
      await expect(driver.schemaVersion()).rejects.toThrow(/ledger worker/)
      await expect(driver.loadControl()).rejects.toThrow(/ledger worker/)
    } finally { await driver.close() }
  })
  it('does not inherit main-process preload hooks into the worker', async () => {
    const poison = join(root, 'main-only.cjs')
    const entry = join(root, 'worker.cjs')
    await writeFile(poison, 'throw new Error("main-only preload executed in worker")')
    await writeFile(entry, 'const { workerData } = require("node:worker_threads"); workerData.port.on("message", ({id}) => workerData.port.postMessage({id,ok:true,result:123}));')
    const original = process.execArgv
    let driver
    try {
      process.execArgv = [...original, '--require', poison]
      driver = createLedgerDriver(join(root, 'unused.sqlite'), { useWorker: true, workerPath: entry })
      expect(await driver.schemaVersion()).toBe(123)
    } finally {
      process.execArgv = original
      await driver?.close()
    }
  })
  it('terminates an unresponsive writer and rejects all queued and future RPCs', async () => {
    vi.useFakeTimers()
    const terminate = vi.fn()
    const postMessage = vi.fn()
    const driver = new WorkerLedgerDriver({ on: () => {}, postMessage }, { timeoutMs: 25, terminate })
    const first = expect(driver.schemaVersion()).rejects.toThrow('timed out')
    const second = expect(driver.loadControl()).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(25)
    await Promise.all([first, second])
    await expect(driver.loadSessions()).rejects.toThrow('timed out')
    expect(terminate).toHaveBeenCalledOnce()
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('cleans pending calls when posting to the transport throws', async () => {
    const terminate = vi.fn()
    const driver = new WorkerLedgerDriver({
      on: () => {}, postMessage: () => { throw new Error('closed port') }
    }, { terminate })
    await expect(driver.schemaVersion()).rejects.toThrow('transport failed')
    await expect(driver.loadControl()).rejects.toThrow('transport failed')
    expect(terminate).toHaveBeenCalledOnce()
  })
  it('awaits worker termination before allowing fallback cleanup to finish', async () => {
    let release!: () => void
    const terminated = new Promise<void>((resolve) => { release = resolve })
    const driver = new WorkerLedgerDriver({ on: () => {}, postMessage: () => {} }, { terminate: () => terminated })
    driver.fail(new Error('worker failed'))
    let closed = false
    const closing = driver.close().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    release()
    await closing
    expect(closed).toBe(true)
  })
})
