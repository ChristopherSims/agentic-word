import React, { useEffect, useRef, useState } from 'react'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, Switch, TextField } from '@mui/material'
import { isWordStoryFields, type WordStoryFields } from '../../shared/ooxml-story-fields'
import {
  isWordStoryBookmark, isWordStoryFieldCaseFormat, isWordStoryFieldNumberFormat, isWordStoryFieldOperation,
  isWordStoryFieldSeparator, isWordStoryTocStyleMappings, WORD_STORY_FIELD_CASE_FORMATS,
  WORD_STORY_FIELD_SEPARATOR_LIMIT, WORD_STORY_TOC_MAX_STYLE_MAPPINGS,
  type WordStoryFieldCaseFormat, type WordStoryFieldKind, type WordStoryFieldNumberFormat,
  type WordStoryFieldOperation, type WordStoryTocStyleMapping
} from '../../shared/word-story-fields'
import { useAppStore } from '../store/app-store'
import { nativeMutationToast, submitNativeMutation } from '../utils/native-word-mutation'

/** Authored `\*` display formats; the empty value means Word's default (no switch). */
const NUMBER_FORMAT_CHOICES: Array<{ value: '' | WordStoryFieldNumberFormat; label: string }> = [
  { value: '', label: 'Word default (1, 2, 3)' },
  { value: 'Arabic', label: 'Arabic (1, 2, 3)' },
  { value: 'ALPHABETIC', label: 'ALPHABETIC (A, B, C)' },
  { value: 'alphabetic', label: 'alphabetic (a, b, c)' },
  { value: 'ROMAN', label: 'ROMAN (I, II, III)' },
  { value: 'roman', label: 'roman (i, ii, iii)' },
  { value: 'Hex', label: 'Hex (1, …, 9, A, …, F)' }
]

/** Authored `\*` case formats for REF; the empty value means no case switch. */
const CASE_FORMAT_CHOICES: Array<{ value: '' | WordStoryFieldCaseFormat; label: string }> = [
  { value: '', label: 'No case switch' },
  { value: 'Upper', label: 'Upper (ALL CAPS)' },
  { value: 'Lower', label: 'Lower (all lowercase)' },
  { value: 'FirstCap', label: 'FirstCap (First letter capitalized)' },
  { value: 'Caps', label: 'Caps (First Letter Of Each Word)' }
]

/** Parse `Style,level;Style,level` dialog text into bounded `\t` mappings. */
const parseStyleMappingText = (value: string): WordStoryTocStyleMapping[] | null => {
  const trimmed = value.trim()
  if (!trimmed) return []
  const pairs = trimmed.split(';').map(entry => {
    const comma = entry.lastIndexOf(',')
    return comma === -1 ? null : { style: entry.slice(0, comma).trim(), level: Number(entry.slice(comma + 1)) }
  })
  if (pairs.some(pair => pair === null || !Number.isInteger(pair!.level))) return null
  const mappings = pairs as WordStoryTocStyleMapping[]
  return isWordStoryTocStyleMappings(mappings) ? mappings : null
}

