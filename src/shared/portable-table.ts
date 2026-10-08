import { mergeAttributes } from '@tiptap/core'
import { Table } from '@tiptap/extension-table'

// Keep canonical HTML independent of the browser's resize node view.
// Cell colwidth attributes retain the widths; the node view still renders them.
export const PortableTable = Table.extend({
  renderHTML: ({ HTMLAttributes }) => ['table', mergeAttributes(HTMLAttributes), ['tbody', 0]]
})
