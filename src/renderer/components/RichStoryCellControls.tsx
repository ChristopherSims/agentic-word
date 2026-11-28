import { useState } from 'react'
import { Box, Button, MenuItem, TextField, Typography } from '@mui/material'
import { isStoryCellProperties, type StoryCellProperties } from '../../shared/word-story-cells'
import { mergeStoryCells, splitStoryCell } from '../utils/rich-story-cell-edit'
export function RichStoryCellControls({ table, onChange, id }: {
  table: Record<string, unknown>; onChange: (table: Record<string, unknown>) => void; id: string
}) {
  const [row, setRow] = useState('0'), [cell, setCell] = useState('0')
  const [endRow, setEndRow] = useState('0'), [endColumn, setEndColumn] = useState('1')
  const [fill, setFill] = useState('#FFFF00'), [color, setColor] = useState('#000000'), [size, setSize] = useState('4')
  const [style, setStyle] = useState('single'), [edge, setEdge] = useState('all'), [error, setError] = useState('')
  const run = (action: () => void) => { try { action(); setError('') } catch (failure) { setError((failure as Error).message) } }
  const integer = (value: string): number => {
    if (!/^\d+$/.test(value)) throw new Error('Cell coordinates must be nonnegative integers')
    return Number(value)
  }
  const patch = (operation: 'shade' | 'unshade' | 'border' | 'unborder') => run(() => {
    const next = structuredClone(table), rows = next.content as Array<{ content: Array<{ attrs?: StoryCellProperties }> }>
    const target = rows[integer(row)]?.content[integer(cell)]
    if (!target) throw new Error('Choose an existing physical cell')
    if (target.attrs?.verticalMerge === 'continue') throw new Error('Choose the merged cell anchor, not a continuation')
    const attrs = { ...target.attrs }
    if (operation === 'shade') attrs.shading = { fill: fill.toUpperCase(), color: 'auto', pattern: 'clear' }
    if (operation === 'unshade') delete attrs.shading
    if (operation === 'border' || operation === 'unborder') {
      attrs.borders = { ...attrs.borders }
      for (const key of edge === 'all' ? ['top', 'left', 'bottom', 'right'] as const : [edge as 'top']) {
        if (operation === 'unborder') delete attrs.borders[key]
        else attrs.borders[key] = { style: style as 'single', size: integer(size), color: color.toUpperCase() }
      }
      if (!Object.keys(attrs.borders).length) delete attrs.borders
    }
    if (!isStoryCellProperties(attrs)) throw new Error('Use six-digit RGB colors and border sizes 0–96 eighth-points')
    if (Object.keys(attrs).length) target.attrs = attrs
    else delete target.attrs
    if (target.attrs?.verticalMerge === 'restart') {
      const column = rows[integer(row)].content.slice(0, integer(cell)).reduce((sum, item) => sum + (item.attrs?.colSpan ?? 1), 0)
      for (let index = integer(row) + 1; index < rows.length; index++) {
        let at = 0
        const continuation = rows[index].content.find(item => {
          const found = at === column; at += item.attrs?.colSpan ?? 1; return found
        })
        if (continuation?.attrs?.verticalMerge !== 'continue') break
        continuation.attrs = { ...continuation.attrs }
        if (attrs.borders) continuation.attrs.borders = structuredClone(attrs.borders)
        else delete continuation.attrs.borders
        if (attrs.shading) continuation.attrs.shading = structuredClone(attrs.shading)
        else delete continuation.attrs.shading
      }
    }
    onChange(next)
  })
  const input = (label: string, value: string, set: (value: string) => void, key: string) =>
    <TextField label={label} value={value} size="small" sx={{ width: 130 }}
      slotProps={{ htmlInput: { 'data-testid': `${id}-${key}` } }} onChange={event => set(event.target.value)} />
  return <Box sx={{ my: 1 }}>
    <Typography variant="caption">Cell formatting uses zero-based row and physical-cell indices. Merge columns use logical grid indices.</Typography>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
      {input('Cell row', row, setRow, 'row')}{input('Cell / merge start column', cell, setCell, 'cell')}
      {input('Shading RGB', fill, setFill, 'fill')}
      <Button data-testid={`${id}-shade`} onClick={() => patch('shade')}>Set shading</Button>
      <Button data-testid={`${id}-unshade`} onClick={() => patch('unshade')}>Clear shading</Button>
      <TextField select label="Border edge" value={edge} size="small" onChange={event => setEdge(event.target.value)}>
        {['all', 'top', 'left', 'bottom', 'right'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
      </TextField>
      <TextField select label="Border style" value={style} size="small" onChange={event => setStyle(event.target.value)}>
        {['single', 'double', 'dotted', 'dashed', 'none', 'nil'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
      </TextField>
      {input('Border RGB', color, setColor, 'color')}{input('Border eighth-points', size, setSize, 'size')}
      <Button data-testid={`${id}-border`} onClick={() => patch('border')}>Set border</Button>
      <Button data-testid={`${id}-unborder`} onClick={() => patch('unborder')}>Clear border</Button>
      {input('Merge end row', endRow, setEndRow, 'end-row')}{input('Merge end column', endColumn, setEndColumn, 'end-column')}
      <Button data-testid={`${id}-merge`} disabled={!!table.attrs && !!(table.attrs as Record<string, unknown>).layout}
        onClick={() => run(() => onChange(mergeStoryCells(table, integer(row), integer(cell), integer(endRow), integer(endColumn))))}>Merge rectangle</Button>
      <Button data-testid={`${id}-split`} disabled={!!table.attrs && !!(table.attrs as Record<string, unknown>).layout}
        onClick={() => run(() => onChange(splitStoryCell(table, integer(row), integer(cell))))}>Split cell</Button>
    </Box>
    {error && <Typography role="alert" color="error">{error}</Typography>}
  </Box>
}
