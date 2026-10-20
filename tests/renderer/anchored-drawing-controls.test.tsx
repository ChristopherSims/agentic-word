// @vitest-environment jsdom
/**
 * AnchoredDrawingControls: the bounded anchored placement editor emits only
 * validated `WordAnchorEdit` payloads (never polygon wraps, never unbounded
 * distances). Unit test of renderer behavior, wired by the parent.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { AnchoredDrawingControls } from '../../src/renderer/components/AnchoredDrawingControls'
import { isWordAnchorEdit, pixelsToEmu, type WordAnchorEdit } from '../../src/shared/ooxml-complex-content'
import {
  isWordAnchoredStructuralEdit, type WordAnchoredStructuralEdit
} from '../../src/shared/ooxml-anchored-drawings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const baseProps = () => ({
  wrap: 'square' as const,
  behindDoc: false,
  wrapText: 'bothSides' as const,
  distance: { top: 1, bottom: 1, left: 1, right: 1 },
  effectExtent: { left: 0, top: 2, right: 0, bottom: 0 }
})

function render(props: Partial<Parameters<typeof AnchoredDrawingControls>[0]> = {}) {
  const onApply = vi.fn()
  act(() => {
    root = createRoot(container)
    root.render(<AnchoredDrawingControls {...baseProps()} onApply={onApply} {...props} />)
  })
  return onApply
}

const click = (element: Element) => act(() => {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
})

const setValue = (element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string,
  event: string) => act(() => {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value)
  element.dispatchEvent(new Event(event, { bubbles: true }))
})

// React backs checkbox onChange with the click event; jsdom toggles
// `checked` on click, so clicking is enough to reach the desired state.
const setChecked = (element: HTMLInputElement, checked: boolean) => act(() => {
  if (element.checked !== checked) element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
})

describe('AnchoredDrawingControls', () => {
  it('keeps captured polygon provenance until an explicit safe-wrap downgrade', () => {
    const onApply = render({ capturedPolygonWrap: 'tight' })
    click(container.querySelector('button')!)
    expect(onApply.mock.calls[0][0].wrap).toBeUndefined()
    const keep = container.querySelector('input[aria-label="Keep captured polygon wrapping"]') as HTMLInputElement
    click(keep)
    click(container.querySelector('button')!)
    expect(onApply.mock.calls[1][0].wrap).toBe('square')
  })
  it('offers only polygon-free wrap modes', () => {
    render()
    const select = container.querySelector('select[aria-label="Wrap mode"]') as HTMLSelectElement
    expect([...select.options].map(option => option.value)).toEqual(['none', 'square', 'topAndBottom'])
  })

  it('emits a validated bounded edit for changed distances and wrap', () => {
    const onApply = render()
    const wrap = container.querySelector('select[aria-label="Wrap mode"]') as HTMLSelectElement
    setValue(wrap, 'topAndBottom', 'change')
    const top = container.querySelector('input[aria-label="distance-top"]') as HTMLInputElement
    setValue(top, '5', 'input')
    click(container.querySelector('button')!)
    expect(onApply).toHaveBeenCalledTimes(1)
    const edit = onApply.mock.calls[0][0] as WordAnchorEdit
    expect(isWordAnchorEdit(edit)).toBe(true)
    expect(edit.wrap).toBe('topAndBottom')
    expect(edit.wrapText).toBeUndefined()
    expect(edit.distance).toEqual({ top: pixelsToEmu(5) })
    expect(edit.effectExtent).toBeUndefined()
  })

  it('shows the wrap side selection only for square mode', () => {
    render()
    expect(container.querySelector('select[aria-label="Wrap side"]')).not.toBeNull()
    const wrap = container.querySelector('select[aria-label="Wrap mode"]') as HTMLSelectElement
    setValue(wrap, 'none', 'change')
    expect(container.querySelector('select[aria-label="Wrap side"]')).toBeNull()
  })

  it('refuses out-of-budget values and emits nothing', () => {
    const onApply = render()
    const top = container.querySelector('input[aria-label="distance-top"]') as HTMLInputElement
    setValue(top, '100000', 'input')
    click(container.querySelector('button')!)
    expect(onApply).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')!.textContent).toMatch(/distance top/)
  })

  it('emits an empty bounded edit when nothing changed', () => {
    const onApply = render()
    click(container.querySelector('button')!)
    const edit = onApply.mock.calls[0][0] as WordAnchorEdit
    expect(edit).toEqual({ version: 1 })
    expect(isWordAnchorEdit(edit)).toBe(true)
  })

  it('respects the disabled state', () => {
    render({ disabled: true })
    expect((container.querySelector('button') as HTMLButtonElement).disabled).toBe(true)
    expect((container.querySelector('select[aria-label="Wrap mode"]') as HTMLSelectElement).disabled).toBe(true)
  })
})

describe('AnchoredDrawingControls polygon wrap authoring', () => {
  const closedPoints = '0,0\n1905000,0\n1905000,952500\n0,0'
  const enablePolygon = (mode: string) => {
    const select = container.querySelector('select[aria-label="Polygon wrap mode"]') as HTMLSelectElement
    setValue(select, mode, 'change')
    setValue(container.querySelector('input[aria-label="polygon-width"]') as HTMLInputElement, '1905000', 'input')
    setValue(container.querySelector('input[aria-label="polygon-height"]') as HTMLInputElement, '952500', 'input')
    setValue(container.querySelector('textarea[aria-label="Polygon points"]') as HTMLTextAreaElement,
      closedPoints, 'change')
  }

  it('emits a validated authored tight polygon', () => {
    const onApply = render()
    enablePolygon('tight')
    click(container.querySelector('button')!)
    expect(onApply).toHaveBeenCalledTimes(1)
    const structural = onApply.mock.calls[0][1] as WordAnchoredStructuralEdit
    expect(isWordAnchoredStructuralEdit(structural)).toBe(true)
    expect(structural.wrap).toBe('tight')
    expect(structural.polygon).toEqual({ width: 1905000, height: 952500,
      points: [{ x: 0, y: 0 }, { x: 1905000, y: 0 }, { x: 1905000, y: 952500 }, { x: 0, y: 0 }] })
  })

  it('refuses an unclosed polygon and emits nothing', () => {
    const onApply = render()
    enablePolygon('tight')
    setValue(container.querySelector('textarea[aria-label="Polygon points"]') as HTMLTextAreaElement,
      '0,0\n1905000,0\n1905000,952500\n0,952500', 'change')
    click(container.querySelector('button')!)
    expect(onApply).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')!.textContent).toMatch(/closed/)
  })

  it('clears an authored polygon with an explicit safe wrap downgrade', () => {
    const onApply = render({ polygon: { version: 1, wrap: 'tight',
      polygon: { width: 1905000, height: 952500,
        points: [{ x: 0, y: 0 }, { x: 1905000, y: 0 }, { x: 1905000, y: 952500 }, { x: 0, y: 0 }] } } })
    const select = container.querySelector('select[aria-label="Polygon wrap mode"]') as HTMLSelectElement
    setValue(select, '', 'change')
    click(container.querySelector('button')!)
    const structural = onApply.mock.calls[0][1] as WordAnchoredStructuralEdit
    expect(isWordAnchoredStructuralEdit(structural)).toBe(true)
    expect(structural.polygon).toBeNull()
    expect(structural.wrap).toBe('square')
  })
})

describe('AnchoredDrawingControls visual effects', () => {
  it('emits a validated bounded glow + outer shadow', () => {
    const onApply = render()
    setChecked(container.querySelector('input[aria-label="Glow enabled"]') as HTMLInputElement, true)
    setValue(container.querySelector('input[aria-label="Glow color"]') as HTMLInputElement, '00FF00', 'input')
    setValue(container.querySelector('input[aria-label="glow-radius"]') as HTMLInputElement, '6', 'input')
    setChecked(container.querySelector('input[aria-label="Shadow enabled"]') as HTMLInputElement, true)
    setValue(container.querySelector('input[aria-label="shadow-direction"]') as HTMLInputElement, '90', 'input')
    click(container.querySelector('button')!)
    expect(onApply).toHaveBeenCalledTimes(1)
    const structural = onApply.mock.calls[0][1] as WordAnchoredStructuralEdit
    expect(isWordAnchoredStructuralEdit(structural)).toBe(true)
    expect(structural.effects).toEqual({ version: 1,
      glow: { color: { hex: '00FF00', alpha: 100000 }, radiusEmu: pixelsToEmu(6) },
      outerShadow: { color: { hex: '000000', alpha: 50000 }, blurRadiusEmu: pixelsToEmu(4),
        distanceEmu: pixelsToEmu(3), direction: 5400000 } })
  })

  it('refuses an invalid effect color and emits nothing', () => {
    const onApply = render()
    setChecked(container.querySelector('input[aria-label="Glow enabled"]') as HTMLInputElement, true)
    setValue(container.querySelector('input[aria-label="Glow color"]') as HTMLInputElement, 'GGGGGG', 'input')
    click(container.querySelector('button')!)
    expect(onApply).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')!.textContent).toMatch(/hex color/)
  })

  it('refuses an out-of-range shadow direction', () => {
    const onApply = render()
    setChecked(container.querySelector('input[aria-label="Shadow enabled"]') as HTMLInputElement, true)
    setValue(container.querySelector('input[aria-label="shadow-direction"]') as HTMLInputElement, '400', 'input')
    click(container.querySelector('button')!)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('clears existing effects with an explicit null', () => {
    const onApply = render({ effects: { version: 1,
      glow: { color: { hex: 'FFD700', alpha: 80000 }, radiusEmu: 47625 } } })
    setChecked(container.querySelector('input[aria-label="Glow enabled"]') as HTMLInputElement, false)
    click(container.querySelector('button')!)
    const structural = onApply.mock.calls[0][1] as WordAnchoredStructuralEdit
    expect(isWordAnchoredStructuralEdit(structural)).toBe(true)
    expect(structural.effects).toBeNull()
  })
})
