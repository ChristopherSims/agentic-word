import { useEffect, useRef, useState } from 'react'
import {
  Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem,
  Select, TextField, Typography
} from '@mui/material'
import { useAppStore } from '../store/app-store'
import type { WordStyleEditOp, WordStyleEditSection } from '../../shared/ooxml-style-edit'
import type { WordStyleSummary } from '../../shared/ooxml-style-metadata'
import { isOoxmlMutationDomainRequest, type OoxmlMutationDomainRequest } from '../../shared/ooxml-mutation'
import {
  buildLinkStylesOp, buildNumberingContinuationOp, buildNumberingLevelOverrideOp, buildNumberingOverrideLevelOp,
  buildNumberingStyleLinkOp, buildRemoveStylePropertyOp, buildStylePropertyOp, buildThemeColorOp, buildThemeFontOp,
  buildThemeColorTransformsOp, buildThemeSupplementalFontOp, isWordThemeColorTransformValue, wordThemeColorTransformMinimum,
  isWordStyleAuthoringRequest, WORD_NUMBERING_FORMATS, WORD_NUMBERING_SUFFIXES, WORD_THEME_COLOR_SLOTS,
  WORD_THEME_COLOR_TRANSFORMS, WORD_THEME_FONT_SCRIPTS, WORD_THEME_SUPPLEMENTAL_SCRIPT_PRESETS,
  type WordThemeColorTransform, type WordThemeColorTransformKind,
  type WordNumberingFormat, type WordNumberingSuffix, type WordStyleAuthoringOp, type WordStyleAuthoringRequest,
  type WordThemeColorSlot, type WordThemeFontScript
} from '../../shared/ooxml-style-authoring'
import {
  buildDefineStyleOp, buildDocDefaultColorOp, buildDocDefaultSizeOp, buildSetDefaultOp, buildStyleMetadataOp,
  nativeMutationToast, readWordStyleSummary, submitNativeMutation, type NativeMutationOutcome, type NativeStyleDraft
} from '../utils/native-word-mutation'

/**
 * Bounded scalar property presets exposed in the dialog. Every entry maps to a
 * base `setStyleProperty`/`removeStyleProperty` op that the existing `style`
 * domain bridge and the authoritative main planner already accept; the main
 * process re-validates every value against the captured style subset.
 */
const PROPERTY_PRESETS: Array<{
  key: string
  section: WordStyleEditSection
  tag: string
  label: string
  flag?: boolean
  build: (value: string) => Record<string, string>
}> = [
  { key: 'rPr:bdr', section: 'rPr', tag: 'w:bdr', label: 'Run border color (#RRGGBB)', build: value => ({ color: value }) },
  { key: 'rPr:fitText', section: 'rPr', tag: 'w:fitText', label: 'Fit text width (twips)', build: value => ({ val: value }) },
  { key: 'rPr:spacing', section: 'rPr', tag: 'w:spacing', label: 'Character spacing (twips)', build: value => ({ val: value }) },
  { key: 'rPr:oMath', section: 'rPr', tag: 'w:oMath', label: 'Math run (toggle)', flag: true, build: () => ({}) },
  { key: 'pPr:kinsoku', section: 'pPr', tag: 'w:kinsoku', label: 'East-Asian line breaking (toggle)', flag: true, build: () => ({}) },
  { key: 'pPr:textDirection', section: 'pPr', tag: 'w:textDirection', label: 'Text direction (lrTb/tbRl/btLr)', build: value => ({ val: value }) },
  { key: 'pPr:outlineLvl', section: 'pPr', tag: 'w:outlineLvl', label: 'Outline level (0-9)', build: value => ({ val: value }) },
  { key: 'pPr:ind', section: 'pPr', tag: 'w:ind', label: 'Left indent (twips)', build: value => ({ left: value }) },
  { key: 'pPr:spacing', section: 'pPr', tag: 'w:spacing', label: 'Space before (twips)', build: value => ({ before: value }) }
]

const intOrUndefined = (value: string, label: string): number | undefined => {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (!/^\d+$/.test(trimmed)) throw new Error(`${label} must be a whole number`)
  return Number(trimmed)
}
const requiredInt = (value: string, label: string): number => {
  const parsed = intOrUndefined(value, label)
  if (parsed === undefined) throw new Error(`${label} is required`)
  return parsed
}

