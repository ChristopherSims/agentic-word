import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogTitle, DialogContent, DialogActions, Button, Typography, TextField, Box, MenuItem, Select } from '@mui/material'
import { useAppStore } from '../store/app-store'
import { isWordInlineObjectText, isWordAuthoredObjectSpec, type WordAuthoredObjectSpec, type WordObjectEdit } from '../../shared/ooxml-image'
import {
  applyWordObjectEdit, applyWordObjectText, captureWordObjectScope, wordObjectTargets,
  insertWordObject, removeWordObject, moveWordObject, wordObjectInsertionBlocks,
  type WordObjectInsertionBlock, type WordObjectScope, type WordObjectTarget
} from '../utils/word-object-edit'

/**
 * Editor for captured source-bound Word objects.
 *
 * The dialog lists every captured inline object/slot with its captured label
 * and exposes only the bounded edit surface each kind supports: equation
 * `m:t` text (whole-text or per-token structured slots), chart title and
 * series name/cached values, SmartArt node texts, and picture alt
 * text/extents — all applied through normal editor transactions (undo and
 * the save journal apply). New objects carry placeholders until publication.
 * The dialog never opens or
 * executes an embedded payload, and reports every other kind as preserved
 * read-only.
 */

/** Local form state for the selected target. */
interface EditForm {
  text: string
  tokens: string[]
  title: string
  series: Array<{ name: string; values: string[] }>
  nodeTexts: string[]
  descr: string
  altTitle: string
  cx: string
  cy: string
}

const emptyForm = (): EditForm => ({ text: '', tokens: [], title: '', series: [], nodeTexts: [],
  descr: '', altTitle: '', cx: '', cy: '' })

const formFor = (target: WordObjectTarget): EditForm => {
  const form = emptyForm()
  form.text = target.text ?? ''
  const binding = target.binding
  const edit = target.edit
  if (target.editKind === 'equationTokens' && binding.equation?.tokens) {
    form.tokens = edit?.kind === 'equationTokens' ? [...edit.tokens] : binding.equation.tokens.map(token => token.text)
  }
  if (target.editKind === 'chart' && binding.chart) {
    form.title = (edit?.kind === 'chart' && edit.title !== undefined ? edit.title : binding.chart.title) ?? ''
    form.series = (binding.chart.series ?? []).map((series, index) => ({
      name: (edit?.kind === 'chart' && edit.series?.[index]?.name !== undefined ? edit.series[index].name : series.name) ?? '',
      values: [...(edit?.kind === 'chart' && edit.series?.[index]?.values || series.values)]
    }))
  }
  if (target.editKind === 'diagram' && binding.diagram) form.nodeTexts = [
    ...(edit?.kind === 'diagram' ? edit.nodeTexts : binding.diagram.nodeTexts)]
  if (target.editKind === 'drawing' && binding.drawing) {
    const drawing = { ...binding.drawing, ...(edit?.kind === 'drawing' ? edit : {}) }
    form.descr = drawing.descr ?? ''
    form.altTitle = drawing.title ?? ''
    form.cx = drawing.cx != null ? String(drawing.cx) : ''
    form.cy = drawing.cy != null ? String(drawing.cy) : ''
  }
  return form
}

