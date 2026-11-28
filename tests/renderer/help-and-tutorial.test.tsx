// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HelpPanel } from '../../src/renderer/components/HelpPanel'
import { TutorialMode, TUTORIALS } from '../../src/renderer/components/TutorialMode'
import { FeatureHighlights } from '../../src/renderer/components/FeatureHighlights'
import { useAppStore } from '../../src/renderer/store/app-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let unmount: (() => Promise<void>) | undefined

async function mount(node: React.ReactElement) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(node)
  })
  unmount = async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  return container
}

function findByText(text: string): HTMLElement | null {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    if (current.textContent?.trim() === text) {
      return current.parentElement
    }
    current = walker.nextNode()
  }
  return null
}

describe('HelpPanel, DocumentationPanel, TutorialMode, and FeatureHighlights (v0.7.5)', () => {
  beforeEach(() => {
    useAppStore.setState({
      helpPanelOpen: false,
      helpPanelView: 'tutorials',
      tutorialMode: false,
      tutorialId: 'intro',
      tutorialCurrentStep: 0,
      featureHighlightsOpen: false,
      featureHighlightsShown: []
    })
    ;(window as unknown as { wordapp: unknown }).wordapp = {
      docs: {
        list: vi.fn().mockResolvedValue({
          success: true,
          docs: [
            { id: 'ooxml-compatibility-matrix', title: 'Ooxml Compatibility Matrix', filename: 'ooxml-compatibility-matrix.md' },
            { id: 'live-editor-mcp', title: 'Live Editor Mcp', filename: 'live-editor-mcp.md' }
          ]
        }),
        read: vi.fn().mockResolvedValue({
          success: true,
          content: '# OOXML Compatibility Matrix\n\nLexicon v0.7.5 documentation.'
        })
      }
    }
  })

  afterEach(async () => {
    await unmount?.()
    unmount = undefined
  })

  it('opens the selected tutorial in TutorialMode and steps through it', async () => {
    useAppStore.setState({ helpPanelOpen: true, helpPanelView: 'tutorials' })
    await mount(
      <>
        <HelpPanel />
        <TutorialMode />
      </>
    )

    const tutorialItem = findByText('Native DOCX & OOXML Fidelity')
    expect(tutorialItem).not.toBeNull()
    await act(async () => {
      tutorialItem!.click()
    })

    expect(useAppStore.getState().helpPanelOpen).toBe(false)
    expect(useAppStore.getState().tutorialMode).toBe(true)
    expect(useAppStore.getState().tutorialId).toBe('ooxml')
    expect(document.body.textContent).toContain(`Step 1 of ${TUTORIALS.ooxml.steps.length}`)

    const nextButton = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('Next'))
    expect(nextButton).toBeTruthy()
    await act(async () => {
      nextButton!.click()
    })
    expect(document.body.textContent).toContain(`Step 2 of ${TUTORIALS.ooxml.steps.length}`)
  })

  it('renders updated Lexicon FAQs without WordApp branding', async () => {
    useAppStore.setState({ helpPanelOpen: true, helpPanelView: 'faq' })
    await mount(<HelpPanel />)

    expect(document.body.textContent).toContain('Does Lexicon preserve Word (.docx) formatting?')
    expect(document.body.textContent).not.toMatch(/WordApp/i)
  })

  it('enables View Full Documentation and loads docs via window.wordapp.docs', async () => {
    useAppStore.setState({ helpPanelOpen: true, helpPanelView: 'tutorials' })
    await mount(<HelpPanel />)

    const docsButton = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('View Full Documentation')
    ) as HTMLButtonElement | undefined
    expect(docsButton).toBeTruthy()
    expect(docsButton!.disabled).toBe(false)

    await act(async () => {
      docsButton!.click()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain('Ooxml Compatibility Matrix')
    expect(document.body.textContent).toContain('Lexicon v0.7.5 documentation.')
  })

  it('displays Lexicon v0.7.5 FeatureHighlights', async () => {
    useAppStore.setState({ featureHighlightsOpen: true })
    await mount(<FeatureHighlights />)

    expect(document.body.textContent).toContain("What's New in Lexicon 0.7.5")
    expect(document.body.textContent).toContain('Native OOXML Backend')
  })
})
