import { afterEach, describe, expect, it, vi } from 'vitest'
import { subscribeDerivedTextStats } from '../../src/renderer/utils/derived-text-stats'
import { calculateTextStats, type TextStats } from '../../src/renderer/utils/text-stats'

function store() {
  let id = 'a'
  const setTextStats = vi.fn<(stats: TextStats) => void>()
  let state = { documentContent: '', getActiveDocumentId: () => id, setTextStats }
  const listeners = new Set<(current: typeof state, previous: typeof state) => void>()
  return {
    getState: () => state,
    subscribe: (listener: (current: typeof state, previous: typeof state) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener) }
    },
    edit(content: string, nextId = id) {
      const previous = state; id = nextId; state = { ...state, documentContent: content }
      listeners.forEach(listener => listener(state, previous))
    },
    setTextStats
  }
}
afterEach(() => vi.useRealTimers())
describe('display-only text statistics subscription', () => {
  it('does no full-document scans while authoritative edits continue and computes exact latest stats at idle', () => {
    vi.useFakeTimers()
    const source = store(), calculate = vi.fn(calculateTextStats)
    const unsubscribe = subscribeDerivedTextStats(source, { calculate })
    for (let i = 0; i < 90; i++) { source.edit(`Document ${i}`); vi.advanceTimersByTime(70) }
    expect(calculate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1500)
    expect(calculate).toHaveBeenCalledOnce()
    expect(calculate).toHaveBeenCalledWith('Document 89')
    expect(source.setTextStats).toHaveBeenLastCalledWith(calculateTextStats('Document 89'))
    unsubscribe()
  })
  it('clears old-document stats and cannot publish a pending calculation into another document', () => {
    vi.useFakeTimers()
    const source = store(), calculate = vi.fn(calculateTextStats)
    const unsubscribe = subscribeDerivedTextStats(source, { calculate })
    source.edit('Document A'); vi.advanceTimersByTime(1000)
    source.edit('Document B', 'b')
    expect(source.setTextStats).toHaveBeenLastCalledWith(expect.objectContaining({ words: 0, characterFrequency: {} }))
    vi.advanceTimersByTime(1500)
    expect(calculate).toHaveBeenCalledExactlyOnceWith('Document B')
    unsubscribe()
  })
  it('cancels unmounted work and reports calculation failures without changing document content', () => {
    vi.useFakeTimers()
    const source = store(), onError = vi.fn()
    const unsubscribe = subscribeDerivedTextStats(source, { calculate: () => { throw new Error('stats') }, onError })
    source.edit('Authoritative content'); vi.advanceTimersByTime(1500)
    expect(onError).toHaveBeenCalledOnce()
    expect(source.getState().documentContent).toBe('Authoritative content')
    source.edit('More content'); unsubscribe(); vi.advanceTimersByTime(1500)
    expect(onError).toHaveBeenCalledOnce()
  })
})