export function NativeWordStoryFieldDialog({ open, onClose, onRequestReview }: {
  open: boolean; onClose: () => void; onRequestReview?: () => void
}) {
  const base = useRef<{ documentId: string; json: string } | null>(null)
  const [catalog, setCatalog] = useState<WordStoryFields | null>(null)
  const [storyIndex, setStoryIndex] = useState(0)
  const [action, setAction] = useState('author')
  const [kind, setKind] = useState<WordStoryFieldKind>('page')
  const [block, setBlock] = useState(1)
  const [fieldId, setFieldId] = useState('')
  const [bookmark, setBookmark] = useState('')
  const [pageNumbers, setPageNumbers] = useState(true)
  const [separator, setSeparator] = useState('')
  const [omitRange, setOmitRange] = useState('')
  const [styleMappings, setStyleMappings] = useState('')
  const [scopeBookmark, setScopeBookmark] = useState('')
  const [preserveTabs, setPreserveTabs] = useState(false)
  const [preserveLineBreaks, setPreserveLineBreaks] = useState(false)
  const [caseFormat, setCaseFormat] = useState<'' | WordStoryFieldCaseFormat>('')
  const [numberFormat, setNumberFormat] = useState<'' | WordStoryFieldNumberFormat>('')
  const [cached, setCached] = useState('1')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const state = useAppStore.getState(), model = state.editor?.getJSON()
    base.current = model ? { documentId: state.getActiveDocumentId(), json: JSON.stringify(model) } : null
    setCatalog(isWordStoryFields(model?.attrs?.wordStoryFields) ? model.attrs.wordStoryFields : null)
    setStoryIndex(0); setFieldId(''); setError('')
  }, [open])
  const story = catalog?.stories[storyIndex]
  const submit = async () => {
    const state = useAppStore.getState(), capture = base.current
    if (!story || !capture || state.getActiveDocumentId() !== capture.documentId ||
      JSON.stringify(state.editor?.getJSON()) !== capture.json) {
      setError('The document changed. Reopen story fields.'); return
    }
    let operation: WordStoryFieldOperation
    if (action === 'author') {
      if (separator !== '' && !isWordStoryFieldSeparator(separator)) {
        setError(`The TOC separator must be 1-${WORD_STORY_FIELD_SEPARATOR_LIMIT} printable characters with no quote or backslash.`)
        return
      }
      if (numberFormat !== '' && !isWordStoryFieldNumberFormat(numberFormat)) {
        setError('The display number format is not a supported Word token.'); return
      }
      if (caseFormat !== '' && !isWordStoryFieldCaseFormat(caseFormat)) {
        setError('The case format is not a supported Word token.'); return
      }
      let omitLevels: { from: number; to: number } | undefined
      if (omitRange.trim() !== '') {
        const match = /^([1-9])-([1-9])$/.exec(omitRange.trim())
        if (!match || Number(match[1]) > Number(match[2])) {
          setError('The page-omission window must be two levels like 2-4 (from ≤ to).'); return
        }
        omitLevels = { from: Number(match[1]), to: Number(match[2]) }
      }
      const mappings = parseStyleMappingText(styleMappings)
      if (mappings === null) {
        setError(`Style mappings must be "Style,level;Style,level" (level 1-9, at most ${WORD_STORY_TOC_MAX_STYLE_MAPPINGS}).`)
        return
      }
      if (scopeBookmark !== '' && !isWordStoryBookmark(scopeBookmark)) {
        setError('The TOC scope bookmark must be a Word bookmark name (letter/underscore, up to 40 characters).'); return
      }
      operation = { op: 'story-field-author', scope: story.scope,
        blockId: story.blockIds[block - 1],
        params: {
          kind,
          ...(kind === 'ref' ? { bookmark, ...(caseFormat === '' ? {} : { caseFormat }) } : {}),
          ...(kind === 'toc' ? {
            levels: { from: 1, to: 3 },
            ...(pageNumbers ? {} : { pageNumbers: false }),
            ...(pageNumbers && omitLevels ? { omitLevels } : {}),
            ...(separator === '' ? {} : { separator }),
            ...(mappings.length ? { styleMappings: mappings } : {}),
            ...(scopeBookmark === '' ? {} : { scopeBookmark }),
            ...(preserveTabs ? { preserveTabs: true as const } : {}),
            ...(preserveLineBreaks ? { preserveLineBreaks: true as const } : {})
          } : {}),
          ...(kind === 'page' || kind === 'numPages'
            ? (numberFormat === '' ? {} : { numberFormat })
            : {})
        },
        cached, form: 'complex' }
    } else if (action === 'manual') {
      operation = { op: 'story-field-cache-manual', scope: story.scope, id: fieldId, cached, reason }
    } else {
      const field = story.fields.fields.find(field => field.id === fieldId)
      if (!field || !['ref', 'toc', 'page', 'numPages'].includes(field.kind)) {
        setError('This field has no supported verified cache derivation.'); return
      }
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(capture.json))
      const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      operation = { op: 'story-field-cache', scope: story.scope, id: fieldId, cached,
        binding: { revision, derivation: field.kind === 'ref' ? 'reference'
          : field.kind === 'toc' ? 'recalculation' : 'layout' } }
    }
    if (!isWordStoryFieldOperation(operation)) {
      setError('Invalid field parameters, paragraph, cache or manual reason.'); return
    }
    if (useAppStore.getState().getActiveDocumentId() !== capture.documentId ||
      JSON.stringify(useAppStore.getState().editor?.getJSON()) !== capture.json) {
      setError('The document changed. Reopen story fields.'); return
    }
    onRequestReview?.(); onClose()
    state.setPrintPreviewOpen(false); state.setChatSidebarOpen(true)
    try {
      const result = await submitNativeMutation({ version: 1, domain: 'storyField', operation },
        { documentId: capture.documentId }, { activeDocumentId: () => useAppStore.getState().getActiveDocumentId() })
      const toast = nativeMutationToast(result)
      if (toast) useAppStore.getState().addToast(toast.type, toast.message)
    } catch (error) {
      useAppStore.getState().addToast('error', `Story field change failed: ${(error as Error).message}`)
    }
  }
  return <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
    <DialogTitle>Native story fields</DialogTitle>
    <DialogContent>
      <Alert severity="info">Instructions are derived from typed choices, never executed. Manual caches are not verified.
        TOC page numbers and PAGE/NUMPAGES values are verified only against a trusted main-measured layout;
        ambiguous repeated PAGE values and unsupported layout refuse. A display number format on a chapter-composite
        page number refuses rather than guessing. Publish accepted changes with Save As.</Alert>
      {error && <Alert severity="error">{error}</Alert>}
      {!story ? <Alert severity="warning">No captured header/footer story is available. Create a document-owned story first.</Alert> : <>
        <TextField select fullWidth label="Captured story" value={storyIndex} onChange={event => { setStoryIndex(Number(event.target.value)); setFieldId('') }}>
          {catalog!.stories.map((item, index) => <MenuItem key={item.scope.partName} value={index}>{item.scope.kind} {item.scope.variant}</MenuItem>)}
        </TextField>
        <TextField select fullWidth label="Field action" value={action} onChange={event => setAction(event.target.value)}>
          <MenuItem value="author">Author typed field</MenuItem><MenuItem value="manual">Manual cache, with reason</MenuItem>
          <MenuItem value="verified">Verify source or measured cache</MenuItem>
        </TextField>
        {action === 'author' ? <>
          <TextField select fullWidth label="Field kind" value={kind} onChange={event => setKind(event.target.value as WordStoryFieldKind)}>
            <MenuItem value="page">PAGE</MenuItem><MenuItem value="numPages">NUMPAGES</MenuItem><MenuItem value="ref">REF</MenuItem><MenuItem value="toc">TOC, heading levels 1–3</MenuItem>
          </TextField>
          <TextField label="Story paragraph number" type="number" value={block} onChange={event => setBlock(Number(event.target.value))} />
          {kind === 'ref' && <>
            <TextField label="Existing bookmark" value={bookmark} onChange={event => setBookmark(event.target.value)} />
            <TextField select fullWidth label="Case format (\* switch)" value={caseFormat}
              onChange={event => setCaseFormat(event.target.value as '' | WordStoryFieldCaseFormat)}
              helperText="A deterministic transform of the captured bookmark text.">
              {CASE_FORMAT_CHOICES.map(choice => <MenuItem key={choice.value} value={choice.value}>{choice.label}</MenuItem>)}
            </TextField>
          </>}
          {(kind === 'page' || kind === 'numPages') && <TextField select fullWidth label="Display number format" value={numberFormat}
            onChange={event => setNumberFormat(event.target.value as '' | WordStoryFieldNumberFormat)}>
            {NUMBER_FORMAT_CHOICES.map(choice => <MenuItem key={choice.value} value={choice.value}>{choice.label}</MenuItem>)}
          </TextField>}
          {kind === 'toc' && <>
            <FormControlLabel control={<Switch checked={preserveTabs} onChange={event => setPreserveTabs(event.target.checked)} />}
              label="Preserve tabs inside TOC entries" />
            <FormControlLabel control={<Switch checked={preserveLineBreaks} onChange={event => setPreserveLineBreaks(event.target.checked)} />}
              label="Preserve line breaks inside TOC entries" />
            <FormControlLabel control={<Switch checked={pageNumbers} onChange={event => setPageNumbers(event.target.checked)} />}
              label="Include page numbers in the cached result" />
            <TextField fullWidth label={`Entry/page separator (optional, max ${WORD_STORY_FIELD_SEPARATOR_LIMIT})`} value={separator}
              disabled={!pageNumbers} onChange={event => setSeparator(event.target.value)}
              helperText="Emitted as \p &quot;…&quot;. Omitted means Word's default separator (a tab)." />
            <TextField fullWidth label="Omit page numbers for levels (optional, e.g. 2-3)" value={omitRange}
              disabled={!pageNumbers} onChange={event => setOmitRange(event.target.value)}
              helperText="Emitted as \n a-b. Entries inside the window keep their label but drop the page column." />
            <TextField fullWidth label="Custom style mappings (optional, Style,level;…)" value={styleMappings}
              onChange={event => setStyleMappings(event.target.value)}
              helperText="Emitted as \t &quot;Style,level,…&quot;. Mapped styles are collected at the given level in addition to heading levels 1–3." />
            <TextField fullWidth label="Bookmark scope (optional)" value={scopeBookmark}
              onChange={event => setScopeBookmark(event.target.value)}
              helperText="Emitted as \b Name. Entries are collected only from the bookmarked portion of the document." />
          </>}
        </> : <TextField select fullWidth label="Captured field" value={fieldId} onChange={event => setFieldId(event.target.value)}>
          {story.fields.fields.map(field => <MenuItem key={field.id} value={field.id} disabled={field.readOnly}>{field.id}: {field.kind}</MenuItem>)}
        </TextField>}
        <TextField fullWidth multiline label="Cached display" value={cached} onChange={event => setCached(event.target.value)} />
        {action === 'manual' && <TextField fullWidth label="Manual cache reason" value={reason} onChange={event => setReason(event.target.value)} />}
      </>}
    </DialogContent>
    <DialogActions><Button onClick={onClose}>Cancel</Button><Button disabled={!story} onClick={() => void submit()}>Review story field change</Button></DialogActions>
  </Dialog>
}
