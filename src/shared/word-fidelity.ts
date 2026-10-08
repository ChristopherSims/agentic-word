import { Extension, Node, mergeAttributes } from '@tiptap/core'

/** Source references are indexes, not XML or filesystem authority. Main verifies them. */
export const WordSourceReferences = Extension.create({
  name: 'wordSourceReferences',
  addGlobalAttributes: () => [{
    types: ['paragraph', 'heading'],
    attributes: {
      wordBlock: {
        default: null,
        parseHTML: element => {
          const value = element.getAttribute('data-word-block')
          return value !== null && /^\d+$/.test(value) ? Number(value) : null
        },
        renderHTML: attrs => Number.isInteger(attrs.wordBlock) && attrs.wordBlock >= 0 ? { 'data-word-block': attrs.wordBlock } : {}
      }
    }
  }]
})

/** Unsupported Word objects remain readable, immutable, source-bound blocks. */
export const WordPreservedBlock = Node.create({
  name: 'wordPreservedBlock', group: 'block', atom: true, isolating: true,
  addAttributes: () => ({
    wordBlock: {
      default: null,
      parseHTML: element => {
        const value = element.getAttribute('data-word-block')
        return value !== null && /^\d+$/.test(value) ? Number(value) : null
      },
      renderHTML: attrs => ({ 'data-word-block': attrs.wordBlock })
    },
    checksum: { default: null, parseHTML: element => element.getAttribute('checksum') },
    label: { default: '', parseHTML: element => element.textContent || '' }
  }),
  parseHTML: () => [{ tag: 'div[data-word-preserved]' }],
  renderHTML: ({ HTMLAttributes }) => ['div',
    mergeAttributes(HTMLAttributes, { 'data-word-preserved': 'true', contenteditable: 'false' }),
    String(HTMLAttributes.label || 'Preserved Word object')
  ]
})
