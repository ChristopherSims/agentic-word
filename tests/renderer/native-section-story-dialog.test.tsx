// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeSectionStoryDialog } from '../../src/renderer/components/NativeSectionStoryDialog'
import type { WordSections } from '../../src/shared/ooxml-sections'
import type { WordStories } from '../../src/shared/word-stories'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const section = (target?: string) => ({ version: 1 as const, layout: null,
  ...(target ? { stories: [{ kind: 'header' as const, variant: 'default' as const, target }] } : {}) })
const slot = (kind: 'header' | 'footer', variant: 'default' | 'first' | 'even', target: string) =>
  ({ kind, variant, target })
const sectionWith = (...slots: Array<ReturnType<typeof slot>>) =>
  ({ version: 1 as const, layout: null, ...(slots.length ? { stories: slots } : {}) })
const story = (kind: 'header' | 'footer', variant: 'default' | 'first' | 'even', partName: string,
  model: Record<string, unknown> | null = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Story' }] }] }) =>
  ({ kind, variant, partName, relationshipId: 'r-' + partName.replace(/[^a-z0-9]/gi, ''),
    checksum: 'sha256:' + 'a'.repeat(64), model })
const boundStories: WordStories = { version: 1, stories: [{ kind: 'header', variant: 'default', partName: 'word/header1.xml',
  relationshipId: 'h1', checksum: 'sha256:' + 'a'.repeat(64), model: { type: 'doc', content: [{ type: 'paragraph' }] } }] }
let unmount: (() => Promise<void>) | undefined
afterEach(async () => { await closeDialog() })
async function mount(sections: WordSections, initialSection: number, stories: WordStories | null = boundStories) {
  const container = document.createElement('div'); document.body.appendChild(container)
  const root = createRoot(container), onSubmit = vi.fn(), onEdit = vi.fn(), onCreate = vi.fn()
  await act(async () => root.render(<NativeSectionStoryDialog sections={sections} stories={stories}
    initialSection={initialSection} onClose={() => {}} onSubmit={onSubmit} onEdit={onEdit} onCreate={onCreate} />))
  unmount = async () => { await act(async () => root.unmount()); container.remove() }
  return { onSubmit, onEdit, onCreate }
}
/** Close the current dialog so a test can mount a second independent fixture. */
async function closeDialog(): Promise<void> {
  await unmount?.()
  unmount = undefined
}
const button = (text: string) => Array.from(document.querySelectorAll('button')).find(node => node.textContent === text)!
describe('section story controls', () => {
  it('submits only a typed section selector when unlinking an inherited header', async () => {
    const { onSubmit } = await mount({ version: 1, sections: [section('word/header1.xml'), section(), section()] }, 1)
    expect(document.querySelector('[role=status]')?.textContent).toContain('Linked to previous')
    expect(button('Link to previous').disabled).toBe(true)
    expect(button('Edit selected story').disabled).toBe(true)
    await act(async () => button('Unlink from previous').click())
    expect(onSubmit).toHaveBeenCalledWith({ type: 'wordRichStory',
      operation: { op: 'unlink', section: 1, kind: 'header', variant: 'default' } })
  })
  it('links an explicit reference, and edits only the selected owning section', async () => {
    const { onSubmit, onEdit } = await mount({ version: 1, sections: [section(), section('word/header1.xml')] }, 1)
    expect(button('Unlink from previous').disabled).toBe(true)
    await act(async () => button('Link to previous').click())
    expect(onSubmit.mock.calls[0][0].operation).toEqual({ op: 'link', section: 1, kind: 'header', variant: 'default' })
    await act(async () => button('Edit selected story').click())
    expect(onEdit).toHaveBeenCalledWith({ section: 1, kind: 'header', variant: 'default' })
  })
  it('does not link or unlink the first section', async () => {
    await mount({ version: 1, sections: [section(), section()] }, 0, null)
    expect(button('Link to previous').disabled).toBe(true)
    expect(button('Unlink from previous').disabled).toBe(true)
    expect(button('Edit selected story').disabled).toBe(true)
    expect(document.querySelector('[role=status]')?.textContent).toContain('Blank')
  })
  it('can create an independent blank story when the previous section is blank', async () => {
    const { onSubmit } = await mount({ version: 1, sections: [section(), section()] }, 1, null)
    expect(button('Unlink from previous').disabled).toBe(false)
    await act(async () => button('Unlink from previous').click())
    expect(onSubmit.mock.calls[0][0].operation).toEqual({ op: 'unlink', section: 1, kind: 'header', variant: 'default' })
  })
  it('can unlink an explicit reference to the same part but cannot edit through it', async () => {
    await mount({ version: 1, sections: [section('word/header1.xml'), section('word/header1.xml')] }, 1)
    expect(button('Link to previous').disabled).toBe(false)
    expect(button('Unlink from previous').disabled).toBe(false)
    expect(button('Edit selected story').disabled).toBe(true)
  })
  it('does not advertise rich editing for an opaque captured story', async () => {
    await mount({ version: 1, sections: [section('word/header1.xml')] }, 0,
      { ...boundStories, stories: [{ ...boundStories.stories[0], model: null }] })
    expect(button('Edit selected story').disabled).toBe(true)
  })
  it('does not advertise unlinking an inherited opaque story', async () => {
    await mount({ version: 1, sections: [section('word/header1.xml'), section()] }, 1,
      { ...boundStories, stories: [{ ...boundStories.stories[0], model: null }] })
    expect(button('Unlink from previous').disabled).toBe(true)
  })
  it('emits an explicit-blank suppression for a nonblank inherited story', async () => {
    const { onSubmit } = await mount({ version: 1,
      sections: [sectionWith(slot('header', 'default', 'word/header1.xml')), sectionWith()] }, 1,
      { version: 1, stories: [story('header', 'default', 'word/header1.xml')] })
    expect(button('Suppress inherited story').disabled).toBe(false)
    await act(async () => button('Suppress inherited story').click())
    expect(onSubmit).toHaveBeenCalledWith({ type: 'wordRichStory',
      operation: { op: 'suppress', section: 1, kind: 'header', variant: 'default' } })
  })
  it('does not offer suppression for a blank, opaque, own or first-section story', async () => {
    // Blank inherited.
    await mount({ version: 1, sections: [sectionWith(slot('header', 'default', 'word/header1.xml')), sectionWith()] }, 1,
      { ...boundStories, stories: [{ ...boundStories.stories[0], model: { type: 'doc', content: [] } }] })
    expect(button('Suppress inherited story').disabled).toBe(true)
    await closeDialog()
    // Opaque inherited.
    await mount({ version: 1, sections: [sectionWith(slot('header', 'default', 'word/header1.xml')), sectionWith()] }, 1,
      { ...boundStories, stories: [{ ...boundStories.stories[0], model: null }] })
    expect(button('Suppress inherited story').disabled).toBe(true)
    await closeDialog()
    // Explicit own story (different target than previous).
    await mount({ version: 1, sections: [sectionWith(slot('header', 'default', 'word/header1.xml')),
      sectionWith(slot('header', 'default', 'word/header2.xml'))] }, 1,
      { ...boundStories, stories: [story('header', 'default', 'word/header2.xml')] })
    expect(button('Suppress inherited story').disabled).toBe(true)
    await closeDialog()
    // First section has nothing to suppress.
    await mount({ version: 1, sections: [sectionWith(slot('header', 'default', 'word/header1.xml')), sectionWith()] }, 0)
    expect(button('Suppress inherited story').disabled).toBe(true)
  })
  it('offers an independent copy for a supported part reused by multiple explicit owners', async () => {
    const { onSubmit } = await mount({ version: 1,
      sections: [sectionWith(slot('header', 'default', 'word/header1.xml')), sectionWith()] }, 0)
    // A single explicit owner is not shared.
    expect(button('Make independent copy').disabled).toBe(true)
    await closeDialog()
    const shared = await mount({ version: 1, sections: [
      sectionWith(slot('header', 'default', 'word/header1.xml')),
      sectionWith(),
      sectionWith(slot('header', 'default', 'word/header1.xml'))
    ] }, 2)
    expect(button('Make independent copy').disabled).toBe(false)
    await act(async () => button('Make independent copy').click())
    expect(shared.onSubmit).toHaveBeenCalledWith({ type: 'wordRichStory',
      operation: { op: 'isolate', section: 2, kind: 'header', variant: 'default' } })
  })
  it('detects sharing across variants and resolves the captured slot by target and kind', async () => {
    const stories: WordStories = { version: 1, stories: [story('header', 'first', 'word/header1.xml')] }
    const { onSubmit } = await mount({ version: 1, sections: [
      sectionWith(slot('header', 'default', 'word/header1.xml')),
      sectionWith(slot('header', 'first', 'word/header1.xml'))
    ] }, 0, stories)
    // The selected default slot reuses the part the catalog recorded as first.
    expect(button('Make independent copy').disabled).toBe(false)
    await act(async () => button('Make independent copy').click())
    expect(onSubmit).toHaveBeenCalledWith({ type: 'wordRichStory',
      operation: { op: 'isolate', section: 0, kind: 'header', variant: 'default' } })
  })
  it('detects first-section and nonadjacent reuse, and refuses opaque or unshared sources', async () => {
    // Nonadjacent reuse across sections 1 and 3.
    const nonadjacent = await mount({ version: 1, sections: [
      sectionWith(slot('header', 'default', 'word/header1.xml')),
      sectionWith(),
      sectionWith(slot('header', 'default', 'word/header1.xml'))
    ] }, 2, { version: 1, stories: [story('header', 'default', 'word/header1.xml')] })
    expect(button('Make independent copy').disabled).toBe(false)
    await closeDialog()
    // First section and a later explicit owner.
    const firstSection = await mount({ version: 1, sections: [
      sectionWith(slot('header', 'default', 'word/header1.xml')),
      sectionWith(slot('header', 'default', 'word/header2.xml')),
      sectionWith(slot('header', 'default', 'word/header1.xml'))
    ] }, 0, { version: 1, stories: [story('header', 'default', 'word/header1.xml'),
      story('header', 'default', 'word/header2.xml')] })
    expect(button('Make independent copy').disabled).toBe(false)
    await closeDialog()
    // Opaque shared source stays read-only.
    await mount({ version: 1, sections: [
      sectionWith(slot('header', 'default', 'word/header1.xml')),
      sectionWith(slot('header', 'default', 'word/header1.xml'))
    ] }, 1, { version: 1, stories: [story('header', 'default', 'word/header1.xml', null)] })
    expect(button('Make independent copy').disabled).toBe(true)
    expect(nonadjacent.onSubmit).not.toHaveBeenCalled()
    expect(firstSection.onSubmit).not.toHaveBeenCalled()
  })
  it('offers section-scoped creation when no explicit slot exists, even with inherited content', async () => {
    const { onCreate } = await mount({ version: 1,
      sections: [sectionWith(slot('header', 'default', 'word/header1.xml')), sectionWith()] }, 1)
    expect(button('New story').disabled).toBe(false)
    await act(async () => button('New story').click())
    expect(onCreate).toHaveBeenCalledWith({ section: 1, kind: 'header', variant: 'default' })
  })
  it('refuses section-scoped creation over an explicit slot', async () => {
    await mount({ version: 1,
      sections: [sectionWith(), sectionWith(slot('header', 'default', 'word/header1.xml'))] }, 1)
    expect(button('New story').disabled).toBe(true)
  })
})
