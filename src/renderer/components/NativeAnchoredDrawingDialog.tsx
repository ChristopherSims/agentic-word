import { useState } from 'react'
import type { Editor } from '@tiptap/core'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, TextField } from '@mui/material'
import { AnchoredDrawingControls } from './AnchoredDrawingControls'
import { applyDrawing, assertDrawingScope, captureDrawingScope, deleteDrawing, editableAnchoredDrawings } from '../utils/anchored-drawing-editor'
import { emuToPixels, pixelsToEmu, type WordAnchorEdit } from '../../shared/ooxml-complex-content'
import { isWordAuthoredPolygonWrap, type WordAnchoredStructuralEdit } from '../../shared/ooxml-anchored-drawings'

const zero = { left: 0, top: 0, right: 0, bottom: 0 }
const defaults = { src: '', alt: '', width: 320, height: 200, wrap: 'square', wrapText: 'bothSides',
  behindDoc: false, positionH: { align: 'left', relativeFrom: 'page' },
  positionV: { align: 'top', relativeFrom: 'page' }, distance: zero, effectExtent: zero,
  wordEffects: null, wordWrapPolygon: null }
const pxRecord = (value: Record<string, number> | undefined) => Object.fromEntries(
  Object.entries(value ?? zero).map(([key, entry]) => [key, Math.round(emuToPixels(entry))])) as typeof zero

export function NativeAnchoredDrawingDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const [scope] = useState(() => captureDrawingScope(editor))
  const [drawings] = useState(() => editableAnchoredDrawings(scope.doc))
  const initial = drawings.find(item => item.targetId === scope.selectedTargetId) ??
    drawings.find(item => item.blockId === scope.afterBlockId)
  const [selected, setSelected] = useState(initial?.targetId ?? '')
  const [attrs, setAttrs] = useState<Record<string, any>>(() => initial ? { ...initial.attrs } : { ...defaults })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [key, setKey] = useState(0)
  const selectedDrawing = drawings.find(item => item.targetId === selected)
  const choose = (id: string) => {
    setSelected(id)
    setAttrs(id ? { ...drawings.find(item => item.targetId === id)!.attrs } : { ...defaults })
    setError(''); setKey(value => value + 1)
  }
  const loadImage = async () => {
    setLoading(true); setError('')
    try {
      assertDrawingScope(scope)
      const src = await window.wordapp.file.openImageDialog()
      assertDrawingScope(scope)
      if (src) setAttrs(current => ({ ...current, src }))
    } catch (err) { setError((err as Error).message) }
    finally { setLoading(false) }
  }
  const apply = (edit: WordAnchorEdit, structural?: WordAnchoredStructuralEdit) => {
    try {
      const next: Record<string, any> = { ...attrs, alt: attrs.alt ?? '' }
      for (const field of ['wrap', 'wrapText', 'behindDoc'] as const) if (edit[field] !== undefined) next[field] = edit[field]
      for (const field of ['distance', 'effectExtent'] as const) if (edit[field]) {
        next[field] = { ...(attrs[field] ?? attrs.wordAnchorGeometry?.[field] ?? zero), ...edit[field] }
      }
      if (structural?.wrap !== undefined) next.wrap = structural.wrap
      if (structural?.wrapText !== undefined) next.wrapText = structural.wrapText
      if (structural?.polygon !== undefined) next.wordWrapPolygon = structural.polygon === null ? null :
        { version: 1, wrap: structural.wrap, wrapText: structural.wrapText ?? attrs.wrapText ?? 'bothSides', polygon: structural.polygon }
      if (structural?.effects !== undefined) next.wordEffects = structural.effects
      if (!['square', 'tight', 'through'].includes(next.wrap)) next.wrapText = null
      applyDrawing(scope, selected || null, next)
      onClose()
    } catch (err) { setError((err as Error).message) }
  }
  const remove = () => {
    try { deleteDrawing(scope, selected); onClose() }
    catch (err) { setError((err as Error).message) }
  }
  const axis = (field: 'positionH' | 'positionV') => {
    const position = attrs[field] ?? (selected
      ? { align: field === 'positionH' ? 'left' : 'top' } : defaults[field])
    const alignments = field === 'positionH' ? ['left', 'center', 'right', 'inside', 'outside'] : ['top', 'center', 'bottom', 'inside', 'outside']
    const label = field === 'positionH' ? 'Horizontal' : 'Vertical'
    const mode = position.offsetEmu !== undefined ? 'offset' : position.align
    return <Box sx={{ display: 'flex', gap: 1, my: 1 }}>
      <TextField select size="small" label={`${label} placement`} value={mode} sx={{ minWidth: 180 }}
        onChange={event => setAttrs(current => ({ ...current, [field]: event.target.value === 'offset' ?
          { relativeFrom: position.relativeFrom, offsetEmu: 0 } : { relativeFrom: position.relativeFrom, align: event.target.value } }))}>
        {alignments.map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
        <MenuItem value="offset">Pixel offset</MenuItem>
      </TextField>
      {mode === 'offset' && <TextField size="small" type="number" label={`${label} offset (px)`}
        value={emuToPixels(position.offsetEmu)} onChange={event => setAttrs(current =>
          ({ ...current, [field]: { ...position, offsetEmu: pixelsToEmu(Number(event.target.value)) } }))} />}
      <TextField select size="small" label={`${label} reference`} value={position.relativeFrom ?? (selected ? '' : 'page')}
        onChange={event => setAttrs(current => {
          const { relativeFrom: _reference, ...value } = position
          return { ...current, [field]: event.target.value ? { ...value, relativeFrom: event.target.value } : value }
        })}>
        {selected && <MenuItem value="">Preserve source reference</MenuItem>}
        {(field === 'positionH' ? ['page', 'margin', 'column'] : ['page', 'margin', 'paragraph', 'line'])
          .map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
      </TextField>
    </Box>
  }
  const polygon = isWordAuthoredPolygonWrap(attrs.wordWrapPolygon) ? attrs.wordWrapPolygon : null
  return <Dialog open onClose={onClose} maxWidth="md" fullWidth aria-labelledby="floating-drawing-title">
    <DialogTitle id="floating-drawing-title">Floating drawing</DialogTitle>
    <DialogContent>
      <Alert severity="info" sx={{ mb: 2 }}>Native DOCX floating drawings (standalone and mixed-paragraph). Reference changes are explicit; preserve the source reference when no change is intended.
        Unsupported source drawing semantics refuse saving instead of being discarded.</Alert>
      {error && <Alert severity="error" role="alert" sx={{ mb: 1 }}>{error}</Alert>}
      <TextField select fullWidth size="small" disabled={loading} label="Drawing" value={selected} onChange={event => choose(event.target.value)}>
        <MenuItem value="">Insert new drawing</MenuItem>
        {drawings.map((item, index) => <MenuItem key={item.targetId} value={item.targetId}>
          {index + 1}. {item.attrs.alt || 'Drawing'}{item.mixed ? ' (mixed paragraph)' : ''}</MenuItem>)}
      </TextField>
      <Button onClick={loadImage} disabled={loading} sx={{ my: 1 }}>Choose image from disk</Button>
      {/^(data:image\/(?:png|jpeg|gif|webp);base64,)/.test(String(attrs.src)) &&
        <Box component="img" src={attrs.src} alt="Drawing draft" sx={{ display: 'block', maxWidth: 180, maxHeight: 100, mb: 1 }} />}
      <TextField fullWidth size="small" label="Alternative text" value={attrs.alt ?? ''}
        onChange={event => setAttrs(current => ({ ...current, alt: event.target.value }))} />
      <Box sx={{ display: 'flex', gap: 1, my: 1 }}>
        {(['width', 'height'] as const).map(field => <TextField key={field} size="small" type="number"
          label={field === 'width' ? 'Width (px)' : 'Height (px)'} value={attrs[field] ?? ''}
          onChange={event => setAttrs(current => ({ ...current, [field]: Number(event.target.value) }))} />)}
      </Box>
      {axis('positionH')}{axis('positionV')}
      <AnchoredDrawingControls key={key}
        wrap={['none', 'square', 'topAndBottom'].includes(attrs.wrap) ? attrs.wrap : 'square'}
        capturedPolygonWrap={!polygon && ['tight', 'through'].includes(attrs.wrap) ? attrs.wrap : undefined}
        behindDoc={attrs.behindDoc === true} wrapText={attrs.wrapText ?? attrs.wordAnchorGeometry?.wrapText ?? 'bothSides'}
        distance={pxRecord(attrs.distance ?? attrs.wordAnchorGeometry?.distance)}
        effectExtent={pxRecord(attrs.effectExtent ?? attrs.wordAnchorGeometry?.effectExtent)}
        polygon={polygon} effects={attrs.wordEffects ?? null} disabled={loading || !attrs.src} onApply={apply} />
    </DialogContent>
    <DialogActions>
      {selected && !selectedDrawing?.mixed && <Button color="error" onClick={remove}>Delete drawing</Button>}
      <Button onClick={onClose}>Cancel</Button>
    </DialogActions>
  </Dialog>
}