/**
 * Native Word style authoring. Two reviewed queues are built from conservative
 * controls (never raw JSON):
 * - the existing base `style` queue (define/rename/re-parent/default/property),
 * - the expanded `styleAuthoring` queue (reciprocal linked styles, theme color
 *   and font schemes, and bounded multilevel numbering overrides / restarts /
 *   continuation / style links).
 * Both are handed to `ooxmlMutation.prepare` through the same review flow; the
 * original file is never overwritten (publish with Save As). The dialog closes
 * (and the print preview closes, the review chat opens) BEFORE the async
 * prepare so the native review UI stays reachable. Unknown style IDs/values are
 * refused by the shared validators and by the authoritative main-process
 * pipeline.
 */
export function NativeWordStyleDialog({ open, onClose, onRequestReview }: {
  open: boolean
  onClose: () => void
  /** Optional parent hook fired before the async prepare (parent closes PrintPreview etc.). */
  onRequestReview?: () => void
}) {
  const owner = useAppStore(state => state.getActiveDocumentId())
  const [summary, setSummary] = useState<WordStyleSummary | null>(null)
  const [ops, setOps] = useState<WordStyleEditOp[]>([])
  const [authoringOps, setAuthoringOps] = useState<WordStyleAuthoringOp[]>([])
  const [selected, setSelected] = useState('')
  const [draft, setDraft] = useState<NativeStyleDraft>({ styleId: '', type: 'paragraph', name: '' })
  const [renameTo, setRenameTo] = useState('')
  const [parentId, setParentId] = useState('')
  const [defaultSizePt, setDefaultSizePt] = useState('')
  const [defaultColor, setDefaultColor] = useState('')
  const [linkTarget, setLinkTarget] = useState('')
  const [propertyKey, setPropertyKey] = useState('')
  const [propertyValue, setPropertyValue] = useState('')
  const [themeSlot, setThemeSlot] = useState<WordThemeColorSlot>('accent1')
  const [themeColorHex, setThemeColorHex] = useState('')
  const [themeScheme, setThemeScheme] = useState<'major' | 'minor'>('major')
  const [themeScript, setThemeScript] = useState<WordThemeFontScript>('latin')
  const [themeTypeface, setThemeTypeface] = useState('')
  const [themeSuppScheme, setThemeSuppScheme] = useState<'major' | 'minor'>('major')
  const [themeSuppScript, setThemeSuppScript] = useState('Jpan')
  const [themeSuppTypeface, setThemeSuppTypeface] = useState('')
  const [transformKind, setTransformKind] = useState<WordThemeColorTransformKind>('tint')
  const [transformPct, setTransformPct] = useState('')
  const [transformDrafts, setTransformDrafts] = useState<WordThemeColorTransform[]>([])
  const [numId, setNumId] = useState('')
  const [numIlvl, setNumIlvl] = useState('0')
  const [startOverride, setStartOverride] = useState('')
  const [continuationMode, setContinuationMode] = useState<'continue' | 'restart'>('continue')
  const [continuationAt, setContinuationAt] = useState('')
  const [levelFmt, setLevelFmt] = useState<WordNumberingFormat>('decimal')
  const [levelText, setLevelText] = useState('%1.')
  const [levelStart, setLevelStart] = useState('')
  const [levelSuffix, setLevelSuffix] = useState<WordNumberingSuffix>('tab')
  const [abstractNumId, setAbstractNumId] = useState('')
  const [numberingStyleId, setNumberingStyleId] = useState('')
  const [pendingReview, setPendingReview] = useState(false)
  const base = useRef<{ documentId: string; json: string } | null>(null)

  useEffect(() => {
    if (!open) return
    const state = useAppStore.getState()
    const catalog = readWordStyleSummary(state.editor?.state.doc.attrs)
    setSummary(catalog ? structuredClone(catalog) : null)
    setOps([])
    setAuthoringOps([])
    setSelected('')
    setDraft({ styleId: '', type: 'paragraph', name: '' })
    setLinkTarget('')
    setPropertyKey('')
    setPropertyValue('')
    setThemeColorHex('')
    setThemeTypeface('')
    setThemeSuppScheme('major')
    setThemeSuppScript('Jpan')
    setThemeSuppTypeface('')
    setTransformKind('tint')
    setTransformPct('')
    setTransformDrafts([])
    setNumId('')
    setNumIlvl('0')
    setStartOverride('')
    setContinuationMode('continue')
    setContinuationAt('')
    setLevelStart('')
    setAbstractNumId('')
    setNumberingStyleId('')
    setPendingReview(false)
    base.current = { documentId: state.getActiveDocumentId(), json: JSON.stringify(catalog) }
  }, [open, owner])

  const styleIds = summary?.styles.map(style => style.styleId) ?? []
  const fail = (message: string) => useAppStore.getState().addToast('error', message)
  const push = (build: () => WordStyleEditOp) => {
    // Build outside the state updater: React may evaluate updaters eagerly and
    // a throw must surface as a refusal toast, not a crashed dispatch.
    let op: WordStyleEditOp
    try { op = build() } catch (error) { fail((error as Error).message); return }
    setOps(current => [...current.slice(-63), op])
  }
  const pushAuthoring = (build: () => WordStyleAuthoringOp) => {
    let op: WordStyleAuthoringOp
    try { op = build() } catch (error) { fail((error as Error).message); return }
    setAuthoringOps(current => [...current.slice(-63), op])
  }

  const addDraft = () => push(() => buildDefineStyleOp({
    ...draft,
    basedOn: draft.basedOn || undefined, next: draft.next || undefined, link: draft.link || undefined
  }))

  const applyRename = () => {
    if (!selected || !renameTo.trim()) return
    push(() => buildStyleMetadataOp(selected, { name: renameTo.trim() }))
  }
  const applyParent = () => {
    if (!selected) return
    push(() => buildStyleMetadataOp(selected, { basedOn: parentId || null }))
  }
  const toggleDefault = (isDefault: boolean) => {
    if (!selected) return
    push(() => buildSetDefaultOp(selected, isDefault))
  }

  const selectedPreset = PROPERTY_PRESETS.find(preset => preset.key === propertyKey)
  /** Bounded scalar property edit through the existing bridge; main re-validates every value. */
  const queueProperty = () => {
    if (!selected || !selectedPreset) return
    push(() => buildStylePropertyOp(selected, selectedPreset.section, selectedPreset.tag, selectedPreset.build(propertyValue.trim())))
  }
  const queueRemoveProperty = () => {
    if (!selected || !selectedPreset) return
    push(() => buildRemoveStylePropertyOp(selected, selectedPreset.section, selectedPreset.tag))
  }

  // ── Expanded `styleAuthoring` queue (real operations, reciprocal + bounded) ──
  /** Reciprocal paragraph/character link through the real `linkStyles` op (main enforces one-to-one). */
  const queueLink = () => {
    if (!selected) return
    pushAuthoring(() => buildLinkStylesOp(selected, linkTarget || null))
  }
  const queueThemeColor = () => {
    pushAuthoring(() => buildThemeColorOp(themeSlot, themeColorHex))
  }
  const queueThemeFont = (clear: boolean) => {
    pushAuthoring(() => buildThemeFontOp(themeScheme, themeScript, clear ? null : themeTypeface))
  }
  /** Supplemental `a:font` script entry: set/update, or remove the optional entry. */
  const queueThemeSupplementalFont = (clear: boolean) => {
    pushAuthoring(() => buildThemeSupplementalFontOp(themeSuppScheme, themeSuppScript, clear ? null : themeSuppTypeface))
  }
  /** Stage a bounded percent, signed for offsets, with up to three decimals. */
  const addTransformDraft = () => {
    const trimmed = transformPct.trim()
    const range = `between ${wordThemeColorTransformMinimum(transformKind) / 1000} and 100`
    if (!/^-?\d{1,3}(\.\d{1,3})?$/.test(trimmed)) { fail(`Transform value must be a percent ${range} (up to 3 decimals)`); return }
    const percent = Number(trimmed)
    const value = Math.round(percent * 1000)
    if (!isWordThemeColorTransformValue(transformKind, value)) { fail(`Transform value must be a percent ${range}`); return }
    setTransformDrafts(current => {
      if (current.some(entry => entry.kind === transformKind)) {
        fail(`Transform "${transformKind}" is already staged; each kind applies at most once`)
        return current
      }
      return [...current, { kind: transformKind, value }]
    })
  }
  /** Replace the selected palette slot's transform list (modeled subset), or clear it. */
  const queueThemeTransforms = (clear: boolean) => {
    pushAuthoring(() => buildThemeColorTransformsOp(themeSlot, clear ? [] : transformDrafts))
  }
  const queueNumberingOverride = (clear: boolean) => {
    pushAuthoring(() => buildNumberingLevelOverrideOp(
      requiredInt(numId, 'Numbering instance (numId)'), requiredInt(numIlvl, 'Level (ilvl)'),
      clear ? null : requiredInt(startOverride, 'Start override')))
  }
  const queueContinuation = () => {
    pushAuthoring(() => {
      const instance = requiredInt(numId, 'Numbering instance (numId)')
      const level = requiredInt(numIlvl, 'Level (ilvl)')
      return continuationMode === 'continue'
        ? buildNumberingContinuationOp(instance, level, 'continue')
        : buildNumberingContinuationOp(instance, level, 'restart', requiredInt(continuationAt, 'Restart value'))
    })
  }
  const queueLevelOverride = (clear: boolean) => {
    pushAuthoring(() => {
      const instance = requiredInt(numId, 'Numbering instance (numId)')
      const level = requiredInt(numIlvl, 'Level (ilvl)')
      if (clear) return buildNumberingOverrideLevelOp(instance, level, null)
      const start = intOrUndefined(levelStart, 'Level start')
      return buildNumberingOverrideLevelOp(instance, level, {
        numFmt: levelFmt, lvlText: levelText, suffix: levelSuffix,
        ...(start !== undefined ? { start } : {})
      })
    })
  }
  const queueNumberingStyleLink = (clear: boolean) => {
    pushAuthoring(() => buildNumberingStyleLinkOp(
      requiredInt(abstractNumId, 'Abstract numbering (abstractNumId)'), requiredInt(numIlvl, 'Level (ilvl)'),
      clear ? null : numberingStyleId))
  }

  /** Ordinary editor change (canonical paragraph attribute), not a native reviewed operation. */
  const assignToParagraph = () => {
    const state = useAppStore.getState(), editor = state.editor
    if (!editor || !selected || !summary?.styles.some(style => style.styleId === selected)) return
    const nodeType = editor.state.selection.$from.parent.type.name
    if (!['paragraph', 'heading'].includes(nodeType)) { fail('The cursor is not in a paragraph'); return }
    try {
      editor.commands.updateAttributes(nodeType, { wordStyleId: selected })
      state.addToast('info', `Paragraph style "${selected}" applied as a regular document edit (not part of the native review).`)
    } catch { fail('Could not assign the paragraph style here') }
  }

  /**
   * Shared review flow for both domains: verify the trusted capture is still
   * current, close the dialog/preview and open the review chat BEFORE the async
   * prepare, then submit and toast the truthful outcome.
   */
  const runReview = async (request: OoxmlMutationDomainRequest) => {
    const state = useAppStore.getState()
    if (!base.current) return
    const current = readWordStyleSummary(state.editor?.state.doc.attrs)
    if (state.getActiveDocumentId() !== base.current.documentId || JSON.stringify(current) !== base.current.json) {
      fail('The document or style catalog changed. Reopen native Word styles.')
      return
    }
    onRequestReview?.()
    onClose()
    state.setPrintPreviewOpen(false)
    state.setChatSidebarOpen(true)
    const guard = { documentId: base.current.documentId }
    let outcome: NativeMutationOutcome
    try {
      outcome = await submitNativeMutation(request, guard, { activeDocumentId: () => useAppStore.getState().getActiveDocumentId() })
    } catch (error) {
      useAppStore.getState().addToast('error', `Native Word change failed: ${(error as Error).message}`)
      return
    }
    if (outcome.status === 'discarded') return
    const toast = nativeMutationToast(outcome)
    if (toast) useAppStore.getState().addToast(toast.type, toast.message)
    setPendingReview(outcome.status === 'prepared')
  }

  const review = async () => {
    if (!ops.length || !summary) return
    const request = { version: 1 as const, domain: 'style' as const, ops }
    // Structural validation refuses here, before any IPC.
    if (!isOoxmlMutationDomainRequest(request)) {
      fail('Native style edits are invalid or unsupported.')
      return
    }
    await runReview(request)
  }

  const reviewAuthoring = async () => {
    if (!authoringOps.length) return
    const request: WordStyleAuthoringRequest = { version: 1, domain: 'styleAuthoring', ops: authoringOps }
    // Runtime structural validation refuses here, before any IPC. The main
    // process re-validates authoritatively against the captured package.
    if (!isWordStyleAuthoringRequest(request) || !isOoxmlMutationDomainRequest(request)) {
      fail('Expanded style/numbering authoring is invalid or unsupported.')
      return
    }
    await runReview(request)
  }

  const discardPending = async () => {
    try { await window.wordapp?.ooxmlMutation?.cancel() } catch { /* pending review may not exist */ }
    setPendingReview(false)
    useAppStore.getState().addToast('info', 'Pending native style review discarded; previously accepted changes are untouched.')
  }

  const selectedEntry = summary?.styles.find(style => style.styleId === selected)
  return <Dialog open={open && base.current?.documentId === owner} onClose={onClose} fullWidth maxWidth="sm">
    <DialogTitle>Native Word styles</DialogTitle>
    <DialogContent>
      <Typography variant="body2" sx={{ mb: 2 }}>
        Captured styles from the source package. Edits are prepared as reviewed native operations; the original file
        is never overwritten — publish with Save As after accepting the review. Unknown style properties stay preserved.
      </Typography>
      {!summary && <Typography>No captured Word style catalog in this document.</Typography>}
      {summary && <>
        <Typography variant="subtitle2">Captured styles ({summary.styles.length})</Typography>
        <Select fullWidth size="small" value={selected} displayEmpty sx={{ my: 1 }}
          onChange={event => setSelected(String(event.target.value))}>
          <MenuItem value=""><em>Select a style</em></MenuItem>
          {summary.styles.slice(0, 500).map(style =>
            <MenuItem key={style.styleId} value={style.styleId}>
              {style.name || style.styleId} ({style.type}{style.isDefault ? ', default' : ''})
            </MenuItem>)}
        </Select>
        {selectedEntry && <Box sx={{ mb: 2 }}>
          <Typography variant="caption">
            ID {selectedEntry.styleId} · based on {selectedEntry.basedOn || '—'} · next {selectedEntry.next || '—'}
          </Typography>
          <Box sx={{ display: 'flex', gap: 1, mt: 1, flexWrap: 'wrap' }}>
            <TextField size="small" label="Rename style" value={renameTo} onChange={event => setRenameTo(event.target.value)} />
            <Button size="small" onClick={applyRename} disabled={!renameTo.trim()}>Queue rename</Button>
            <Select size="small" value={parentId} displayEmpty onChange={event => setParentId(String(event.target.value))}>
              <MenuItem value=""><em>No parent (clear basedOn)</em></MenuItem>
              {styleIds.filter(id => id !== selected).map(id => <MenuItem key={id} value={id}>{id}</MenuItem>)}
            </Select>
            <Button size="small" onClick={applyParent}>Queue parent change</Button>
            {selectedEntry.type !== 'numbering' && <>
              <Button size="small" onClick={() => toggleDefault(true)}>Queue make default</Button>
              {selectedEntry.isDefault && <Button size="small" onClick={() => toggleDefault(false)}>Queue unset default</Button>}
            </>}
            <Button size="small" onClick={assignToParagraph}>Apply to current paragraph</Button>
          </Box>
          <Box sx={{ display: 'flex', gap: 1, mt: 1, flexWrap: 'wrap', alignItems: 'center' }}>
            <Select size="small" value={propertyKey} displayEmpty onChange={event => setPropertyKey(String(event.target.value))}>
              <MenuItem value=""><em>Select property</em></MenuItem>
              {PROPERTY_PRESETS.map(preset => <MenuItem key={preset.key} value={preset.key}>{preset.label}</MenuItem>)}
            </Select>
            <TextField size="small" label="Value" value={propertyValue} disabled={!!selectedPreset?.flag}
              onChange={event => setPropertyValue(event.target.value)} sx={{ width: 120 }} />
            <Button size="small" disabled={!selectedPreset || (!selectedPreset.flag && !propertyValue.trim())}
              onClick={queueProperty}>Queue property</Button>
            <Button size="small" disabled={!selectedPreset} onClick={queueRemoveProperty}>Remove property</Button>
          </Box>
        </Box>}
        <Typography variant="subtitle2" sx={{ mt: 2 }}>New style</Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1 }}>
          <TextField size="small" label="Style name" value={draft.name}
            onChange={event => setDraft({ ...draft, name: event.target.value })} />
          <TextField size="small" label="Style ID" value={draft.styleId}
            onChange={event => setDraft({ ...draft, styleId: event.target.value })} />
          <Select size="small" value={draft.type} onChange={event => setDraft({ ...draft, type: event.target.value as NativeStyleDraft['type'] })}>
            {['paragraph', 'character', 'table', 'numbering'].map(type => <MenuItem key={type} value={type}>{type}</MenuItem>)}
          </Select>
          <Select size="small" value={draft.basedOn || ''} displayEmpty
            onChange={event => setDraft({ ...draft, basedOn: String(event.target.value) })}>
            <MenuItem value=""><em>No parent</em></MenuItem>
            {styleIds.map(id => <MenuItem key={id} value={id}>{id}</MenuItem>)}
          </Select>
          <FormControlLabel control={<Checkbox size="small" checked={!!draft.bold}
            onChange={event => setDraft({ ...draft, bold: event.target.checked })} />} label="Bold" />
          <FormControlLabel control={<Checkbox size="small" checked={!!draft.italic}
            onChange={event => setDraft({ ...draft, italic: event.target.checked })} />} label="Italic" />
          <TextField size="small" label="Color #RRGGBB" value={draft.colorHex || ''} sx={{ width: 130 }}
            onChange={event => setDraft({ ...draft, colorHex: event.target.value })} />
          <TextField size="small" label="Size (pt)" type="number" value={draft.fontSizePt ?? ''} sx={{ width: 100 }}
            onChange={event => setDraft({ ...draft, fontSizePt: event.target.value === '' ? undefined : Number(event.target.value) })} />
          <Select size="small" value={draft.alignment || ''} displayEmpty
            onChange={event => setDraft({ ...draft, alignment: (event.target.value || undefined) as NativeStyleDraft['alignment'] })}>
            <MenuItem value=""><em>No alignment</em></MenuItem>
            {['left', 'center', 'right', 'justify'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
          </Select>
          <TextField size="small" label="Space before (pt)" type="number" value={draft.spacingBeforePt ?? ''} sx={{ width: 140 }}
            onChange={event => setDraft({ ...draft, spacingBeforePt: event.target.value === '' ? undefined : Number(event.target.value) })} />
          <TextField size="small" label="Space after (pt)" type="number" value={draft.spacingAfterPt ?? ''} sx={{ width: 140 }}
            onChange={event => setDraft({ ...draft, spacingAfterPt: event.target.value === '' ? undefined : Number(event.target.value) })} />
          <Button size="small" onClick={addDraft} disabled={!draft.name.trim() || !draft.styleId.trim()}>Queue new style</Button>
        </Box>
        <Typography variant="subtitle2" sx={{ mt: 2 }}>Document defaults</Typography>
        <Box sx={{ display: 'flex', gap: 1, mt: 1, flexWrap: 'wrap' }}>
          <TextField size="small" label="Default size (pt)" type="number" value={defaultSizePt} sx={{ width: 150 }}
            onChange={event => setDefaultSizePt(event.target.value)} />
          <Button size="small" disabled={defaultSizePt === ''}
            onClick={() => push(() => buildDocDefaultSizeOp(Number(defaultSizePt)))}>Queue default size</Button>
          <TextField size="small" label="Default color #RRGGBB" value={defaultColor} sx={{ width: 170 }}
            onChange={event => setDefaultColor(event.target.value)} />
          <Button size="small" disabled={!defaultColor}
            onClick={() => push(() => buildDocDefaultColorOp(defaultColor))}>Queue default color</Button>
        </Box>

        <Typography variant="subtitle2" sx={{ mt: 2 }}>Expanded authoring (theme, numbering, linked styles)</Typography>
        <Typography variant="caption" component="div" sx={{ mb: 1 }}>
          These queue as `styleAuthoring` operations through the same review flow (reciprocal links, theme schemes and
          bounded multilevel list overrides/restarts/continuation). Every DrawingML palette slot is required, so a theme
          color can be set but never cleared; a font script resets to an empty typeface. They are refused until the
          native authoring domain is available in this build.
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
          <Typography variant="caption">Linked style (reciprocal)</Typography>
          <Select size="small" value={linkTarget} displayEmpty onChange={event => setLinkTarget(String(event.target.value))}>
            <MenuItem value=""><em>No link (unlink)</em></MenuItem>
            {(summary.styles.filter(style => style.styleId !== selected &&
              style.type === (selectedEntry?.type === 'paragraph' ? 'character' : 'paragraph')))
              .map(style => <MenuItem key={style.styleId} value={style.styleId}>{style.name || style.styleId}</MenuItem>)}
          </Select>
          <Button size="small" disabled={!selected} onClick={queueLink}>{linkTarget ? 'Queue link' : 'Queue unlink'}</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Typography variant="caption">Theme color</Typography>
          <Select size="small" value={themeSlot} onChange={event => setThemeSlot(event.target.value as WordThemeColorSlot)}>
            {WORD_THEME_COLOR_SLOTS.map(slot => <MenuItem key={slot} value={slot}>{slot}</MenuItem>)}
          </Select>
          <TextField size="small" label="Theme color #RRGGBB" value={themeColorHex} sx={{ width: 160 }}
            onChange={event => setThemeColorHex(event.target.value)} />
          <Button size="small" disabled={!themeColorHex.trim()} onClick={queueThemeColor}>Queue theme color</Button>
          {/* Every DrawingML palette slot is required, so there is deliberately no
              clear action: the main process refuses `color: null` for the same reason. */}
          <Button size="small" disabled
            title="Every DrawingML palette slot is required by the color scheme; a slot cannot be cleared because that would publish an invalid theme.">
            Clear slot (required)
          </Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Typography variant="caption">Color transforms (slot above)</Typography>
          <Select size="small" value={transformKind}
            onChange={event => setTransformKind(event.target.value as WordThemeColorTransformKind)}>
            {WORD_THEME_COLOR_TRANSFORMS.map(kind => <MenuItem key={kind} value={kind}>{kind}</MenuItem>)}
          </Select>
          <TextField size="small" label="Value (%)" value={transformPct} sx={{ width: 110 }}
            onChange={event => setTransformPct(event.target.value)} />
          <Button size="small" disabled={!transformPct.trim()} onClick={addTransformDraft}>Stage transform</Button>
          {transformDrafts.map((entry, index) => (
            <Button key={entry.kind} size="small" variant="outlined"
              title="Remove this staged transform"
              onClick={() => setTransformDrafts(current => current.filter((_, at) => at !== index))}>
              {entry.kind} {entry.value / 1000}% ×
            </Button>
          ))}
          <Button size="small" disabled={!transformDrafts.length}
            onClick={() => queueThemeTransforms(false)}>Queue transforms</Button>
          {/* Captured transforms outside the modeled subset (hue, gamma,
              …) are preserved-only: the main process refuses to edit such a
              slot instead of deleting unknown DrawingML content. */}
          <Button size="small" onClick={() => queueThemeTransforms(true)}>Queue clear transforms</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Typography variant="caption">Theme font</Typography>
          <Select size="small" value={themeScheme} onChange={event => setThemeScheme(event.target.value as 'major' | 'minor')}>
            {['major', 'minor'].map(scheme => <MenuItem key={scheme} value={scheme}>{scheme}</MenuItem>)}
          </Select>
          <Select size="small" value={themeScript} onChange={event => setThemeScript(event.target.value as WordThemeFontScript)}>
            {WORD_THEME_FONT_SCRIPTS.map(script => <MenuItem key={script} value={script}>{script}</MenuItem>)}
          </Select>
          <TextField size="small" label="Typeface" value={themeTypeface} sx={{ width: 160 }}
            onChange={event => setThemeTypeface(event.target.value)} />
          <Button size="small" disabled={!themeTypeface.trim()} onClick={() => queueThemeFont(false)}>Queue theme font</Button>
          {/* `null` is a schema-valid reset to `typeface=""`; the required
              latin/ea/cs element is kept, never deleted. */}
          <Button size="small" onClick={() => queueThemeFont(true)}>Reset typeface (empty)</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Typography variant="caption">Supplemental script font</Typography>
          <Select size="small" value={themeSuppScheme} onChange={event => setThemeSuppScheme(event.target.value as 'major' | 'minor')}>
            {['major', 'minor'].map(scheme => <MenuItem key={scheme} value={scheme}>{scheme}</MenuItem>)}
          </Select>
          <Select size="small" value={themeSuppScript} onChange={event => setThemeSuppScript(String(event.target.value))}>
            {WORD_THEME_SUPPLEMENTAL_SCRIPT_PRESETS.map(script => <MenuItem key={script} value={script}>{script}</MenuItem>)}
          </Select>
          <TextField size="small" label="Script typeface" value={themeSuppTypeface} sx={{ width: 170 }}
            onChange={event => setThemeSuppTypeface(event.target.value)} />
          <Button size="small" disabled={!themeSuppTypeface.trim()}
            onClick={() => queueThemeSupplementalFont(false)}>Queue script font</Button>
          {/* Supplemental `a:font` entries are optional (minOccurs=0), so removal
              is schema-valid here — unlike the mandatory latin/ea/cs scripts. */}
          <Button size="small" onClick={() => queueThemeSupplementalFont(true)}>Remove script font</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <TextField size="small" label="Numbering instance (numId)" value={numId} sx={{ width: 180 }}
            onChange={event => setNumId(event.target.value)} />
          <TextField size="small" label="Level (ilvl)" value={numIlvl} sx={{ width: 110 }}
            onChange={event => setNumIlvl(event.target.value)} />
          <TextField size="small" label="Start override" value={startOverride} sx={{ width: 140 }}
            onChange={event => setStartOverride(event.target.value)} />
          <Button size="small" disabled={!numId.trim() || !startOverride.trim()}
            onClick={() => queueNumberingOverride(false)}>Queue start override</Button>
          <Button size="small" disabled={!numId.trim()} onClick={() => queueNumberingOverride(true)}>Clear start override</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Typography variant="caption">Continuation</Typography>
          <Select size="small" value={continuationMode}
            onChange={event => setContinuationMode(event.target.value as 'continue' | 'restart')}>
            {['continue', 'restart'].map(mode => <MenuItem key={mode} value={mode}>{mode}</MenuItem>)}
          </Select>
          <TextField size="small" label="Restart value" value={continuationAt} disabled={continuationMode === 'continue'}
            sx={{ width: 140 }} onChange={event => setContinuationAt(event.target.value)} />
          <Button size="small" disabled={!numId.trim() || (continuationMode === 'restart' && !continuationAt.trim())}
            onClick={queueContinuation}>Queue continuation</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Typography variant="caption">Full level override</Typography>
          <Select size="small" value={levelFmt} onChange={event => setLevelFmt(event.target.value as WordNumberingFormat)}>
            {WORD_NUMBERING_FORMATS.map(format => <MenuItem key={format} value={format}>{format}</MenuItem>)}
          </Select>
          <TextField size="small" label="Level text" value={levelText} sx={{ width: 110 }}
            onChange={event => setLevelText(event.target.value)} />
          <TextField size="small" label="Level start" value={levelStart} sx={{ width: 120 }}
            onChange={event => setLevelStart(event.target.value)} />
          <Select size="small" value={levelSuffix} onChange={event => setLevelSuffix(event.target.value as WordNumberingSuffix)}>
            {WORD_NUMBERING_SUFFIXES.map(suffix => <MenuItem key={suffix} value={suffix}>{suffix}</MenuItem>)}
          </Select>
          <Button size="small" disabled={!numId.trim() || !levelText.trim()}
            onClick={() => queueLevelOverride(false)}>Queue level override</Button>
          <Button size="small" disabled={!numId.trim()} onClick={() => queueLevelOverride(true)}>Clear level override</Button>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <TextField size="small" label="Abstract numbering (abstractNumId)" value={abstractNumId} sx={{ width: 220 }}
            onChange={event => setAbstractNumId(event.target.value)} />
          <Select size="small" value={numberingStyleId} displayEmpty
            onChange={event => setNumberingStyleId(String(event.target.value))}>
            <MenuItem value=""><em>No style link (clear)</em></MenuItem>
            {styleIds.map(id => <MenuItem key={id} value={id}>{id}</MenuItem>)}
          </Select>
          <Button size="small" disabled={!abstractNumId.trim() || !numberingStyleId}
            onClick={() => queueNumberingStyleLink(false)}>Queue numbering style link</Button>
          <Button size="small" disabled={!abstractNumId.trim()}
            onClick={() => queueNumberingStyleLink(true)}>Clear numbering style link</Button>
        </Box>

        {!!ops.length && <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2">Queued native operations ({ops.length})</Typography>
          {ops.map((op, index) => <Typography key={index} variant="caption" component="div">
            {op.op}: {'styleId' in op ? op.styleId : op.tag}
          </Typography>)}
          <Button size="small" onClick={() => setOps([])}>Clear queue</Button>
        </Box>}
        {!!authoringOps.length && <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2">Queued expanded authoring operations ({authoringOps.length})</Typography>
          {authoringOps.map((op, index) => <Typography key={index} variant="caption" component="div">
            {op.op}: {'styleId' in op ? op.styleId : 'paragraphStyleId' in op ? op.paragraphStyleId :
              'slot' in op ? op.slot : 'scheme' in op ? `${op.scheme}/${op.script}` : ''}
          </Typography>)}
          <Button size="small" onClick={() => setAuthoringOps([])}>Clear expanded queue</Button>
        </Box>}
      </>}
    </DialogContent>
    <DialogActions>
      {pendingReview && <Button onClick={discardPending}>Discard pending review</Button>}
      <Button onClick={onClose}>Close</Button>
      <Button disabled={!authoringOps.length} onClick={reviewAuthoring} variant="outlined">Review expanded authoring</Button>
      <Button disabled={!ops.length} onClick={review} variant="contained">Review native style changes</Button>
    </DialogActions>
  </Dialog>
}
