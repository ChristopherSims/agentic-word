import { app } from 'electron'
import { mkdirSync } from 'fs'
import { isAbsolute } from 'path'

// Must run before importing services that capture userData paths at module initialization.
const directory = process.env.LEXICON_USER_DATA_DIR
if (directory) {
  if (!isAbsolute(directory)) throw new Error('LEXICON_USER_DATA_DIR must be absolute')
  mkdirSync(directory, { recursive: true })
  app.setPath('userData', directory)
  app.setPath('sessionData', directory)
}
