import { StarterKit as TiptapStarterKit } from '@tiptap/starter-kit'

// Preserve the canonical schema and document shape across the Tiptap 3 upgrade.
// Link and Underline are registered explicitly; trailing paragraphs are edits,
// not display-only decorations, and must never be inserted implicitly.
export const StarterKit = TiptapStarterKit.configure({
  link: false,
  underline: false,
  trailingNode: false
})

export default StarterKit
