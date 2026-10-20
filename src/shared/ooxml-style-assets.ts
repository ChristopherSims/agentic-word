import { isWordThemeColorTransformList, type WordThemeColorTransform } from './ooxml-style-authoring'

/** Read-only, source-derived catalog projection used by reviewed style authoring. */
export interface WordStyleAssets {
  version: 1
  numbering: Record<string, unknown> | null
  theme: {
    partName: string
    checksum: string
    colors: Record<string, string>
    colorTransforms?: Record<string, WordThemeColorTransform[]>
    fonts: Record<string, unknown>
  } | null
}

export function isWordStyleAssets(value: unknown): value is WordStyleAssets {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const object = value as Record<string, unknown>
  if (object.version !== 1 || Object.keys(object).some(key => !['version', 'numbering', 'theme'].includes(key))) return false
  let nodes = 0
  const json = (entry: unknown, depth = 0): boolean => {
    if (++nodes > 100000 || depth > 24) return false
    if (entry === null || typeof entry === 'boolean') return true
    if (typeof entry === 'number') return Number.isFinite(entry)
    if (typeof entry === 'string') return entry.length <= 4096
    if (Array.isArray(entry)) return entry.every(child => json(child, depth + 1))
    return !!entry && typeof entry === 'object' && Object.entries(entry).every(([key, child]) =>
      key.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(key) && json(child, depth + 1))
  }
  if (!json(value)) return false
  if (object.numbering !== null) {
    const numbering = object.numbering as Record<string, unknown> | undefined
    if (!numbering || Array.isArray(numbering) || numbering.version !== 1 ||
      !/^sha256:[a-f0-9]{64}$/.test(String(numbering.checksum)) ||
      !Array.isArray(numbering.abstracts) || !Array.isArray(numbering.nums)) return false
  }
  if (object.theme !== null) {
    const theme = object.theme as Record<string, unknown> | undefined
    if (!theme || Array.isArray(theme) || Object.keys(theme).some(key => !['partName', 'checksum', 'colors', 'colorTransforms', 'fonts'].includes(key)) ||
      typeof theme.partName !== 'string' || !/^word\/[A-Za-z0-9_.\/-]+\.xml$/.test(theme.partName) ||
      theme.partName.split('/').includes('..') || !/^[a-f0-9]{64}$/.test(String(theme.checksum))) return false
    if (!theme.colors || Array.isArray(theme.colors) || typeof theme.colors !== 'object' ||
      !Object.values(theme.colors).every(color => typeof color === 'string' && /^[a-f0-9]{6}$/i.test(color))) return false
    if (!theme.fonts || Array.isArray(theme.fonts) || typeof theme.fonts !== 'object') return false
    if (theme.colorTransforms !== undefined) {
      if (!theme.colorTransforms || Array.isArray(theme.colorTransforms) || typeof theme.colorTransforms !== 'object') return false
      for (const [slot, transforms] of Object.entries(theme.colorTransforms)) {
        if (!['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].includes(slot) ||
          !isWordThemeColorTransformList(transforms) || !transforms.length) return false
      }
    }
  }
  return true
}
