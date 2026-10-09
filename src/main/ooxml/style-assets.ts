import { createHash } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'
import type { WordStyleAssets } from '../../shared/ooxml-style-assets'
import { importNumberingSummary, readNumberingCatalog } from './numbering'
import { readTheme } from './theme'

export function readWordStyleAssets(parts: OoxmlZipPart[]): WordStyleAssets | null {
  const numbering = importNumberingSummary(parts)
  const catalog = readNumberingCatalog(parts)
  if (numbering && catalog) {
    // Include replacement level values, not merely a "replacesLevel" flag.
    numbering.nums = catalog.nums.map(num => ({
      numId: num.numId, abstractNumId: num.abstractNumId,
      overrides: num.overrides.map(override => ({
        ilvl: override.ilvl, startOverride: override.startOverride ?? null,
        level: override.level ? {
          ilvl: override.level.ilvl, start: override.level.start, numFmt: override.level.numFmt,
          lvlText: override.level.lvlText, suffix: override.level.suffix ?? null,
          isLgl: override.level.isLgl, restart: override.level.restart,
          pStyle: override.level.pStyle ?? null, indent: override.level.indent ?? null
        } : null
      }))
    }))
  }
  const theme = readTheme(parts)
  if (!numbering && !theme) return null
  return JSON.parse(JSON.stringify({ version: 1, numbering, theme: theme ? {
    ...theme, checksum: createHash('sha256').update(parts.find(part => part.name === theme.partName)!.data).digest('hex')
  } : null })) as WordStyleAssets
}
