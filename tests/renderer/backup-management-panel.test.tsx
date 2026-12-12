// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import type { BackupVersion } from '../../src/shared/schemas'
import { BackupManagementPanel } from '../../src/renderer/components/BackupManagementPanel'
import { useAppStore } from '../../src/renderer/store/app-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const backup: BackupVersion = {
  id: 'backup-real',
  documentId: 'document-real',
  documentTitle: 'Real document',
  documentContent: '<p>Restored content</p>',
  timestamp: 1000,
  size: 25,
  version: '1970-01-01 00:00:01',
}

const cloud = {
  backupList: vi.fn(),
  backupCreate: vi.fn(),
  backupRestore: vi.fn(),
  backupDelete: vi.fn(),
}

let root: Root | undefined
let editor: Editor

async function renderPanel(): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(<BackupManagementPanel />) })
  return container
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label)
  if (!match) throw new Error(`Missing button: ${label}`)
  return match
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  cloud.backupList.mockResolvedValue({ success: true, backups: [backup] })
  cloud.backupCreate.mockResolvedValue({ success: true, backup: { ...backup, id: 'safety-backup' } })
  cloud.backupRestore.mockResolvedValue({ success: true, backup })
  cloud.backupDelete.mockResolvedValue({ success: true })
  Object.defineProperty(window, 'wordapp', { configurable: true, value: { cloud } })

  editor = new Editor({ extensions: [StarterKit], content: '<p>Current content</p>' })
  useAppStore.setState({
    activeTabId: 'tab-real',
    documentTitle: 'Real document',
    documentContent: '<p>Current content</p>',
    editor,
    toasts: [],
    docTabs: [{
      id: 'tab-real',
      documentId: 'document-real',
      title: 'Real document',
      content: '<p>Current content</p>',
      filePath: null,
      isDirty: false,
    }],
  })
})

afterEach(() => {
  act(() => { root?.unmount() })
  root = undefined
  editor.destroy()
  document.body.innerHTML = ''
  Object.defineProperty(window, 'wordapp', { configurable: true, value: undefined })
  vi.restoreAllMocks()
})

describe('BackupManagementPanel real backup integration', () => {
  it('loads persisted backups for the stable active document ID', async () => {
    const container = await renderPanel()
    expect(cloud.backupList).toHaveBeenCalledWith('document-real')
    expect(container.textContent).toContain('Real document')
    expect(container.textContent).toContain('1970-01-01 00:00:01')
    expect(container.textContent).not.toContain('Project Report')
  })

  it('creates a manual backup and refreshes persisted history', async () => {
    const container = await renderPanel()
    await act(async () => { button(container, 'Back up now').click() })
    expect(cloud.backupCreate).toHaveBeenCalledWith('Real document', '<p>Current content</p>')
    expect(cloud.backupList).toHaveBeenCalledTimes(2)
  })

  it('opens restored HTML separately and preserves the original model and unsaved edits', async () => {
    const model = { ...editor.getJSON(), attrs: { revision: 3 } }
    useAppStore.getState().setDocumentContent(editor.getHTML(), model)
    const container = await renderPanel()
    await act(async () => { button(container, 'Restore').click() })

    expect(cloud.backupCreate).toHaveBeenCalledWith('Real document', '<p>Current content</p>')
    expect(cloud.backupRestore).toHaveBeenCalledWith('document-real', 'backup-real')
    expect(cloud.backupCreate.mock.invocationCallOrder[0]).toBeGreaterThan(cloud.backupRestore.mock.invocationCallOrder[0])
    expect(editor.getHTML()).toBe('<p>Current content</p>')
    expect(useAppStore.getState().documentContent).toBe('<p>Restored content</p>')
    expect(useAppStore.getState().docTabs[0]).toMatchObject({ content: '<p>Current content</p>', model, isDirty: true })
    expect(useAppStore.getState().docTabs[1]).toMatchObject({ content: '<p>Restored content</p>', filePath: null, isDirty: true })
    expect(useAppStore.getState().toasts.some((toast) => toast.type === 'success' && toast.message.includes('Restored backup'))).toBe(true)
  })

  it('deletes through IPC and only then removes the persistent record from history', async () => {
    const container = await renderPanel()
    await act(async () => { button(container, 'Delete').click() })
    expect(cloud.backupDelete).toHaveBeenCalledWith('document-real', 'backup-real')
    expect(container.textContent).toContain('No backups yet')
  })

  it('keeps failed deletions visible and reports the IPC error', async () => {
    cloud.backupDelete.mockResolvedValue({ success: false, error: 'disk unavailable' })
    const container = await renderPanel()
    await act(async () => { button(container, 'Delete').click() })
    expect(container.textContent).toContain('1970-01-01 00:00:01')
    expect(useAppStore.getState().toasts.some((toast) => toast.type === 'error' && toast.message.includes('disk unavailable'))).toBe(true)
  })

  it('does not overwrite edits made while a restore is pending', async () => {
    const container = await renderPanel()
    let resolveRestore!: (value: { success: boolean; backup: BackupVersion }) => void
    cloud.backupRestore.mockReturnValue(new Promise((resolve) => { resolveRestore = resolve }))
    await act(async () => { button(container, 'Restore').click() })
    expect(cloud.backupRestore).toHaveBeenCalled()
    await act(async () => {
      editor.commands.setContent('<p>Newer edits</p>')
      useAppStore.getState().setDocumentContent(editor.getHTML(), editor.getJSON())
    })
    await act(async () => { resolveRestore({ success: true, backup }); await Promise.resolve() })

    expect(editor.getHTML()).toBe('<p>Newer edits</p>')
    expect(useAppStore.getState().documentContent).toBe('<p>Newer edits</p>')
    expect(useAppStore.getState().toasts.some((toast) => toast.type === 'error' && toast.message.includes('restore was not applied'))).toBe(true)
  })
})
