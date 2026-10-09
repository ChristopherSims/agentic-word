import { calculateTextStats, type TextStats } from './text-stats'

interface StatsState {
  documentContent: string
  getActiveDocumentId(): string
  setTextStats(stats: TextStats): void
}
interface StatsStore {
  getState(): StatsState
  subscribe(listener: (state: StatsState, previous: StatsState) => void): () => void
}
const emptyStats = (): TextStats => ({
  characters: 0, charactersWithoutSpaces: 0, words: 0, sentences: 0, paragraphs: 0,
  readingTimeMinutes: 0, readingTimeSeconds: 0, readabilityScore: 0,
  averageWordLength: 0, characterFrequency: {}
})

/** Delay display-only analytics, never canonical edits, validation or journals. */
export function subscribeDerivedTextStats(store: StatsStore, options: {
  delayMs?: number
  calculate?: (content: string) => TextStats
  onError?: (error: unknown) => void
} = {}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let documentId = store.getState().getActiveDocumentId()
  const schedule = (state: StatsState, switched = false) => {
    if (timer !== undefined) clearTimeout(timer)
    const content = state.documentContent, capturedId = state.getActiveDocumentId()
    if (switched || !content) state.setTextStats(emptyStats())
    if (!content) return
    timer = setTimeout(() => {
      timer = undefined
      const current = store.getState()
      if (current.getActiveDocumentId() !== capturedId || current.documentContent !== content) return
      try { current.setTextStats((options.calculate ?? calculateTextStats)(content)) }
      catch (error) { options.onError?.(error) }
    }, options.delayMs ?? 1500)
  }
  schedule(store.getState(), true)
  const unsubscribe = store.subscribe((state, previous) => {
    const nextId = state.getActiveDocumentId()
    const switched = nextId !== documentId
    documentId = nextId
    if (switched || state.documentContent !== previous.documentContent) schedule(state, switched)
  })
  return () => { unsubscribe(); if (timer !== undefined) clearTimeout(timer) }
}
