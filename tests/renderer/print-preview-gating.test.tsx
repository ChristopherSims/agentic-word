// @vitest-environment jsdom
/**
 * Typing-latency regression guard: the print preview overlay is mounted
 * app-wide. While closed it must render nothing and must not run its heavy
 * sanitize/parse/serialize body on unrelated store updates (every keystroke).
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { PrintPreview } from '../../src/renderer/components/PrintPreview'
import { useAppStore } from '../../src/renderer/store/app-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useAppStore.setState({ printPreviewOpen: false })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useAppStore.setState({ printPreviewOpen: false })
})

describe('PrintPreview closed gating', () => {
  it('renders nothing while closed, even across store updates', async () => {
    await act(async () => { root.render(<PrintPreview />) })
    expect(container.innerHTML).toBe('')
    // Simulate per-keystroke store churn while the preview stays closed
    await act(async () => {
      useAppStore.getState().setDocumentContent('<p>typed</p>')
      useAppStore.getState().setCursorContext('typed')
      useAppStore.setState({ trackedChanges: [] })
    })
    expect(container.innerHTML).toBe('')
    expect(document.getElementById('lexicon-print-preview')).toBeNull()
  })

  it('mounts the preview chrome when opened and unmounts on close', async () => {
    await act(async () => { root.render(<PrintPreview />) })
    await act(async () => { useAppStore.getState().setPrintPreviewOpen(true) })
    expect(document.getElementById('lexicon-print-preview')).not.toBeNull()
    await act(async () => { useAppStore.getState().setPrintPreviewOpen(false) })
    expect(document.getElementById('lexicon-print-preview')).toBeNull()
    expect(container.innerHTML).toBe('')
  })
})
