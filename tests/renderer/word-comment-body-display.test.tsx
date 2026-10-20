// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { WordCommentBodyDisplay } from '../../src/renderer/components/WordCommentBodyDisplay'
import { plainTextWordCommentBody } from '../../src/shared/ooxml-comment-body'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let container: HTMLDivElement
async function render(content: ReactNode) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root!.render(content))
}
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
})

describe('source-owned comment body display', () => {
  it('renders supported marks without turning source metadata into DOM attributes', async () => {
    const body = plainTextWordCommentBody('Marked')
    body.paragraphs[0].attributes = 'onclick="not-application-code"'
    const inline = body.paragraphs[0].inlines[0]
    if (inline.kind !== 'text') throw new Error('Missing text')
    Object.assign(inline, { bold: true, italic: true, underline: true, strike: true })
    await render(<WordCommentBodyDisplay body={body} text="Marked" />)
    const text = Array.from(container.querySelectorAll('span')).find(span => span.textContent === 'Marked' && !span.children.length)!
    expect(text.style.fontWeight).toBe('700')
    expect(text.style.fontStyle).toBe('italic')
    expect(text.style.textDecoration).toBe('underline line-through')
    expect(container.querySelector('[onclick]')).toBeNull()
  })

  it('renders paragraphs, tabs, breaks and literal untrusted text safely', async () => {
    const body = plainTextWordCommentBody('<img src=x>\nSecond')
    body.paragraphs[0].inlines.push({ kind: 'tab' }, { kind: 'break' })
    await render(<WordCommentBodyDisplay body={body} text={'<img src=x>\t\n\nSecond'} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('<img src=x>')
    expect(container.textContent).toContain('Second')
    expect(container.querySelectorAll('br')).toHaveLength(1)
  })

  it('uses plain text when rich data does not describe the exact canonical text', async () => {
    const body = plainTextWordCommentBody('Stale')
    await render(<WordCommentBodyDisplay body={body} text="Current" />)
    expect(container.textContent).toBe('Current')
    expect(container.querySelector('[data-testid="word-comment-body-display"]')).toBeNull()
  })

  it('shows source-owned color, half-point font size and paragraph alignment', async () => {
    const body = plainTextWordCommentBody('Styled')
    body.paragraphs[0].alignment = 'both'
    const inline = body.paragraphs[0].inlines[0]
    if (inline.kind !== 'text') throw new Error('Missing text')
    inline.color = '336699'
    inline.fontSize = 28
    await render(<WordCommentBodyDisplay body={body} text="Styled" />)
    const text = Array.from(container.querySelectorAll('span')).find(span => span.textContent === 'Styled' && !span.children.length)!
    expect(text.style.color).toBe('rgb(51, 102, 153)')
    expect(text.style.fontSize).toBe('14pt')
    expect(text.parentElement!.style.textAlign).toBe('justify')
  })
})
