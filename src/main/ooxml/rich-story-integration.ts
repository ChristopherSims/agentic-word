import { basename } from 'path'
import { createHash } from 'crypto'
import { canonicalModelJSON } from '../canonical-model'
import { importWordFidelity } from '../word-fidelity'
import { readZipParts, writeZipParts } from '../ooxml-zip'
import { isWordSections } from '../../shared/ooxml-sections'
import { isWordRichStories } from '../../shared/word-story-rich'
import {
  isWordRichStoryCatalogs, type WordRichStoryCatalogs, type WordRichStoryOperation
} from '../../shared/word-story-rich-request'
import { prepareCanonicalStructuralSectionChange } from './canonical-structural-preparation'
import { wordStoryRichContext } from './story-rich-authoring'
import { applyRichWordStoryEdit } from './story-rich-edit'
import { parseXml, namespace } from './xml'
import type { OoxmlZipPart } from '../ooxml-zip'

export function richStoryNamespace(parts: OoxmlZipPart[]): string {
  const document = parts.find(part => part.name === 'word/document.xml')
  const root = document && parseXml(document.data.toString()).children.find(node => node.type === 'tag')
  if (!root || !('name' in root)) throw new Error('Missing rich story document namespace')
  const prefix = root.name.includes(':') ? root.name.split(':')[0] : ''
  const value = namespace(root, prefix)
  if (!value) throw new Error('Missing rich story document namespace')
  return value
}

/** Source-owned selection projection; raw XML, part paths and rel IDs stay in main. */
export function readRichStoryCatalogs(parts: OoxmlZipPart[]): WordRichStoryCatalogs {
  const context = wordStoryRichContext(parts, richStoryNamespace(parts))
  const catalogs: WordRichStoryCatalogs = {
    styles: context.styles?.styles.filter(style => ['paragraph', 'character', 'table', 'numbering'].includes(style.type)).map(style => ({
      styleId: style.styleId, type: style.type as WordRichStoryCatalogs['styles'][number]['type'], ...(style.name ? { name: style.name } : {})
    })) ?? [],
    numbering: context.numbering?.nums.map(num => {
      const abstract = context.numbering!.abstracts.find(item => item.abstractNumId === num.abstractNumId)
      return { numId: num.numId, levels: abstract?.levels.length ?? 0 }
    }) ?? [],
    media: context.media.map(media => ({ checksum: media.checksum, mediaType: media.mediaType, label: basename(media.partName) }))
  }
  if (!isWordRichStoryCatalogs(catalogs)) throw new Error('Invalid rich story source catalogs')
  return catalogs
}

export function prepareRichStoryMutation(input: {
  bytes: Buffer; baseline: Record<string, unknown>; operation: WordRichStoryOperation; draftId: string
}): { model: Record<string, unknown>; bytes: Buffer } {
  const attrs = input.baseline.attrs as Record<string, unknown>
  const stories = attrs.wordStories ?? { version: 1, stories: [] }
  if (!isWordRichStories(stories)) throw new Error('Invalid captured rich story envelope')
  if (input.operation.op === 'create') {
    const sections = attrs.wordSections
    if (!isWordSections(sections)) throw new Error('Rich story creation requires captured section slots')
    if (stories.stories.some(story => story.kind === input.operation.kind && story.variant === input.operation.variant)) {
      throw new Error('Rich story slot already exists; choose update')
    }
    const prepared = prepareCanonicalStructuralSectionChange({
      bytes: input.bytes, baseline: input.baseline,
      expectedPackageHash: 'sha256:' + createHash('sha256').update(input.bytes).digest('hex'),
      expectedModelHash: 'sha256:' + createHash('sha256').update(JSON.stringify(input.baseline)).digest('hex'),
      intents: {
        newStories: [{ draftId: input.draftId,
          story: { kind: input.operation.kind, variant: input.operation.variant, model: input.operation.model },
          placements: sections.sections.map((_section, section) => ({
            section, kind: input.operation.kind, variant: input.operation.variant
          }))
        }],
        ...(input.operation.variant === 'even' ? { activateEvenStories: true } : {})
      }
    })
    const fresh = importWordFidelity(prepared.bytes)
    prepared.model.attrs = { ...(prepared.model.attrs as Record<string, unknown>),
      wordStoryFields: (fresh.attrs as Record<string, unknown>).wordStoryFields ?? null }
    return { model: canonicalModelJSON(prepared.model), bytes: prepared.bytes }
  }
  const matches = stories.stories.filter(story => story.kind === input.operation.kind && story.variant === input.operation.variant)
  if (matches.length !== 1 || !matches[0].partName) throw new Error('Rich story update requires an unambiguous captured slot')
  const parts = readZipParts(input.bytes)
  const context = wordStoryRichContext(parts, richStoryNamespace(parts))
  applyRichWordStoryEdit(parts, matches[0], input.operation.model, context)
  const bytes = writeZipParts(parts)
  const fresh = importWordFidelity(bytes)
  const freshStories = (fresh.attrs as Record<string, unknown>).wordStories
  if (!isWordRichStories(freshStories)) throw new Error('Rich story candidate lost its captured binding')
  const binding = freshStories.stories.find(story => story.partName === matches[0].partName)
  if (!binding) throw new Error('Rich story candidate lost its captured slot')
  const model = structuredClone(input.baseline)
  model.attrs = {
    ...attrs,
    wordStoryFields: (fresh.attrs as Record<string, unknown>).wordStoryFields ?? null,
    wordStories: { ...stories, stories: stories.stories.map(story => story === matches[0]
      ? { ...story, checksum: binding.checksum, model: input.operation.model } : story) }
  }
  return { model: canonicalModelJSON(model), bytes }
}
