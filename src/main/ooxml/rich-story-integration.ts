import { basename } from 'path'
import { createHash } from 'crypto'
import { canonicalModelJSON } from '../canonical-model'
import { importWordFidelity } from '../word-fidelity'
import { readZipParts, writeZipParts } from '../ooxml-zip'
import { effectiveStorySlots, isWordSections, type WordSections } from '../../shared/ooxml-sections'
import { isWordRichStories, isWordStoryRichModel } from '../../shared/word-story-rich'
import { isBlankWordStoryModel, type WordStory } from '../../shared/word-stories'
import {
  isWordRichStoryCatalogs, isWordRichStoryOperation, type WordRichStoryCatalogs, type WordRichStoryOperation
} from '../../shared/word-story-rich-request'
import {
  prepareCanonicalStructuralSectionChange, type CanonicalStoryDraft, type CanonicalStructuralIntents
} from './canonical-structural-preparation'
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

const sameSlot = (slot: { kind: string; variant: string }, kind: string, variant: string): boolean =>
  slot.kind === kind && slot.variant === variant

/** A captured story for a part, resolved by part identity and kind (variant may differ). */
function capturedStoryFor(stories: { stories: WordStory[] }, target: string, kind: 'header' | 'footer'): WordStory | undefined {
  return stories.stories.find(story => story.partName === target && story.kind === kind)
}

/** Every explicit section slot referencing a part, across all kinds and variants. */
function explicitStoryOwners(sections: WordSections, target: string):
  Array<{ section: number; kind: string; variant: string }> {
  const owners: Array<{ section: number; kind: string; variant: string }> = []
  sections.sections.forEach((section, index) => {
    for (const slot of section.stories || []) {
      if (slot.target === target) owners.push({ section: index, kind: slot.kind, variant: slot.variant })
    }
  })
  return owners
}

const blankStoryModel = (): Record<string, unknown> => ({ type: 'doc', content: [] })

