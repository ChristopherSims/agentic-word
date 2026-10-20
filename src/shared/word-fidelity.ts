import { Extension, Node, mergeAttributes } from '@tiptap/core'
import { isWordStyleId, isWordParagraphFormat, wordParagraphCss } from './word-formatting'
import { isWordNumbering, isWordNumberingLabel, parseWordNumberingDataAttr, wordNumberingDataAttr } from './ooxml-numbering'
import { isWordStyleDisplay, isWordStyleSummary, wordStyleDisplayCss } from './ooxml-style-metadata'
import { isWordTableLayout, isWordImageBinding, isWordNotes, isWordNoteBodyRef, isWordRowProperties, isWordCellProperties } from './ooxml-complex-content'
import { isWordAnnotations, isWordFields } from './ooxml-annotations'

/** Source references are indexes, not XML or filesystem authority. Main verifies them. */
export const WordSourceReferences = Extension.create({
  name: 'wordSourceReferences',
  addGlobalAttributes: () => [{
    types: ['doc'],
    attributes: { wordPageLayout: { default: null, rendered: false }, wordStories: { default: null, rendered: false },
      wordSections: { default: null, rendered: false }, wordStyles: { default: null, rendered: false },
      wordBodyTabDefaults: { default: null, rendered: false },
      wordBodyTabDecimalProfile: { default: null, rendered: false },
      wordNotes: { default: null, rendered: false }, wordAnnotations: { default: null, rendered: false },
      wordFields: { default: null, rendered: false }, wordStyleAssets: { default: null, rendered: false },
      wordStoryFields: { default: null, rendered: false } }
  }, {
    types: ['paragraph', 'heading', 'pageBreak', 'table', 'footnoteContent'],
    attributes: {
      wordNumbering: {
        default: null,
        parseHTML: element => parseWordNumberingDataAttr(element.getAttribute('data-word-numbering')),
        renderHTML: attrs => isWordNumbering(attrs.wordNumbering)
          ? { 'data-word-numbering': wordNumberingDataAttr(attrs.wordNumbering) } : {}
      },
      // Derived display metadata only: never compiled back into a package.
      wordNumberingLabel: {
        default: null,
        parseHTML: element => {
          const value = element.getAttribute('data-numbering-label')
          return isWordNumberingLabel(value) ? value : null
        },
        renderHTML: attrs => isWordNumberingLabel(attrs.wordNumberingLabel)
          ? { 'data-numbering-label': attrs.wordNumberingLabel,
            ...(!isWordNumbering(attrs.wordNumbering) ? { 'data-word-numbering': 'inherited' } : {}) } : {}
      },
      wordStyleDisplay: {
        default: null,
        parseHTML: element => {
          try {
            const value = JSON.parse(element.getAttribute('data-word-style-display') || 'null')
            return isWordStyleDisplay(value) ? value : null
          } catch { return null }
        },
        renderHTML: attrs => isWordStyleDisplay(attrs.wordStyleDisplay)
          ? { 'data-word-style-display': JSON.stringify(attrs.wordStyleDisplay), style: wordStyleDisplayCss(attrs.wordStyleDisplay) } : {}
      },
      wordStyleId: {
        default: null,
        parseHTML: element => element.getAttribute('data-word-style'),
        renderHTML: attrs => isWordStyleId(attrs.wordStyleId) ? { 'data-word-style': attrs.wordStyleId } : {}
      },
      wordParagraphFormat: {
        default: null,
        parseHTML: element => {
          try {
            const value = JSON.parse(element.getAttribute('data-word-format') || 'null')
            return isWordParagraphFormat(value) ? value : null
          } catch { return null }
        },
        renderHTML: attrs => isWordParagraphFormat(attrs.wordParagraphFormat)
          ? { 'data-word-format': JSON.stringify(attrs.wordParagraphFormat), style: wordParagraphCss(attrs.wordParagraphFormat) } : {}
      },
      wordBlock: {
        default: null,
        parseHTML: element => {
          const value = element.getAttribute('data-word-block')
          return value !== null && /^\d+$/.test(value) ? Number(value) : null
        },
        renderHTML: attrs => Number.isInteger(attrs.wordBlock) && attrs.wordBlock >= 0 ? { 'data-word-block': attrs.wordBlock } : {}
      }
    }
  }, {
    types: ['footnoteContent'],
    attributes: {
      textAlign: {
        default: null,
        parseHTML: element => element.style.textAlign || null,
        renderHTML: attrs => ['left', 'right', 'center', 'justify'].includes(attrs.textAlign)
          ? { style: `text-align:${attrs.textAlign}` } : {}
      },
      pageBreakBefore: {
        default: null,
        parseHTML: element => element.getAttribute('data-page-break-before') === 'true' ? true : null,
        renderHTML: attrs => attrs.pageBreakBefore === true ? { 'data-page-break-before': 'true' } : {}
      },
      keepWithNext: {
        default: null,
        parseHTML: element => element.getAttribute('data-keep-with-next') === 'true' ? true : null,
        renderHTML: attrs => attrs.keepWithNext === true ? { 'data-keep-with-next': 'true' } : {}
      }
    }
  }, {
    // Trusted source-bound advanced image bindings. Model-only: they never
    // parse from or render to HTML, so pasted/forged markup cannot smuggle
    // bindings; the main-process validators (canonical model + adapters)
    // re-validate every value before use.
    types: ['paragraph', 'heading'],
    attributes: {
      /** Mixed text+drawing paragraph binding (WordImageParagraph). */
      wordImageRuns: { default: null, rendered: false },
      /** Standalone anchored-image binding (WordAnchoredImage). */
      wordAnchorStandalone: { default: null, rendered: false },
      /** Explicit opt-in flag when an editor action inserts/deletes/reorders inline objects. */
      wordObjectStructural: { default: null, rendered: false }
    }
  }, {
    types: ['footnoteContent'],
    attributes: {
      wordObjectStructural: { default: null, rendered: false }
    }
  }, {
    // Complex table metadata: grid/layout binding on the table, repeat-header on rows.
    types: ['table'],
    attributes: {
      wordTableLayout: {
        default: null,
        parseHTML: element => {
          try {
            const value = JSON.parse(element.getAttribute('data-word-table-layout') || 'null')
            return isWordTableLayout(value) ? value : null
          } catch { return null }
        },
        renderHTML: attrs => isWordTableLayout(attrs.wordTableLayout)
          ? { 'data-word-table-layout': JSON.stringify(attrs.wordTableLayout) } : {}
      }
    }
  }, {
    types: ['tableRow'],
    attributes: {
      wordRowProperties: {
        default: null,
        parseHTML: element => {
          try { const value = JSON.parse(element.getAttribute('data-word-row-properties') || 'null'); return isWordRowProperties(value) ? value : null } catch { return null }
        },
        renderHTML: attrs => isWordRowProperties(attrs.wordRowProperties) ? {
          'data-word-row-properties': JSON.stringify(attrs.wordRowProperties),
          style: [attrs.wordRowProperties.height ? `height:${attrs.wordRowProperties.height.twips / 15}px` : '',
            attrs.wordRowProperties.cantSplit ? 'break-inside:avoid' : ''].filter(Boolean).join(';')
        } : {}
      },
      wordRepeatHeader: {
        default: null,
        parseHTML: element => element.getAttribute('data-word-repeat-header') === 'true' ? true : null,
        renderHTML: attrs => attrs.wordRepeatHeader === true ? { 'data-word-repeat-header': 'true' } : {}
      }
    }
  }, {
    types: ['tableCell', 'tableHeader'],
    attributes: {
      wordCellProperties: {
        default: null,
        parseHTML: element => {
          try { const value = JSON.parse(element.getAttribute('data-word-cell-properties') || 'null'); return isWordCellProperties(value) ? value : null } catch { return null }
        },
        renderHTML: attrs => isWordCellProperties(attrs.wordCellProperties) ? {
          'data-word-cell-properties': JSON.stringify(attrs.wordCellProperties),
          style: [attrs.wordCellProperties.shading ? `background-color:${attrs.wordCellProperties.shading}` : '',
            attrs.wordCellProperties.verticalAlign ? `vertical-align:${attrs.wordCellProperties.verticalAlign === 'center' ? 'middle' : attrs.wordCellProperties.verticalAlign}` : '',
            attrs.wordCellProperties.noWrap ? 'white-space:nowrap' : ''].filter(Boolean).join(';')
        } : {}
      }
    }
  }, {
    // Verified inline-image binding plus its source block reference.
    types: ['image'],
    attributes: {
      wordBlock: {
        default: null,
        parseHTML: element => {
          const value = element.getAttribute('data-word-block')
          return value !== null && /^\d+$/.test(value) ? Number(value) : null
        },
        renderHTML: attrs => Number.isInteger(attrs.wordBlock) && attrs.wordBlock >= 0 ? { 'data-word-block': attrs.wordBlock } : {}
      },
      wordImage: {
        default: null,
        parseHTML: element => {
          try {
            const value = JSON.parse(element.getAttribute('data-word-image') || 'null')
            return isWordImageBinding(value) ? value : null
          } catch { return null }
        },
        renderHTML: attrs => isWordImageBinding(attrs.wordImage)
          ? { 'data-word-image': JSON.stringify(attrs.wordImage) } : {}
      }
    }
  }]
})