/** Build the bounded edit payload from the form, or null when invalid. */
function editFor(target: WordObjectTarget, form: EditForm): WordObjectEdit | null {
  const binding = target.binding
  switch (target.editKind) {
    case 'equationTokens': {
      const tokens = binding.equation?.tokens
      if (!tokens || form.tokens.length !== tokens.length || form.tokens.some(token => !isWordInlineObjectText(token))) return null
      return { kind: 'equationTokens', tokens: form.tokens }
    }
    case 'chart': {
      const captured = binding.chart?.series
      if (!captured) return null
      const edit: WordObjectEdit = { kind: 'chart' }
      if (binding.chart?.title !== undefined) edit.title = form.title
      const series = form.series.map((entry, index) => {
        const item: { name?: string | null; values?: string[] } = {}
        if (captured[index].name !== null || entry.name) item.name = entry.name
        if (entry.values.some((value, valueIndex) => value !== captured[index].values[valueIndex])) {
          if (entry.values.some(value => !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value))) return null
          item.values = entry.values
        }
        return item
      })
      if (series.some(entry => entry === null)) return null
      if (series.some(entry => entry!.name !== undefined || entry!.values !== undefined)) {
        edit.series = series as Array<{ name?: string | null; values?: string[] }>
      }
      if (edit.title === undefined && !edit.series) return null
      return edit
    }
    case 'diagram': {
      if (!binding.diagram || form.nodeTexts.length !== binding.diagram.nodeTexts.length) return null
      return { kind: 'diagram', nodeTexts: form.nodeTexts }
    }
    case 'drawing': {
      const drawing = binding.drawing
      if (!drawing) return null
      const edit: WordObjectEdit = { kind: 'drawing' }
      if (drawing.descr !== undefined) edit.descr = form.descr || null
      if (drawing.title !== undefined) edit.title = form.altTitle || null
      if (drawing.cx != null && drawing.cy != null) {
        if (form.cx || form.cy) {
          const cx = Number(form.cx), cy = Number(form.cy)
          if (!/^\d+$/.test(form.cx) || !/^\d+$/.test(form.cy) || cx <= 0 || cy <= 0 || cx > 99999999 || cy > 99999999) return null
          edit.cx = cx
          edit.cy = cy
        }
      }
      if (edit.descr === undefined && edit.title === undefined && edit.cx === undefined) return null
      return edit
    }
    default: return null
  }
}

