import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const mainSource = readFileSync(resolve('src/main/index.ts'), 'utf8')
const cloudSource = readFileSync(resolve('src/main/cloud-ipc-handlers.ts'), 'utf8')

function section(start: string, end: string): string {
  const from = mainSource.indexOf(start)
  const to = mainSource.indexOf(end, from + start.length)
  expect(from, `missing section start: ${start}`).toBeGreaterThanOrEqual(0)
  expect(to, `missing section end: ${end}`).toBeGreaterThan(from)
  return mainSource.slice(from, to)
}

function declaredChannels(name: string): string[] {
  const match = mainSource.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`))
  expect(match, `missing ${name}`).not.toBeNull()
  return [...match![1].matchAll(/'([^']+)'/g)].map(match => match[1])
}

describe('macOS window lifecycle regression', () => {
  it('resets close safeguards and binds every window-scoped service on creation', () => {
    const createWindow = section('function createWindow(): void {', 'function buildMenu(): void {')
    expect(createWindow).toContain('allowClose = false')
    expect(createWindow).toContain('hasUnsavedChanges = false')
    expect(createWindow).toContain('bindWindowServices(mainWindow)')

    const closeGuard = createWindow.indexOf("mainWindow.on('close'")
    const resetCloseState = createWindow.indexOf('allowClose = false')
    expect(resetCloseState).toBeLessThan(closeGuard)
    expect(createWindow).not.toContain('stopAutoSave()')
  })

  it('replaces window-scoped IPC handlers instead of registering duplicates', () => {
    const binding = section('function bindWindowServices(window: BrowserWindow): void {', 'let recoveryJournal')
    expect(binding).toContain('agentBridge.setMainWindow(window)')
    expect(binding).toContain('pluginEngine.setMainWindow(window)')
    expect(binding.indexOf('CLOUD_IPC_CHANNELS')).toBeLessThan(binding.indexOf('registerCloudIpcHandlers(window)'))
    expect(binding.indexOf('autoUpdateService?.destroy()')).toBeLessThan(binding.indexOf('new AutoUpdateService(window)'))
    expect(binding.indexOf('UPDATE_IPC_CHANNELS')).toBeLessThan(binding.indexOf('new AutoUpdateService(window)'))

    const cloudRegistrations = [...cloudSource.matchAll(/ipcMain\.handle\('([^']+)'/g)].map(match => match[1])
    expect(declaredChannels('CLOUD_IPC_CHANNELS').sort()).toEqual(cloudRegistrations.sort())
    expect(declaredChannels('UPDATE_IPC_CHANNELS')).toEqual([
      'download-update', 'install-update', 'get-update-progress', 'cancel-update'
    ])

    const createWindow = section('function createWindow(): void {', 'function buildMenu(): void {')
    expect(createWindow).toContain("ipcMain.removeHandler('spellcheck-add-to-dictionary')")
  })

  it('uses the same creation path after activation without restarting process services', () => {
    const startup = section('app.whenReady().then(async () => {', "app.on('window-all-closed'")
    expect(startup).toContain("if (BrowserWindow.getAllWindows().length === 0) createWindow()")
    expect(startup.match(/pluginEngine\.init\(\)/g)).toHaveLength(1)
    expect(startup.match(/backupService\.startScheduledBackups\(\)/g)).toHaveLength(1)
    expect(startup).not.toContain('startAutoSave()')
  })

  it('keeps the worker available until actual application shutdown', () => {
    const allClosed = section("app.on('window-all-closed', () => {", 'let allowQuitAfterWorkerDisposal')
    expect(allClosed).not.toContain('stopAutoSave()')
    expect(allClosed).toContain("if (process.platform !== 'darwin')")
    expect(allClosed.match(/agentBridge\.disposeWorkerLedger\(\)/g)).toHaveLength(1)

    const willQuit = mainSource.slice(mainSource.indexOf("app.on('will-quit', (event) => {"))
    expect(willQuit).toContain("process.platform !== 'darwin'")
    expect(willQuit).toContain('event.preventDefault()')
    expect(willQuit).toContain('agentBridge.disposeWorkerLedger()')
    expect(willQuit).toContain('app.quit()')
  })
})
