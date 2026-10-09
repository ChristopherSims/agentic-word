import { createHash } from 'crypto'
import { posix } from 'path'
import { readZipParts, writeZipParts } from '../ooxml-zip'
import { children, parseXml } from './xml'

export const packageHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const relationshipNamespace = 'http://schemas.openxmlformats.org/package/2006/relationships'

/** Immutable, bounded package bytes. No method grants filesystem access. */
export class OoxmlPackage {
  readonly hash: string
  private readonly bytes: Buffer
  private readonly parts: Map<string, Buffer>
  constructor(bytes: Buffer) {
    if (bytes.length > 64 * 1024 * 1024) throw new Error('OOXML package exceeds backend budget')
    this.bytes = Buffer.from(bytes)
    this.parts = new Map(readZipParts(this.bytes).map(part => [part.name, Buffer.from(part.data)]))
    this.hash = packageHash(this.bytes)
    this.validateRelationships()
  }
  original(): Buffer { return Buffer.from(this.bytes) }
  part(name: string): Buffer | undefined {
    const bytes = this.parts.get(name)
    return bytes && Buffer.from(bytes)
  }
  names(): string[] { return Array.from(this.parts.keys()) }
  withParts(changes: ReadonlyMap<string, Buffer>): OoxmlPackage {
    if (!changes.size) return new OoxmlPackage(this.bytes)
    const parts = new Map(this.parts)
    for (const [name, bytes] of Array.from(changes)) parts.set(name, Buffer.from(bytes))
    return new OoxmlPackage(writeZipParts(Array.from(parts, ([name, data]) => ({ name, data }))))
  }
  private validateRelationships(): void {
    for (const [path, bytes] of Array.from(this.parts)) {
      if (!path.endsWith('.rels')) continue
      const parsed = parseXml(bytes.toString('utf8'))
      const roots = parsed.children.filter(node => 'attribs' in node)
      if (roots.length !== 1 || !('attribs' in roots[0])) throw new Error('Invalid OOXML relationship root')
      const root = roots[0]
      const prefix = root.name.includes(':') ? root.name.split(':')[0] + ':' : ''
      const namespaceKey = prefix ? `xmlns:${prefix.slice(0, -1)}` : 'xmlns'
      if (root.name !== prefix + 'Relationships' || root.attribs[namespaceKey] !== relationshipNamespace) throw new Error('Invalid OOXML relationship namespace')
      const ids = new Set<string>()
      const owner = path === '_rels/.rels' ? '' : path.replace(/\/_rels\/([^/]+)\.rels$/, '/$1')
      if (owner === path || (owner && !this.parts.has(owner))) throw new Error('OOXML relationship owner missing')
      for (const node of children(root).filter(node => 'attribs' in node)) {
        if (!('attribs' in node) || node.name !== prefix + 'Relationship') throw new Error('Invalid OOXML relationship element')
        const { Id: id, Target: target, Type: type, TargetMode: mode } = node.attribs
        if (!id || ids.has(id) || !target || !type || (mode && mode !== 'External' && mode !== 'Internal')) throw new Error('Invalid or duplicate OOXML relationship')
        ids.add(id)
        // External relationships are preserved metadata, never fetched.
        if (mode === 'External') continue
        if (/\\|[\u0000-\u0020]|[?#]|^[a-zA-Z][a-zA-Z0-9+.-]*:|%/i.test(target)) throw new Error('Unsafe OOXML relationship target')
        const resolved = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(posix.dirname(owner), target))
        if (resolved.startsWith('../') || resolved === '..' || !this.parts.has(resolved)) throw new Error('OOXML relationship target missing or outside package')
      }
    }
  }
}
