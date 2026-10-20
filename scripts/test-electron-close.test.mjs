import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

function fixture(options, withWindow = true) {
  const events = []
  const dialog = { showMessageBox: async () => { events.push('original-dialog'); return { response: 2 } } }
  const app = {
    evaluate: async callback => { events.push('install'); return callback({ dialog }) },
    close: async () => {
      events.push('close')
      const result = await dialog.showMessageBox(...(withWindow ? [{}, options] : [options]))
      events.push(`response:${result.response}`)
      if (result.response === 1) events.push('exit')
    }
  }
  return { app, events }
}

test('chooses Don’t Save after close raises the unsaved-changes dialog', async () => {
  const { app, events } = fixture({ title: 'Unsaved changes', buttons: ['Save', "Don't Save", 'Cancel'] })
  await closeTestElectronWithoutSaving(app)
  assert.deepEqual(events, ['install', 'close', 'response:1', 'exit'])
})

test('uses the actual discard index and supports the windowless dialog overload', async () => {
  const { app, events } = fixture({ title: 'Unsaved Changes', buttons: ['Cancel', "Don't Save", 'Save'] }, false)
  await closeTestElectronWithoutSaving(app)
  assert.deepEqual(events, ['install', 'close', 'response:1', 'exit'])
})

test('never selects a discard response for an unrelated or malformed dialog', async () => {
  for (const options of [
    { title: 'Delete document', buttons: ['Save', "Don't Save", 'Cancel'] },
    { title: 'Unsaved changes', buttons: ['Save', 'Cancel'] }
  ]) {
    const { app, events } = fixture(options)
    await closeTestElectronWithoutSaving(app)
    assert(events.includes('original-dialog'))
    assert(!events.includes('exit'))
  }
})

test('a close deadline rejects instead of reporting success or forcing a save', async () => {
  const app = { evaluate: async () => {}, close: () => new Promise(() => {}) }
  await assert.rejects(closeTestElectronWithoutSaving(app, 10), /did not exit/)
})