export function prepareRichStoryMutation(input: {
  bytes: Buffer; baseline: Record<string, unknown>; operation: WordRichStoryOperation; draftId: string
}): { model: Record<string, unknown>; bytes: Buffer } {
  if (!isWordRichStoryOperation(input.operation)) throw new Error('Invalid rich story operation')
  const operation = input.operation
  const attrs = input.baseline.attrs as Record<string, unknown>
  const stories = attrs.wordStories ?? { version: 1, stories: [] }
  if (!isWordRichStories(stories)) throw new Error('Invalid captured rich story envelope')

  // Source-pinned structural publication over the accepted baseline; the
  // section/story/field catalogs are always re-derived from the candidate
  // bytes so no stale reference survives a structural change.
  const publishStructural = (intents: CanonicalStructuralIntents): { model: Record<string, unknown>; bytes: Buffer } => {
    const prepared = prepareCanonicalStructuralSectionChange({
      bytes: input.bytes, baseline: input.baseline,
      expectedPackageHash: 'sha256:' + createHash('sha256').update(input.bytes).digest('hex'),
      expectedModelHash: 'sha256:' + createHash('sha256').update(JSON.stringify(input.baseline)).digest('hex'),
      intents
    })
    const fresh = importWordFidelity(prepared.bytes)
    prepared.model.attrs = { ...(prepared.model.attrs as Record<string, unknown>),
      wordSections: (fresh.attrs as Record<string, unknown>).wordSections,
      wordStories: (fresh.attrs as Record<string, unknown>).wordStories ?? null,
      wordStoryFields: (fresh.attrs as Record<string, unknown>).wordStoryFields ?? null }
    return { model: canonicalModelJSON(prepared.model), bytes: prepared.bytes }
  }

  if (operation.op === 'link' || operation.op === 'unlink') {
    const sections = attrs.wordSections
    if (!isWordSections(sections) || operation.section < 1 || operation.section >= sections.sections.length) {
      throw new Error('Story link/unlink requires a captured section after the first')
    }
    const effective = effectiveStorySlots(sections, operation.section)
      .find(slot => sameSlot(slot, operation.kind, operation.variant))
    const previous = effectiveStorySlots(sections, operation.section - 1)
      .find(slot => sameSlot(slot, operation.kind, operation.variant))
    const target = structuredClone(sections)
    let newStories: CanonicalStoryDraft[] | undefined
    if (operation.op === 'link') {
      if (!sections.sections[operation.section].stories
        ?.some(slot => sameSlot(slot, operation.kind, operation.variant))) {
        throw new Error('Story already inherits from previous')
      }
      target.sections[operation.section].stories =
        (target.sections[operation.section].stories || [])
          .filter(slot => !sameSlot(slot, operation.kind, operation.variant))
    } else {
      if (effective && effective.target !== previous?.target) throw new Error('Story is not linked to the previous section')
      const source = effective && capturedStoryFor(stories, effective.target, operation.kind)
      if (effective && (!source || !source.partName)) throw new Error('Story unlink requires an unambiguous captured source')
      newStories = [{ draftId: input.draftId,
        story: source && source.partName ? { ...source, variant: operation.variant } :
          { kind: operation.kind, variant: operation.variant, model: blankStoryModel() },
        ...(source && source.partName ? { cloneOf: source.partName } : {}),
        placements: [{ section: operation.section, kind: operation.kind, variant: operation.variant }] }]
    }
    return publishStructural({ sections: target, ...(newStories ? { newStories } : {}) })
  }

  if (operation.op === 'suppress') {
    const sections = attrs.wordSections
    if (!isWordSections(sections) || operation.section < 1 || operation.section >= sections.sections.length) {
      throw new Error('Story suppression requires a captured section after the first')
    }
    const effective = effectiveStorySlots(sections, operation.section)
      .find(slot => sameSlot(slot, operation.kind, operation.variant))
    const previous = effectiveStorySlots(sections, operation.section - 1)
      .find(slot => sameSlot(slot, operation.kind, operation.variant))
    // Fail closed on unknown (no effective story), unlinked (own explicit
    // reference) and blank sources: suppression replaces a nonblank inherited
    // story with an explicit blank boundary.
    if (!effective || effective.target !== previous?.target) {
      throw new Error('Story suppression requires an inherited story')
    }
    const source = capturedStoryFor(stories, effective.target, operation.kind)
    if (!source || !isWordStoryRichModel(source.model)) {
      throw new Error('Story suppression requires a supported captured source')
    }
    if (isBlankWordStoryModel(source.model)) throw new Error('Story is already blank; nothing to suppress')
    return publishStructural({ newStories: [{ draftId: input.draftId,
      story: { kind: operation.kind, variant: operation.variant, model: blankStoryModel() },
      placements: [{ section: operation.section, kind: operation.kind, variant: operation.variant }] }] })
  }

  if (operation.op === 'isolate') {
    const sections = attrs.wordSections
    if (!isWordSections(sections) || operation.section < 0 || operation.section >= sections.sections.length) {
      throw new Error('Story isolation requires a captured section')
    }
    const effective = effectiveStorySlots(sections, operation.section)
      .find(slot => sameSlot(slot, operation.kind, operation.variant))
    if (!effective) throw new Error('Story isolation requires an effective captured story')
    const source = capturedStoryFor(stories, effective.target, operation.kind)
    if (!source || !source.partName || !source.relationshipId || !source.checksum) {
      throw new Error('Story isolation requires a captured top-level Word story part')
    }
    if (!isWordStoryRichModel(source.model)) {
      throw new Error('Unsupported story content is preserved read-only; cannot isolate it')
    }
    // Exact byte clone of the source part into the selected slot; every other
    // explicit reference (including the first section and nonadjacent owners)
    // is left untouched. Downstream sections keep inheriting up to the next
    // explicit reference.
    return publishStructural({ newStories: [{ draftId: input.draftId,
      story: { ...source, variant: operation.variant },
      cloneOf: source.partName,
      placements: [{ section: operation.section, kind: operation.kind, variant: operation.variant }] }] })
  }

  if (operation.op === 'create') {
    const sections = attrs.wordSections
    if (!isWordSections(sections)) throw new Error('Rich story creation requires captured section slots')
    const draft: CanonicalStoryDraft = { draftId: input.draftId,
      story: { kind: operation.kind, variant: operation.variant, model: operation.model },
      placements: [] }
    const section = operation.section
    if (section === undefined) {
      // Legacy global creation keeps its behavior, including even activation.
      if (stories.stories.some(story => story.kind === operation.kind && story.variant === operation.variant)) {
        throw new Error('Rich story slot already exists; choose update')
      }
      draft.placements = sections.sections.map((_section, index) => ({
        section: index, kind: operation.kind, variant: operation.variant
      }))
      return publishStructural({ newStories: [draft],
        ...(operation.variant === 'even' ? { activateEvenStories: true } : {}) })
    }
    if (!Number.isInteger(section) || section < 0 || section >= sections.sections.length) {
      throw new Error('Invalid story section')
    }
    // Section-scoped creation writes only the selected section's explicit
    // placement (inherited content may be replaced) and never activates the
    // first-page or even-page flags.
    if (sections.sections[section].stories?.some(slot => sameSlot(slot, operation.kind, operation.variant))) {
      throw new Error('Selected section already references this story variant; choose update or isolate')
    }
    draft.placements = [{ section, kind: operation.kind, variant: operation.variant }]
    return publishStructural({ newStories: [draft] })
  }

  if (operation.op !== 'update') throw new Error('Unsupported rich story operation')
  let target: string | undefined
  if (operation.section !== undefined) {
    const sections = attrs.wordSections
    if (!isWordSections(sections) || operation.section >= sections.sections.length) throw new Error('Invalid story section')
    const effective = effectiveStorySlots(sections, operation.section)
      .find(slot => sameSlot(slot, operation.kind, operation.variant))
    const previous = operation.section > 0 ? effectiveStorySlots(sections, operation.section - 1)
      .find(slot => sameSlot(slot, operation.kind, operation.variant)) : undefined
    if (!effective || effective.declaredBy !== operation.section || effective.target === previous?.target) {
      throw new Error('Unlink this story from the previous section before editing it')
    }
    target = effective.target
    // Sharing is a property of the source part across every kind and variant;
    // a part reused by any other explicit owner must be isolated first.
    if (explicitStoryOwners(sections, target).some(owner =>
      owner.section !== operation.section || owner.kind !== operation.kind || owner.variant !== operation.variant)) {
      throw new Error('Story part is shared by another explicit section; refusing a section-specific content edit')
    }
  }
  const matches = target === undefined
    ? stories.stories.filter(story => story.kind === operation.kind && story.variant === operation.variant)
    : stories.stories.filter(story => story.kind === operation.kind && story.partName === target)
  if (matches.length !== 1 || !matches[0].partName) throw new Error('Rich story update requires an unambiguous captured slot')
  const parts = readZipParts(input.bytes)
  const context = wordStoryRichContext(parts, richStoryNamespace(parts))
  applyRichWordStoryEdit(parts, matches[0], operation.model, context)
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
      ? { ...story, checksum: binding.checksum, model: operation.model } : story) }
  }
  return { model: canonicalModelJSON(model), bytes }
}
