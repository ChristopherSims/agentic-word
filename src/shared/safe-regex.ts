import { RE2JS } from 're2js'

/** Linear-time matching. Unsupported backreferences/lookarounds fail closed. */
export class SafeRegex {
  lastIndex = 0
  private readonly pattern: RE2JS
  constructor(source: string, private readonly flags = '') {
    if (source.length > 1000) throw new Error('Search pattern is too long')
    if (/[^gimsu]/.test(flags)) throw new Error('Unsupported search flags')
    const options = (flags.includes('i') ? RE2JS.CASE_INSENSITIVE : 0) |
      (flags.includes('m') ? RE2JS.MULTILINE : 0) | (flags.includes('s') ? RE2JS.DOTALL : 0)
    this.pattern = RE2JS.compile(RE2JS.translateRegExp(source), options)
  }
  private check(input: string): void {
    if (input.length > 2 * 1024 * 1024) throw new Error('Regex input exceeds the 2 MB search limit')
  }
  exec(input: string): RegExpExecArray | null {
    this.check(input)
    if (this.lastIndex > input.length) return null
    const matcher = this.pattern.matcher(input)
    if (!matcher.find(this.lastIndex)) return null
    const match = Array.from({ length: matcher.groupCount() + 1 }, (_, i) => matcher.group(i)) as RegExpExecArray
    match.index = matcher.start()
    match.input = input
    this.lastIndex = matcher.end()
    return match
  }
  test(input: string): boolean {
    this.check(input)
    return this.pattern.test(input)
  }
  replace(input: string, replacement: string, all = false): string {
    this.check(input)
    const previousIndex = this.lastIndex
    let count = 0
    let matchedChars = 0
    this.lastIndex = 0
    try {
      let match: RegExpExecArray | null
      while ((match = this.exec(input))) {
        count++
        matchedChars += match[0].length
        if (count > 10000) throw new Error('Too many replacement matches')
        if (!all) break
        if (!match[0].length) this.lastIndex++
      }
    } finally { this.lastIndex = previousIndex }
    const captures = (replacement.match(/\$(?:&|[0-9]|<)/g) || []).length
    const contexts = (replacement.match(/\$['`]/g) || []).length
    const outputBound = input.length + count * replacement.length + matchedChars * captures + count * input.length * contexts
    if (outputBound > 16 * 1024 * 1024) throw new Error('Replacement output exceeds the 16 MB limit')
    const matcher = this.pattern.matcher(input)
    return all ? matcher.replaceAll(replacement) : matcher.replaceFirst(replacement)
  }
  [Symbol.replace](input: string, replacement: string): string {
    return this.replace(input, replacement, this.flags.includes('g'))
  }
  [Symbol.match](input: string): RegExpMatchArray | null {
    this.lastIndex = 0
    if (!this.flags.includes('g')) return this.exec(input)
    const matches: string[] = []
    let match: RegExpExecArray | null
    while ((match = this.exec(input))) {
      matches.push(match[0])
      if (matches.length > 10000) throw new Error('Too many search matches')
      if (!match[0].length) this.lastIndex++
    }
    return matches.length ? matches as RegExpMatchArray : null
  }
}