export function NativeWordObjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const owner = useAppStore(state => state.getActiveDocumentId())
  const [targets, setTargets] = useState<WordObjectTarget[]>([])
  const [selected, setSelected] = useState('')
  const [form, setForm] = useState<EditForm>(emptyForm())
  const [blocks, setBlocks] = useState<WordObjectInsertionBlock[]>([])
  const [destination, setDestination] = useState('')
  const [newKind, setNewKind] = useState<WordAuthoredObjectSpec['kind']>('equation')
  const [newText, setNewText] = useState('')
  const [newChartType, setNewChartType] = useState<'bar' | 'line' | 'pie'>('bar')
  const [newChartTitle, setNewChartTitle] = useState('')
  const [newSeriesName, setNewSeriesName] = useState('')
  const [newCategories, setNewCategories] = useState('')
  const [newValues, setNewValues] = useState('')
  const scope = useRef<WordObjectScope | null>(null)
  const insertionCursor = useRef<number | null>(null)
  useEffect(() => {
    if (!open) return
    const state = useAppStore.getState(), editor = state.editor
    setSelected('')
    setForm(emptyForm())
    setTargets([])
    setBlocks([])
    setDestination('')
    setNewKind('equation')
    setNewText('')
    setNewChartType('bar')
    setNewChartTitle('')
    setNewSeriesName('')
    setNewCategories('')
    setNewValues('')
    scope.current = null
    if (!editor) return
    try {
      scope.current = captureWordObjectScope(editor)
      setTargets(wordObjectTargets(editor.state.doc))
      const insertionBlocks = wordObjectInsertionBlocks(editor.state.doc)
      setBlocks(insertionBlocks)
      const cursor = editor.state.selection.from
      const containing = insertionBlocks.find(block => cursor >= block.start && cursor <= block.end)
      setDestination(containing ? String(containing.end) : insertionBlocks[0] ? String(insertionBlocks[0].end) : '')
      insertionCursor.current = containing ? cursor : null
    } catch {
      scope.current = null
      state.addToast('error', 'Captured Word objects are unavailable for this document.')
    }
  }, [open, owner])

  const editable = targets.filter(target => target.editable || target.structural)
  const readOnly = targets.filter(target => !target.editable && !target.structural)
  const current = editable.find(target => String(target.pos) === selected)
  const select = (value: string) => {
    setSelected(value)
    const target = editable.find(candidate => String(candidate.pos) === value)
    setForm(target ? formFor(target) : emptyForm())
  }
  const patch = (partial: Partial<EditForm>) => setForm(previous => ({ ...previous, ...partial }))
  const edit = current && current.editKind !== 'equationText' ? editFor(current, form) : null
  const textValid = !!current && current.editKind === 'equationText' && isWordInlineObjectText(form.text)
  const apply = () => {
    const state = useAppStore.getState()
    if (!scope.current || !current) {
      state.addToast('error', 'Select a captured object first.')
      return
    }
    try {
      if (current.editKind === 'equationText') {
        applyWordObjectText(scope.current, current.pos, form.text)
        state.addToast('success', 'Equation text updated in the document. Save As writes it into the captured package.')
      } else {
        if (!edit) {
          state.addToast('error', 'The edit is invalid or exceeds its limits.')
          return
        }
        applyWordObjectEdit(scope.current, current.pos, edit)
        state.addToast('success', `${current.label} updated in the document. Save As writes it into the captured package.`)
      }
      onClose()
    } catch (error) {
      state.addToast('error', (error as Error).message)
    }
  }

  const tokenStructures = current?.binding.equation?.tokens?.map(token => token.structure) ?? []
  const parent = current && blocks.find(block => current.pos >= block.start && current.pos < block.end)
  const siblings = parent ? targets.filter(target => target.structural && target.pos >= parent.start && target.pos < parent.end) : []
  const siblingIndex = siblings.findIndex(target => target.pos === current?.pos)
  const structural = (operation: 'remove' | 'earlier' | 'later') => {
    if (!scope.current || !current) return
    try {
      if (operation === 'remove') removeWordObject(scope.current, current.pos)
      else moveWordObject(scope.current, current.pos, operation)
      onClose()
    } catch (error) { useAppStore.getState().addToast('error', (error as Error).message) }
  }
  let newSpec: WordAuthoredObjectSpec | null = newKind === 'equation' ? { kind: 'equation', text: newText } :
    newKind === 'diagram' ? { kind: 'diagram', nodeTexts: newText.split('\n') } :
      { kind: 'chart', chartType: newChartType, title: newChartTitle || null,
        series: [{ name: newSeriesName || null, categories: newCategories ? newCategories.split(',').map(value => value.trim()) : [],
          values: newValues.split(',').map(value => value.trim()) }] }
  if (!isWordAuthoredObjectSpec(newSpec)) newSpec = null
  const insert = () => {
    if (!scope.current || !newSpec || !destination) return
    try {
      const block = blocks.find(item => String(item.end) === destination)
      if (!block) throw new Error('Select a paragraph for insertion')
      const cursor = insertionCursor.current
      const pos = cursor !== null && cursor >= block.start && cursor <= block.end ? cursor : block.end
      insertWordObject(scope.current, pos, newSpec)
      onClose()
    } catch (error) { useAppStore.getState().addToast('error', (error as Error).message) }
  }

  return <Dialog open={open && !!owner} onClose={onClose} fullWidth maxWidth="sm">
    <DialogTitle>Captured Word objects</DialogTitle>
    <DialogContent>
      <Typography variant="body2" sx={{ mb: 1 }}>
        Equations can be re-authored as bounded `m:t` text — whole-text or per structured slot (numerator,
        radicand, exponent, ...). Charts expose their captured title and series caches, SmartArt its node texts
        and pictures their alt text and extents. Structure, styling, relationships and every other source byte
        stay captured during bounded edits. Equations, charts and SmartArt can also be inserted,
        removed or reordered within supported native paragraphs. Undo applies to each operation.
      </Typography>
      <Typography variant="caption" sx={{ display: 'block', mb: 2 }}>
        Embedded OLE objects, field frames, tracked changes and markers are preserved read-only here. Embedded
        payloads are hashed and never opened, parsed or executed. Field instructions are never executed and a
        field&apos;s cached display text stays owned by the native field catalog. Objects with a verified
        visual rendering (equation structures, chart and picture previews) render it; every other visible
        object or source slot refuses preview and print.
      </Typography>
      {!targets.length && <Typography variant="body2">No captured Word objects in this document.</Typography>}
      {!!targets.length && <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
        {targets.length} captured object{targets.length === 1 ? '' : 's'}
        {editable.length ? `, ${editable.length} editable or structural` : ''}
        {readOnly.length ? `, ${readOnly.length} preserved read-only` : ''}.
      </Typography>}
      {!!editable.length && <>
        <Select size="small" fullWidth value={selected} displayEmpty inputProps={{ 'aria-label': 'Word object' }}
          onChange={event => select(String(event.target.value))} sx={{ mb: 1 }}>
          <MenuItem value=""><em>Select an object</em></MenuItem>
          {editable.map(target => <MenuItem key={target.pos} value={String(target.pos)}>
            {target.label} at {target.ownerBlockId ?? 'captured paragraph'}
          </MenuItem>)}
        </Select>
        {current?.structural && <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
          <Button onClick={() => structural('earlier')} disabled={siblingIndex <= 0}>Move earlier</Button>
          <Button onClick={() => structural('later')} disabled={siblingIndex < 0 || siblingIndex === siblings.length - 1}>Move later</Button>
          <Button color="error" onClick={() => structural('remove')}>Remove object</Button>
        </Box>}
        {current?.editKind === 'equationText' && <TextField size="small" fullWidth multiline label="Equation text"
          value={form.text} error={!isWordInlineObjectText(form.text)}
          helperText={!isWordInlineObjectText(form.text)
            ? 'Equation text is invalid or exceeds its limit.'
            : 'Bounded plain text for the captured math runs. Structure changes refuse.'}
          onChange={event => patch({ text: event.target.value })} />}
        {current?.editKind === 'equationTokens' && <Box>
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
            One bounded text value per captured math run; the slot list mirrors the captured structure.
          </Typography>
          {form.tokens.map((token, index) => <TextField key={index} size="small" fullWidth sx={{ mb: 0.5 }}
            label={`${tokenStructures[index] ?? 'run'} #${index + 1}`} value={token}
            error={!isWordInlineObjectText(token)}
            onChange={event => patch({ tokens: form.tokens.map((entry, entryIndex) =>
              entryIndex === index ? event.target.value : entry) })} />)}
        </Box>}
        {current?.editKind === 'chart' && <Box>
          {current.binding.chart?.title !== undefined && <TextField size="small" fullWidth sx={{ mb: 1 }}
            label="Chart title" value={form.title} onChange={event => patch({ title: event.target.value })} />}
          {form.series.map((series, index) => <Box key={index} sx={{ mb: 1 }}>
            {(current.binding.chart?.series?.[index].name !== null) && <TextField size="small" fullWidth sx={{ mb: 0.5 }}
              label={`Series ${index + 1} name`} value={series.name}
              onChange={event => patch({ series: form.series.map((entry, entryIndex) => entryIndex === index
                ? { ...entry, name: event.target.value } : entry) })} />}
            <TextField size="small" fullWidth
              label={`Series ${index + 1} cached values (one per captured point, comma-separated display)`}
              value={series.values.join(', ')}
              onChange={event => {
                const pieces = event.target.value.split(',').map(piece => piece.trim())
                if (pieces.length !== series.values.length) {
                  patch({ series: form.series.map((entry, entryIndex) => entryIndex === index
                    ? { ...entry, values: event.target.value.split(',').map(piece => piece.trim())
                      .concat(series.values).slice(0, series.values.length) } : entry) })
                  return
                }
                patch({ series: form.series.map((entry, entryIndex) => entryIndex === index
                  ? { ...entry, values: pieces } : entry) })
              }} />
          </Box>)}
        </Box>}
        {current?.editKind === 'diagram' && <Box>
          {form.nodeTexts.map((nodeText, index) => <TextField key={index} size="small" fullWidth sx={{ mb: 0.5 }}
            label={`Node ${index + 1} text`} value={nodeText}
            onChange={event => patch({ nodeTexts: form.nodeTexts.map((entry, entryIndex) =>
              entryIndex === index ? event.target.value : entry) })} />)}
          {current?.binding.diagram && !current.binding.diagram.drawingSynced &&
            current.binding.diagram.drawingParts.length > 0 && <Typography variant="caption" color="warning.main">
            The cached drawing does not mirror these texts exactly; it stays flagged stale and byte-preserved.
          </Typography>}
        </Box>}
        {current?.editKind === 'drawing' && <Box>
          {current.binding.drawing?.descr !== undefined && <TextField size="small" fullWidth sx={{ mb: 0.5 }}
            label="Alt text (description)" value={form.descr} onChange={event => patch({ descr: event.target.value })} />}
          {current.binding.drawing?.title !== undefined && <TextField size="small" fullWidth sx={{ mb: 0.5 }}
            label="Alt text (title)" value={form.altTitle} onChange={event => patch({ altTitle: event.target.value })} />}
          {current.binding.drawing?.cx != null && <Box sx={{ display: 'flex', gap: 1 }}>
            <TextField size="small" label="Width (EMU)" value={form.cx}
              onChange={event => patch({ cx: event.target.value })} />
            <TextField size="small" label="Height (EMU)" value={form.cy}
              onChange={event => patch({ cy: event.target.value })} />
          </Box>}
        </Box>}
      </>}
      <Box sx={{ mt: 2 }}>
        <Typography variant="subtitle2">Insert Word object</Typography>
        <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
          Use an existing native body, table-cell or note paragraph. The current paragraph uses the
          captured cursor position; other destinations append the object. SmartArt is preserved natively
          but does not yet have a verified preview, so it blocks preview and print.
        </Typography>
        <Select size="small" fullWidth value={destination} displayEmpty inputProps={{ 'aria-label': 'Object destination' }}
          onChange={event => setDestination(String(event.target.value))} sx={{ mb: 1 }}>
          <MenuItem value=""><em>Select a paragraph</em></MenuItem>
          {blocks.map(block => <MenuItem key={block.pos} value={String(block.end)}>{block.label}
            {insertionCursor.current !== null && insertionCursor.current >= block.start && insertionCursor.current <= block.end ? ' (at cursor)' : ' (at end)'}
          </MenuItem>)}
        </Select>
        <Select size="small" fullWidth value={newKind} inputProps={{ 'aria-label': 'New object kind' }}
          onChange={event => setNewKind(event.target.value as WordAuthoredObjectSpec['kind'])} sx={{ mb: 1 }}>
          <MenuItem value="equation">Equation</MenuItem><MenuItem value="chart">Chart</MenuItem><MenuItem value="diagram">SmartArt</MenuItem>
        </Select>
        {newKind !== 'chart' ? <TextField size="small" fullWidth multiline
          label={newKind === 'equation' ? 'New equation text' : 'SmartArt node texts (one per line)'}
          value={newText} onChange={event => setNewText(event.target.value)} /> : <Box>
          <Select size="small" fullWidth value={newChartType} inputProps={{ 'aria-label': 'New chart type' }} sx={{ mb: 1 }}
            onChange={event => setNewChartType(event.target.value as 'bar' | 'line' | 'pie')}>
            <MenuItem value="bar">Bar</MenuItem><MenuItem value="line">Line</MenuItem><MenuItem value="pie">Pie</MenuItem>
          </Select>
          <TextField size="small" fullWidth label="New chart title" value={newChartTitle} sx={{ mb: 1 }} onChange={event => setNewChartTitle(event.target.value)} />
          <TextField size="small" fullWidth label="New series name" value={newSeriesName} sx={{ mb: 1 }} onChange={event => setNewSeriesName(event.target.value)} />
          <TextField size="small" fullWidth label="Categories (comma-separated)" value={newCategories} sx={{ mb: 1 }} onChange={event => setNewCategories(event.target.value)} />
          <TextField size="small" fullWidth label="Numeric values (comma-separated)" value={newValues} onChange={event => setNewValues(event.target.value)} />
        </Box>}
        <Button sx={{ mt: 1 }} disabled={!newSpec || !destination} onClick={insert}>Insert object</Button>
      </Box>
      {!!readOnly.length && <Box sx={{ mt: 2 }}>
        <Typography variant="subtitle2">Preserved read-only</Typography>
        {readOnly.slice(0, 50).map(target => <Typography key={target.pos} variant="caption" sx={{ display: 'block' }}>
          {target.label} at {target.ownerBlockId ?? 'captured paragraph'}
          {target.binding.kind === 'embedded' && target.binding.embedded?.progId ? ` (${target.binding.embedded.progId})` : ''}
          {target.binding.kind === 'field' && target.binding.field?.cachedText ? ` — cached “${target.binding.field.cachedText}”` : ''}
          {target.binding.kind === 'revision' && target.binding.revision?.text ? ` — “${target.binding.revision.text}”` : ''}
          {' '}— preserved source bytes, no editing surface here.
        </Typography>)}
      </Box>}
    </DialogContent>
    <DialogActions>
      <Button onClick={onClose}>Cancel</Button>
      <Button disabled={!current?.editable || (current.editKind === 'equationText' ? !textValid : !edit)} onClick={apply}>
        Apply object edit
      </Button>
    </DialogActions>
  </Dialog>
}
