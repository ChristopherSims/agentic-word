import { createHash } from 'crypto'
import { join } from 'path'
import { VcsEngine } from './vcs-engine'
import { vcsScope } from './vcs-scope'
import { currentRunScope } from './memory/run-context'

/** A stable document-scoped facade, including for async agent runs across tab switches. */
export function createDocumentVcs(root: string): VcsEngine {
  const engines = new Map<string, VcsEngine>()
  return new Proxy({} as VcsEngine, {
    get(_target, property) {
      const id = currentRunScope()?.documentId ?? vcsScope.getStore()
      if (!id) throw new Error('Version history requires a document identity')
      let engine = engines.get(id)
      if (!engine) {
        engine = new VcsEngine(undefined, join(root, createHash('sha256').update(id).digest('hex')))
        engine.initSync()
        engines.set(id, engine)
      }
      const value = Reflect.get(engine, property)
      return typeof value === 'function' ? value.bind(engine) : value
    }
  })
}
