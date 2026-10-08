import { describe, expect, it } from 'vitest'
import { capturePlanningWindow } from '../../src/main/document-context-planner'
describe('bounded canonical planning windows', () => {
  it('covers large documents by exact top-level offsets without losing target identities', () => {
    const model = { type: 'doc', content: Array.from({ length: 300 }, (_, index) => ({
      type: 'paragraph', attrs: { blockId: 'block_' + index }, content: [{ type: 'text', text: 'Text ' + index }]
    })) }
    const ids: string[] = []
    let offset: number | null = 0
    while (offset !== null) {
      const window = capturePlanningWindow(model, offset, 32)
      expect(JSON.stringify(window).length).toBeLessThanOrEqual(10000)
      ids.push(...window.blocks.map(block => block.blockId!))
      offset = window.window.nextOffset
    }
    expect(ids).toEqual(model.content.map(node => node.attrs.blockId))
  })
  it('refuses invalid offsets and keeps absolute heading/table indexes', () => {
    const model = { type: 'doc', content: [{ type: 'paragraph' },
      { type: 'heading', attrs: { blockId: 'heading', level: 1 } }] }
    expect(capturePlanningWindow(model, 1, 1).outline[0].blockIndex).toBe(1)
    expect(() => capturePlanningWindow(model, -1)).toThrow()
  })
})
