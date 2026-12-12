import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  isPackaged: false,
  version: '0.7.5',
  fetch: vi.fn(),
  updaterCheck: vi.fn(),
  sent: [] as Array<{ channel: string; payload: any }>
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return state.isPackaged
    },
    getVersion: () => state.version
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: class {}
}))

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    allowDowngrade: false,
    on: vi.fn(),
    checkForUpdates: state.updaterCheck,
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn()
  },
  CancellationToken: class {
    cancel(): void {}
  }
}))

import { AutoUpdateService } from '../../src/main/auto-update'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const originalPortable = process.env.PORTABLE_EXECUTABLE_DIR

function usePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
}

function createService(): AutoUpdateService {
  const window = {
    webContents: {
      send: (channel: string, payload: any) => { state.sent.push({ channel, payload }) }
    }
  }
  return new AutoUpdateService(window as any)
}

function lastProgress(): any {
  return [...state.sent].reverse().find((message) => message.channel === 'update-progress')?.payload
}

beforeAll(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', state.fetch)
})

afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  if (originalPortable === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR
  else process.env.PORTABLE_EXECUTABLE_DIR = originalPortable
})

let service: AutoUpdateService | undefined

beforeEach(() => {
  state.sent.length = 0
  state.isPackaged = false
  state.fetch.mockReset()
  state.updaterCheck.mockReset()
  delete process.env.PORTABLE_EXECUTABLE_DIR
  usePlatform('win32')
})

afterEach(() => {
  service?.destroy()
  service = undefined
})

describe('auto-update check outcomes', () => {
  it('reports a failed check when the GitHub API responds with an error status', async () => {
    state.fetch.mockResolvedValue({ ok: false, status: 503 })
    service = createService()

    const result = await service.checkForUpdates()

    expect(result.outcome).toBe('failed')
    expect(result.available).toBe(false)
    expect(result.error).toContain('503')
    expect(lastProgress()).toMatchObject({ phase: 'error' })
  })

  it('reports a failed check when the network request throws', async () => {
    state.fetch.mockRejectedValue(new Error('fetch failed'))
    service = createService()

    const result = await service.checkForUpdates()

    expect(result.outcome).toBe('failed')
    expect(result.error).toBe('fetch failed')
  })

  it('reports up-to-date only when the release is not newer', async () => {
    state.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ tag_name: 'v0.7.5', draft: false, prerelease: false, html_url: 'https://example/release', body: '' })
    })
    service = createService()

    const result = await service.checkForUpdates()

    expect(result.outcome).toBe('up-to-date')
    expect(result.available).toBe(false)
    expect(result.latestVersion).toBe('0.7.5')
    expect(result.error).toBeUndefined()
  })

  it('reports an available update with the release download URL', async () => {
    state.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ tag_name: 'v0.8.0', draft: false, prerelease: false, html_url: 'https://example/v0.8.0', body: 'notes' })
    })
    service = createService()

    const result = await service.checkForUpdates()

    expect(result.outcome).toBe('update-available')
    expect(result.available).toBe(true)
    expect(result.latestVersion).toBe('0.8.0')
    expect(result.downloadUrl).toBe('https://example/v0.8.0')
    expect(result.canInstall).toBe(false)
  })

  it('does not report the latest version when the packaged updater check throws', async () => {
    state.isPackaged = true
    state.updaterCheck.mockRejectedValue(new Error('Cannot find latest.yml'))
    service = createService()

    const result = await service.checkForUpdates()

    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('latest.yml')
    expect(result.available).toBe(false)
  })

  it('does not confirm a disabled packaged check that returned no result', async () => {
    state.isPackaged = true
    state.updaterCheck.mockResolvedValue(null)
    service = createService()
    expect((await service.checkForUpdates()).outcome).toBe('failed')
    expect(lastProgress()).toMatchObject({ phase: 'error' })
  })

  it('confirms up-to-date through the packaged updater when it returns the running version', async () => {
    state.isPackaged = true
    state.updaterCheck.mockResolvedValue({ updateInfo: { version: '0.7.5' } })
    service = createService()

    const result = await service.checkForUpdates()

    expect(result.outcome).toBe('up-to-date')
    expect(result.latestVersion).toBe('0.7.5')
    expect(lastProgress()).toMatchObject({ phase: 'not-available' })
  })
})
