import { AsyncLocalStorage } from 'async_hooks'
export const vcsScope = new AsyncLocalStorage<string>()
