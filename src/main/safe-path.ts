import { resolve, relative, isAbsolute } from 'path'

export function safeIdentifier(value: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) {
    throw new Error('Invalid storage identifier')
  }
  return value
}

export function containedPath(root: string, entry: string): string {
  if (typeof entry !== 'string' || !entry || isAbsolute(entry)) throw new Error('Invalid relative storage path')
  const path = resolve(root, entry)
  const rel = relative(resolve(root), path)
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('Storage path escapes its directory')
  }
  return path
}
