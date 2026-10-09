import { createHash } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'
import { isWordRichStories } from '../../shared/word-story-rich'
import { storyFieldBlockIdsForScheme } from '../../shared/word-story-fields'
import type { WordStoryFieldBaseline } from './story-field-preparation'
import { importWordStoryFields } from './fields'
import { children, name, parseXml } from './xml'

/** Allocate field identities from the trusted captured part, never request input. */
export function capturedStoryFieldBaselines(parts: OoxmlZipPart[], value: unknown): WordStoryFieldBaseline[] {
  if (value == null) return []
  if (!isWordRichStories(value)) throw new Error('Invalid captured story catalog')
  return value.stories.map(story => {
    if (!story.partName || !story.checksum) throw new Error('Story field operations require captured story bindings')
    const part = parts.find(item => item.name === story.partName)
    if (!part || story.checksum !== 'sha256:' + createHash('sha256').update(part.data).digest('hex')) {
      throw new Error('Story field source binding is stale')
    }
    const xml = part.data.toString('utf8')
    const roots = parseXml(xml).children.filter(node => node.type === 'tag')
    if (roots.length !== 1 || name(roots[0]) !== (story.kind === 'header' ? 'w:hdr' : 'w:ftr')) {
      throw new Error('Invalid captured story root')
    }
    const blocks = children(roots[0]).filter(node => name(node) && name(node) !== 'w:sectPr')
    const blockIds = storyFieldBlockIdsForScheme(blocks.length, 'annotation', story.kind, story.variant)
    return {
      scope: { scope: 'story', kind: story.kind, variant: story.variant, partName: story.partName },
      blockIds, fields: importWordStoryFields(xml, blockIds)
    }
  })
}
