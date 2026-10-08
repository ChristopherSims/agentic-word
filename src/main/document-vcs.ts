import { createHash } from 'crypto'
import { join } from 'path'
import { VcsEngine } from './vcs-engine'
import { vcsScope } from './vcs-scope'
import { currentRunScope } from './memory/run-context'

/** The document identity VCS state (including application records) is bound to, or null when unscoped. */
export function currentDocumentVcsId(): string | null {
  return currentRunScope()?.documentId ?? vcsScope.getStore() ?? null
}

/** A stable document-scoped facade, including for async agent runs across tab switches. */
export function createDocumentVcs(root: string): VcsEngine {
  const engines = new Map<string, VcsEngine>()
  return new Proxy({} as VcsEngine, {
    get(_target, property) {
      const id = currentDocumentVcsId()
      if (!id) throw new Error('Version history requires a document identity')
      let engine = engines.get(id)
      if (!engine) {
        engine = new VcsEngine(undefined, join(root, createHash('sha256').update(id).digest('hex')), 'git')
        engine.initSync()
        engines.set(id, engine)
      }
      const value = Reflect.get(engine, property)
      return typeof value === 'function' ? value.bind(engine) : value
    }
  })
}
