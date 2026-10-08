import { useEffect, useRef } from 'react'
import { useAppStore } from '../store/app-store'
import { requestStandaloneCompletion } from '../utils/standalone-completion'

/**
 * Proactive Agent — watches document content changes and after a period
 * of idle + significant change, offers contextual suggestions.
 */
export function useProactiveAgent() {
  const documentContent = useAppStore((s) => s.documentContent)
  const chatLoading = useAppStore((s) => s.chatLoading)
  const inlineSuggestionsEnabled = useAppStore((s) => s.inlineSuggestionsEnabled)
  const addToast = useAppStore((s) => s.addToast)
  const addChatMessage = useAppStore((s) => s.addChatMessage)
  const setChatLoading = useAppStore((s) => s.setChatLoading)
  const setChatSidebarOpen = useAppStore((s) => s.setChatSidebarOpen)
  const currentBranch = useAppStore((s) => s.currentBranch)

  const lastContentRef = useRef('')
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSuggestionRef = useRef(0)

  useEffect(() => {
    if (chatLoading) return // Don't interrupt while agent is working
    if (!inlineSuggestionsEnabled) return // Same master switch as inline suggestions
    if (!documentContent || documentContent.length < 500) return // Not enough content

    // Reset idle timer on content change
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current)

    const textContent = documentContent.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const lastText = lastContentRef.current.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

    // Only trigger if significant change (>200 new chars) and cooldown passed (2 min)
    const newChars = textContent.length - lastText.length
    const cooldown = Date.now() - lastSuggestionRef.current < 120_000

    if (newChars < 200 || cooldown) {
      lastContentRef.current = documentContent
      return
    }

    // Start idle timer — after 30s of no typing, analyze
    idleTimerRef.current = setTimeout(async () => {
      lastContentRef.current = documentContent
      lastSuggestionRef.current = Date.now()

      try {
        const snippet = textContent.slice(-3000) // Analyze last ~3000 chars
        const json = await requestStandaloneCompletion(ctx => window.wordapp.agent.proactiveSuggest(snippet, ctx))
        if (!json?.suggestion || useAppStore.getState().documentContent !== documentContent) return

        // Show suggestion toast with action button
        addToast('info', `💡 ${json.suggestion}`)
        addChatMessage({ id: crypto.randomUUID(), role: 'assistant' as const, content: `💡 I noticed you might want: **${json.suggestion}** — want me to do that?` })

        // Auto-execute if user hasn't dismissed after 10s? No — let them click.
      } catch {
        // Best-effort — skip if analysis fails
      }
    }, 30_000)

    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current)
    }
  }, [documentContent, chatLoading, inlineSuggestionsEnabled])
}
