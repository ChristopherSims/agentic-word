// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeCommentBodyEditor } from '../../src/renderer/components/NativeCommentBodyEditor'
import {
  COMMENT_BODY_INLINE_LIMIT, COMMENT_BODY_PARAGRAPH_LIMIT, flattenWordCommentBody,
  isWordCommentBody, plainTextWordCommentBody, type WordCommentBody
} from '../../src/shared/ooxml-comment-body'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let container: HTMLDivElement
const changed = vi.fn()

async function setup(initial = plainTextWordCommentBody('Hello')) {
  changed.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  function Host() {
    const [body, setBody] = useState(initial)
    return <NativeCommentBodyEditor value={body} onChange={next => { changed(next); setBody(next) }} />
  }
  await act(async () => root!.render(<Host />))
}
const button = (label: string) => Array.from(container.querySelectorAll('button'))
  .find(candidate => candidate.textContent?.trim() === label)!
const click = async (label: string) => { await act(async () => button(label).click()) }
const latest = (): WordCommentBody => changed.mock.calls.at(-1)![0]

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
})

describe('typed native comment body editor', () => {
  it('edits marks without mutating the caller or exposing captured XML attributes', async () => {
    const body = plainTextWordCommentBody('Hello')
    body.paragraphs[0].attributes = 'w14:paraId="00000001"'
    await setup(body)
    expect(button('Remove paragraph 1').disabled).toBe(true)
    await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
    expect(latest().paragraphs[0].inlines[0]).toMatchObject({ kind: 'text', text: 'Hello', bold: true })
    expect(latest().paragraphs[0].attributes).toBe(body.paragraphs[0].attributes)
    expect(body.paragraphs[0].inlines[0]).toMatchObject({ bold: false })
    expect(container.textContent).not.toContain('w14:paraId')
  })

  it('authors tabs, line breaks and separate paragraphs with an exact plain projection', async () => {
    await setup()
    await click('Add tab to paragraph 1')
    await click('Add line break to paragraph 1')
    await click('Add body paragraph')
    expect(isWordCommentBody(latest())).toBe(true)
    expect(flattenWordCommentBody(latest())).toBe('Hello\t\n\n')
    await click('Remove piece 1.2')
    expect(flattenWordCommentBody(latest())).toBe('Hello\n\n')
  })

  it('disables extra inline pieces at the shared bound', async () => {
    const body = plainTextWordCommentBody('')
    body.paragraphs[0].inlines = Array.from({ length: COMMENT_BODY_INLINE_LIMIT }, () => ({ kind: 'tab' }))
    await setup(body)
    expect(button('Add text to paragraph 1').disabled).toBe(true)
    expect(button('Add tab to paragraph 1').disabled).toBe(true)
    expect(button('Add line break to paragraph 1').disabled).toBe(true)
    await click('Remove piece 1.1')
    expect(button('Add text to paragraph 1').disabled).toBe(false)
  })

  it('edits text color, font size and paragraph alignment through typed controls', async () => {
    await setup(plainTextWordCommentBody('Hello'))
    const fill = async (label: string, value: string) => {
      const input = Array.from(container.querySelectorAll('input')).find(node => {
        const id = node.getAttribute('id')
        return id && Array.from(container.querySelectorAll('label')).some(candidate =>
          candidate.htmlFor === id && candidate.textContent === label)
      })!
      expect(input, label).toBeTruthy()
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await fill('Text color 1.1 (hex)', 'FF0000')
    expect(latest().paragraphs[0].inlines[0]).toMatchObject({ color: 'FF0000' })
    await fill('Font size 1.1 (pt)', '14')
    expect(latest().paragraphs[0].inlines[0]).toMatchObject({ fontSize: 28 })
    // Invalid property text never reaches the model; the editor explains why.
    const calls = changed.mock.calls.length
    await fill('Text color 1.1 (hex)', 'red')
    expect(changed.mock.calls.length).toBe(calls)
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/hex/)
    await fill('Text color 1.1 (hex)', '')
    expect((latest().paragraphs[0].inlines[0] as { color?: unknown }).color).toBeUndefined()
    // Paragraph alignment: the four source-proven values plus "inherited".
    const combobox = container.querySelector('[role="combobox"]')!
    await act(async () => combobox.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    const center = Array.from(document.querySelectorAll('[role="option"]'))
      .find(node => node.textContent === 'Center')!
    await act(async () => center.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(latest().paragraphs[0].alignment).toBe('center')
    expect(isWordCommentBody(latest())).toBe(true)
    await act(async () => container.querySelector('[role="combobox"]')!
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    const inherit = Array.from(document.querySelectorAll('[role="option"]'))
      .find(node => node.textContent === 'No alignment (inherited)')!
    await act(async () => inherit.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(latest().paragraphs[0].alignment).toBeUndefined()
  })

  it('keeps at least one paragraph and refuses more than the shared paragraph bound', async () => {
    const body = plainTextWordCommentBody('')
    body.paragraphs = Array.from({ length: COMMENT_BODY_PARAGRAPH_LIMIT },
      () => ({ kind: 'paragraph', attributes: null, inlines: [] }))
    await setup(body)
    expect(button('Add body paragraph').disabled).toBe(true)
    await click('Remove paragraph 1')
    expect(button('Add body paragraph').disabled).toBe(false)
  })
})
