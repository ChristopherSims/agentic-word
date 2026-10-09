import { Node, mergeAttributes, type Editor } from '@tiptap/core'
import { ReactNodeViewRenderer, NodeViewWrapper } from '@tiptap/react'
import React, { useState, type FC } from 'react'

// Footnote reference node (inline, superscript number)
const FootnoteReference = Node.create({
  name: 'footnoteReference',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      id: { default: null },
      number: { default: 1, parseHTML: (element: HTMLElement) => Number(element.getAttribute('number')) || 1 },
      content: { default: '' }
    }
  },

  parseHTML() {
    return [{ tag: 'footnote-reference' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['footnote-reference', mergeAttributes(HTMLAttributes)]
  },

  addNodeView() {
    return ReactNodeViewRenderer(FootnoteRefView as any)
  },

  addCommands() {
    return {
      insertFootnote:
        () =>
        ({ state, dispatch }) => {
          // Count existing footnotes to assign number
          let count = 0
          state.doc.descendants((node: { type: { name: string } }) => {
            if (node.type.name === 'footnoteReference') count++
          })
          const node = this.type.create({ id: `fn-${crypto.randomUUID()}`, number: count + 1 })
          if (dispatch) {
            dispatch(state.tr.replaceSelectionWith(node, false))
          }
          return true
        }
    }
  }
})

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    footnoteReference: {
      insertFootnote: () => ReturnType
    }
  }
}

// React view for the superscript reference
const FootnoteRefView: FC<{ node: { attrs: { number: number; id: string } }; editor: Editor }> = ({ node, editor }) => {
  return (
    <NodeViewWrapper>
      <sup
        className="footnote-ref"
        contentEditable={false}
        onClick={() => {
          const el = document.querySelector(`[data-footnote-id="${node.attrs.id}"]`)
          if (el) el.scrollIntoView({ behavior: 'smooth' })
        }}
        style={{
          color: 'var(--accent)',
          cursor: 'pointer',
          fontSize: '0.75em',
          fontWeight: 600,
          verticalAlign: 'super',
          display: 'inline'
        }}
      >
        {node.attrs.number}
      </sup>
    </NodeViewWrapper>
  )
}

// Footnote content block (block-level, at document end)
const FootnoteContent = Node.create({
  name: 'footnoteContent',
  group: 'block',
  content: 'inline*',
  defining: true,

  addAttributes() {
    return {
      id: { default: null },
      number: { default: 1, parseHTML: (element: HTMLElement) => Number(element.getAttribute('number')) || 1 },
      notePart: { default: null, rendered: false }
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-footnote-id]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ class: 'footnote-content', 'data-footnote-id': HTMLAttributes.id }, HTMLAttributes), 0]
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-f': () => this.editor.commands.insertFootnote()
    }
  }
})

export { FootnoteReference, FootnoteContent }

// Footnotes section renderer — shows all footnote content at bottom of doc
export const FootnotesSection: FC<{ editor: Editor | null }> = ({ editor }) => {
  const [footnotes, setFootnotes] = useState<Array<{ id: string; number: number; content: string; hasBody: boolean }>>([])

  // Extract footnotes from editor content
  React.useEffect(() => {
    if (!editor) return
    const updateFootnotes = () => {
      const bodies = new Set<string>()
      const fns: Array<{ id: string; number: number; content: string; hasBody: boolean }> = []
      editor.state.doc.descendants((node: any) => {
        if (node.type.name === 'footnoteContent' || node.type.name === 'wordNoteBody') {
          const id = node.attrs.wordNoteBody?.id ?? node.attrs.id
          if (typeof id === 'string') bodies.add(id)
        }
        if (node.type.name === 'footnoteReference') {
          fns.push({ id: node.attrs.id, number: node.attrs.number, content: node.attrs.content || '', hasBody: false })
        }
      })
      fns.forEach(note => { note.hasBody = bodies.has(note.id) })
      setFootnotes(previous => previous.length === fns.length && previous.every((note, index) =>
        note.id === fns[index].id && note.number === fns[index].number &&
        note.content === fns[index].content && note.hasBody === fns[index].hasBody) ? previous : fns)
    }
    updateFootnotes()
    editor.on('update', updateFootnotes)
    return () => { editor.off('update', updateFootnotes) }
  }, [editor])

  if (footnotes.length === 0) return null

  return (
    <div className="footnotes-section">
      <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '24px 0 8px' }} />
      {footnotes.map((fn) => (
        <div key={fn.id} className="footnote-entry" data-footnote-id={fn.id}>
          <sup style={{ color: 'var(--accent)', fontWeight: 600, marginRight: 4 }}>{fn.number}</sup>
          {fn.hasBody ? <button type="button" onClick={() => {
            if (!editor) return
            let position: number | undefined
            let selection: number | undefined
            editor.state.doc.descendants((node, pos) => {
              if (position !== undefined || !['footnoteContent', 'wordNoteBody'].includes(node.type.name)) return
              if ((node.attrs.wordNoteBody?.id ?? node.attrs.id) !== fn.id) return
              position = pos
              if (node.isTextblock) selection = pos + 1
              else node.descendants((child, offset) => {
                if (selection === undefined && child.isTextblock) selection = pos + offset + 2
              })
            })
            if (position === undefined) return
            editor.view.domAtPos(position).node.parentElement?.scrollIntoView?.({ behavior: 'smooth' })
            editor.commands.focus()
            if (selection !== undefined) editor.commands.setTextSelection(selection)
          }}>Edit note body</button> : <span
            className="footnote-text"
            contentEditable
            suppressContentEditableWarning
            onBlur={(e) => {
              // Update footnote content in the document
              const text = e.currentTarget.textContent || ''
              if (!editor) return
              const tr = editor.state.tr
              editor.state.doc.descendants((node, pos) => {
                if (node.type.name === 'footnoteReference' && node.attrs.id === fn.id) {
                  tr.setNodeMarkup(pos, undefined, { ...node.attrs, content: text })
                }
              })
              editor.view.dispatch(tr)
            }}
          >
            {fn.content || 'Click to edit...'}
          </span>}
        </div>
      ))}
    </div>
  )
}
