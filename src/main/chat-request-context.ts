import { AsyncLocalStorage } from 'node:async_hooks'
import type { RunScope } from './memory/run-registry'

export interface ChatRequestIdentity {
  requestId: string
  rootScope: RunScope
}

const storage = new AsyncLocalStorage<ChatRequestIdentity>()
export const currentChatRequest = (): ChatRequestIdentity | undefined => storage.getStore()
export const withChatRequest = <T>(identity: ChatRequestIdentity, operation: () => T): T => storage.run(identity, operation)
