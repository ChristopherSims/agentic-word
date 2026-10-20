/** Completions are prose, not editor markup or source-identity attributes. */
export function isPlainInlineSuggestion(text: string): boolean {
  return text.trim().length > 0 &&
    !/<\/?[a-z][^>]*>/i.test(text) &&
    !/\bdata-(?:word|page|block)(?:-[\w-]*)?(?:\s*=|\s|$)/i.test(text)
}