/**
 * Rich note body (multi-block footnote/endnote): paragraphs and tables in
 * source child order, nested tables included. The `wordNoteBody` attr is the
 * versioned `WordNoteBodyRef` binding; it is model-only (never parsed from
 * or rendered to HTML) so renderer markup cannot forge note authority.
 * Registered identically in the main canonical schema and the renderer.
 */
export const WordNoteBody = Node.create({
  name: 'wordNoteBody', group: 'block', content: '(paragraph|table)+', defining: true,
  addAttributes: () => ({
    id: { default: null, rendered: false },
    number: { default: null, rendered: false },
    kind: { default: null, rendered: false },
    wordNoteBody: {
      default: null,
      parseHTML: () => null,
      renderHTML: () => ({})
    }
  }),
  parseHTML: () => [{ tag: 'div[data-word-note-body]' }],
  renderHTML: ({ node, HTMLAttributes }) => {
    const binding = isWordNoteBodyRef(node.attrs.wordNoteBody) ? node.attrs.wordNoteBody : null
    const kind = binding?.kind ?? node.attrs.kind
    const id = binding?.id ?? node.attrs.id
    return ['div', mergeAttributes(HTMLAttributes, {
      'data-word-note-body': 'true',
      class: `word-note-body ${kind === 'endnote' ? 'endnote-content' : 'footnote-content'}`,
      [kind === 'endnote' ? 'data-endnote-id' : 'data-footnote-id']: id
    }), 0]
  }
})

/** Validate a wordNoteBody binding value (shared by main and renderer tests). */
export const isWordNoteBodyBinding = isWordNoteBodyRef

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
