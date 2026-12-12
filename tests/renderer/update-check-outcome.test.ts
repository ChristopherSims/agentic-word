// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeUpdateCheckOutcome, runUpdateCheck } from '../../src/renderer/utils/update-check'
import { useAppStore } from '../../src/renderer/store/app-store'

const update = { check: vi.fn() }

function resetStore(): void {
  useAppStore.setState({
    updateAvailable: false,
    updateVersion: '',
    updateUrl: '',
    updateCanInstall: false,
    updatePhase: 'idle',
    updateProgress: 0,
    updateError: '',
    toasts: []
  })
}

function toasts() {
  return useAppStore.getState().toasts
}

beforeEach(() => {
  vi.clearAllMocks()
  resetStore()
  Object.defineProperty(window, 'wordapp', { configurable: true, value: { update } })
})

describe('normalizeUpdateCheckOutcome', () => {
  it('treats a missing or unrecognised outcome as a failure, never as up to date', () => {
    expect(normalizeUpdateCheckOutcome(undefined)).toBe('failed')
    expect(normalizeUpdateCheckOutcome({ available: false })).toBe('failed')
    expect(normalizeUpdateCheckOutcome({ available: false, outcome: 'up-to-date' })).toBe('up-to-date')
    expect(normalizeUpdateCheckOutcome({ available: true })).toBe('update-available')
  })
})

describe('runUpdateCheck', () => {
  it('keeps a failed check visible instead of announcing the latest version', async () => {
    update.check.mockResolvedValue({
      available: false,
      outcome: 'failed',
      currentVersion: '0.7.5',
      latestVersion: '0.7.5',
      releaseNotes: '',
      error: 'GitHub API returned 503'
    })

    const outcome = await runUpdateCheck()

    const store = useAppStore.getState()
    expect(outcome).toBe('failed')
    expect(store.updatePhase).toBe('error')
    expect(store.updateError).toBe('GitHub API returned 503')
    expect(store.updateAvailable).toBe(false)
    expect(toasts()).toHaveLength(1)
    expect(toasts()[0]).toMatchObject({ type: 'error', message: 'Failed to check for updates' })
  })

  it('announces the latest version only for a confirmed up-to-date result and clears stale errors', async () => {
    useAppStore.setState({ updatePhase: 'error', updateError: 'previous failure' })
    update.check.mockResolvedValue({
      available: false,
      outcome: 'up-to-date',
      currentVersion: '0.7.5',
      latestVersion: '0.7.5',
      releaseNotes: ''
    })

    const outcome = await runUpdateCheck()

    const store = useAppStore.getState()
    expect(outcome).toBe('up-to-date')
    expect(store.updatePhase).toBe('not-available')
    expect(store.updateError).toBe('')
    expect(toasts()).toHaveLength(1)
    expect(toasts()[0]).toMatchObject({ type: 'success', message: "You're running the latest version (v0.7.5)" })
  })

  it('treats a result with no outcome as a failed check', async () => {
    update.check.mockResolvedValue({ available: false, currentVersion: '0.7.5', latestVersion: '0.7.5', releaseNotes: '' })

    const outcome = await runUpdateCheck()

    expect(outcome).toBe('failed')
    expect(useAppStore.getState().updatePhase).toBe('error')
    expect(toasts().some((toast) => toast.message.includes('latest version'))).toBe(false)
  })

  it('treats a missing IPC result as a failed check', async () => {
    update.check.mockResolvedValue(undefined)

    const outcome = await runUpdateCheck()

    expect(outcome).toBe('failed')
    expect(useAppStore.getState().updatePhase).toBe('error')
  })

  it('treats a rejected IPC call as a failed check with the error detail retained', async () => {
    update.check.mockRejectedValue(new Error('IPC unavailable'))

    const outcome = await runUpdateCheck()

    const store = useAppStore.getState()
    expect(outcome).toBe('failed')
    expect(store.updatePhase).toBe('error')
    expect(store.updateError).toBe('IPC unavailable')
    expect(toasts()[0]).toMatchObject({ type: 'error', message: 'Failed to check for updates' })
  })

  it('records an available update and enters the download phase when it can install', async () => {
    update.check.mockResolvedValue({
      available: true,
      outcome: 'update-available',
      currentVersion: '0.7.5',
      latestVersion: '0.8.0',
      releaseNotes: 'notes',
      downloadUrl: 'https://example/v0.8.0',
      canInstall: true
    })

    const outcome = await runUpdateCheck()

    const store = useAppStore.getState()
    expect(outcome).toBe('update-available')
    expect(store).toMatchObject({
      updateAvailable: true,
      updateVersion: '0.8.0',
      updateUrl: 'https://example/v0.8.0',
      updateCanInstall: true,
      updatePhase: 'downloading',
      updateError: ''
    })
    expect(toasts()[0]).toMatchObject({ type: 'info', message: 'Update available: v0.8.0' })
  })

  it('leaves a notify-only update available without pretending a download started', async () => {
    update.check.mockResolvedValue({
      available: true,
      outcome: 'update-available',
      currentVersion: '0.7.5',
      latestVersion: '0.8.0',
      releaseNotes: '',
      downloadUrl: 'https://example/v0.8.0',
      canInstall: false
    })

    await runUpdateCheck()

    expect(useAppStore.getState().updatePhase).toBe('available')
  })
})
