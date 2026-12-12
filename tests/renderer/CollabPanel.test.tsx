// @vitest-environment jsdom
import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CollabPanel } from '../../src/renderer/components/CollabPanel'

const mocks = vi.hoisted(() => ({
  connectCollab: vi.fn(() => ({})),
  addToast: vi.fn(),
  state: {
    editor: { state: { doc: { content: 'Existing document' } } },
    activeTabId: 'host',
    collabConnected: false,
    collabRoomCode: null as string | null,
    collabUsers: [],
    collabCursors: [],
    collabMcpPort: 12345,
    collabDisplayName: 'Guest',
    collabCursorColor: '#123456'
  }
}))

vi.mock('../../src/renderer/store/app-store', () => {
  const getState = () => ({
    ...mocks.state,
    addToast: mocks.addToast,
    setCollabPanelOpen: () => {},
    setCollabMcpPort: () => {}
  })
  return { useAppStore: Object.assign(() => getState(), { getState }) }
})

vi.mock('../../src/renderer/collab-client', () => ({
  connectCollab: mocks.connectCollab,
  disconnectCollab: () => {}
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let container: HTMLDivElement

beforeEach(async () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root!.render(<CollabPanel />))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (root) await act(async () => root!.unmount())
  container.remove()
  root = undefined
  mocks.connectCollab.mockClear()
  mocks.addToast.mockClear()
  mocks.state.collabConnected = false
  mocks.state.collabRoomCode = null
})

describe('collaboration invitations', () => {
  it('shares the active editor model without relying on a DOM editorView property', async () => {
    const code = 'a'.repeat(48)
    vi.stubGlobal('wordapp', { collab: {
      status: async () => ({ running: true }),
      generateCode: async () => ({ code })
    } })
    const share = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Share Document')!
    await act(async () => share.click())
    expect(mocks.connectCollab).toHaveBeenCalledWith(code, 'Guest', '#123456', 'ws://localhost:12345', mocks.state.editor.state.doc)
  })

  it('preserves a complete lowercase room code and announces only an established connection', async () => {
    const code = '0123456789abcdef0123456789abcdef0123456789abcdef'
    const input = container.querySelector('input[placeholder="Room code"]') as HTMLInputElement
    expect(input.maxLength).toBe(48)

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, code)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(input.value).toBe(code)

    const joinButton = container.querySelector('button:has(svg[data-testid="PlayArrowIcon"])') as HTMLButtonElement
    expect(joinButton.disabled).toBe(false)
    await act(async () => joinButton.click())
    expect(mocks.connectCollab).toHaveBeenCalledWith(code, 'Guest', '#123456', 'ws://localhost:12345')
    expect(mocks.addToast).not.toHaveBeenCalledWith('success', `Connected to room ${code}`)

    mocks.state.collabConnected = true
    mocks.state.collabRoomCode = code
    await act(async () => root!.render(<CollabPanel />))
    expect(mocks.addToast).toHaveBeenCalledWith('success', `Connected to room ${code}`)
  })
})
