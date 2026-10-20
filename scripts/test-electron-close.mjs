/**
 * Close an isolated test-owned editor. Select Don't Save only when the real
 * close command raises the application's unsaved-changes dialog. Other dialogs
 * retain their original behavior; a timeout is a failure, not a successful exit.
 */
export async function closeTestElectronWithoutSaving(app, timeoutMs = 15000) {
  if (!app) return
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('Invalid test close timeout')
  await app.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0]
      const discard = Array.isArray(options?.buttons) ? options.buttons.indexOf("Don't Save") : -1
      if (/^unsaved changes$/i.test(options?.title ?? '') && discard >= 0) {
        return { response: discard, checkboxChecked: false }
      }
      return original(...args)
    }
  })
  let timer
  try {
    await Promise.race([
      app.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Test app did not exit after close and Don’t Save handling')), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
