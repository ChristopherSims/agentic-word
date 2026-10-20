/**
 * Scoped derived-publication bindings for Word fidelity saves.
 *
 * A compile derives package state that never belongs in the canonical
 * authored model: allocated note ids/part checksums (`WordNotes` publication
 * metadata from `compileNotes`) and verified image bindings (`WordImageBinding`
 * per trusted blockId). These values are captured separately from the exact
 * immutable authored model so a restart can rebind a save to the published
 * package without mutating (or re-hashing) the editor's snapshot. They are
 * provenance-checked on every use: note bindings must correspond to the
 * authored baseline and the source package bytes, and image bindings are only
 * accepted for blockIds the baseline already carries.
 */
import {
  isWordImageBinding, isWordNotes, isWordMixedParagraphPublication, isWordAnchoredPublication,
  type WordImageBinding, type WordNotes, type WordMixedParagraphPublication, type WordAnchoredPublication
} from '../../shared/ooxml-complex-content'
import { isWordAnchoredDrawingPublication, type WordAnchoredDrawingPublication } from '../../shared/ooxml-anchored-drawings'
import { isObjectParagraphPublication, type ObjectParagraphPublication } from './inline-objects'

export interface WordDerivedPublication {
  /** Derived note publication metadata (allocated ids, part checksums). */
  notes?: WordNotes
  /** Derived image bindings keyed by trusted canonical blockId. */
  images?: Record<string, WordImageBinding>
  /**
   * Derived mixed-image paragraph restart bindings keyed by trusted
   * blockId: the canonical→physical run segment map plus the published
   * paragraph binding. Keeps text editable across run splits, insertions
   * and deletions without a reimport; checksums pin every segment to the
   * published package bytes.
   */
  mixedParagraphs?: Record<string, WordMixedParagraphPublication>
  /** Derived standalone anchored-image bindings keyed by trusted blockId. */
  anchoredRuns?: Record<string, WordAnchoredPublication | WordAnchoredDrawingPublication>
  /** Authored-to-published inline run/slot correspondence, never canonical edits. */
  objectParagraphs?: Record<string, ObjectParagraphPublication>
}

/** Bounded string-keyed record check shared by the keyed derived maps. */
const keyedMap = (value: unknown, guard: (entry: unknown) => boolean): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > 10000) return false
  return entries.every(([blockId, entry]) => !!blockId.length && blockId.length <= 200 && guard(entry))
}

/** Fail-closed structural validation of a persisted derived publication. */
export function isWordDerivedPublication(value: unknown): value is WordDerivedPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const derived = value as Record<string, unknown>
  if (Object.keys(derived).some(key => !['notes', 'images', 'mixedParagraphs', 'anchoredRuns', 'objectParagraphs'].includes(key))) return false
  if (derived.notes !== undefined && !isWordNotes(derived.notes)) return false
  if (derived.images !== undefined && !keyedMap(derived.images, isWordImageBinding)) return false
  if (derived.mixedParagraphs !== undefined && !keyedMap(derived.mixedParagraphs, isWordMixedParagraphPublication)) return false
  if (derived.anchoredRuns !== undefined && !keyedMap(derived.anchoredRuns,
    entry => isWordAnchoredPublication(entry) || isWordAnchoredDrawingPublication(entry))) return false
  if (derived.objectParagraphs !== undefined && !keyedMap(derived.objectParagraphs, isObjectParagraphPublication)) return false
  return true
}
