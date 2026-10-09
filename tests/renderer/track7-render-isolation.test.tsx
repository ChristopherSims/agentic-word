// @vitest-environment jsdom
/**
 * Track-7 render isolation: the owned editor components must be React.memo
 * boundaries so a parent re-render driven by per-keystroke `documentContent`
 * store updates (App.tsx subscribes to it) does not re-render the MUI-heavy
 * toolbar, tab bar, editor panel, or footnote section. Their own selective
 * store/editor subscriptions keep them correct independently of memoization.
 *
 * Behavioral parity for the memoized FootnotesSection (still updates on
 * real transactions) is covered by footnote-panel-authority.test.tsx.
 */
import { describe, it, expect } from 'vitest'
import type { FC } from 'react'
import { Toolbar } from '../../src/renderer/components/Toolbar'
import { TabBar } from '../../src/renderer/components/TabBar'
import { FootnotesSection } from '../../src/renderer/components/Footnotes'
import { EditorPanel } from '../../src/renderer/components/EditorPanel'

const asMemo = (component: unknown): { $$typeof: symbol; type: unknown } => {
  expect(typeof component).toBe('object')
  const memo = component as { $$typeof?: symbol; type?: unknown }
  expect(memo.$$typeof).toBe(Symbol.for('react.memo'))
  expect(typeof memo.type).toBe('function')
  return memo as { $$typeof: symbol; type: unknown }
}

describe('owned components are memo boundaries (typing re-render isolation)', () => {
  it('Toolbar, TabBar, FootnotesSection and EditorPanel are React.memo wrapped', () => {
    const toolbar = asMemo(Toolbar)
    const tabBar = asMemo(TabBar)
    const footnotes = asMemo(FootnotesSection)
    const panel = asMemo(EditorPanel)
    // Default shallow-equal memo compare: parent re-renders with referentially
    // stable props (editor instance, useCallback handlers, or no props) bail out.
    expect((toolbar as unknown as { compare?: unknown }).compare ?? null).toBeNull()
    expect((tabBar as unknown as { compare?: unknown }).compare ?? null).toBeNull()
    expect((footnotes as unknown as { compare?: unknown }).compare ?? null).toBeNull()
    expect((panel as unknown as { compare?: unknown }).compare ?? null).toBeNull()
  })

  it('memo display names stay debuggable', () => {
    for (const [name, component] of Object.entries({ Toolbar, TabBar, FootnotesSection, EditorPanel })) {
      expect((component as unknown as { displayName?: string }).displayName).toBe(name)
    }
  })

  it('EditorPanel still takes no props (memo cannot hide required inputs)', () => {
    // If EditorPanel ever gains props, the memo boundary must be re-evaluated.
    expect(((EditorPanel as unknown as { type: FC }).type as FC).length).toBeLessThanOrEqual(1)
  })
})
