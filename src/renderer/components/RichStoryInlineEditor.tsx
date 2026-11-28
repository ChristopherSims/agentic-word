import { useState } from 'react'
import { Box, Button, MenuItem, TextField, Typography } from '@mui/material'
import type { WordRichStoryCatalogs } from '../../shared/word-story-rich-request'
import { formatStoryRange, insertStoryTextRun, moveStoryTextRun, moveStoryObject, insertStoryObject, STORY_INLINE_LIMIT,
  type StoryInline, type StoryRangeFormat } from '../utils/rich-story-inline-edit'

export function RichStoryInlineEditor({ nodes, onChange, catalogs, id, allowFields = true }: {
  nodes: StoryInline[]
  onChange: (nodes: StoryInline[]) => void
  catalogs: WordRichStoryCatalogs
  id: string
  allowFields?: boolean
}) {
  const [from, setFrom] = useState('0'), [to, setTo] = useState('1')
  const [format, setFormat] = useState<StoryRangeFormat>('bold')
  const [characterStyle, setCharacterStyle] = useState('')
  const [value, setValue] = useState('#FF0000')
  const [insertAt, setInsertAt] = useState('0'), [objectKind, setObjectKind] = useState('image')
  const [image, setImage] = useState(''), [width, setWidth] = useState('32'), [height, setHeight] = useState('32')
  const insert = () => {
    try {
      if (!/^\d+$/.test(insertAt)) throw new Error('Insertion index must be a whole number')
      let node: StoryInline
      if (objectKind === 'image') {
        const media = catalogs.media.find(item => item.checksum === image)
        if (!media || !/^\d+$/.test(width) || !/^\d+$/.test(height) ||
          Number(width) < 1 || Number(width) > 10000 || Number(height) < 1 || Number(height) > 10000) {
          throw new Error('Choose a verified image and dimensions from 1 to 10000 pixels')
        }
        node = { type: 'wordStoryImage', attrs: { checksum: media.checksum, mediaType: media.mediaType, width: Number(width), height: Number(height) } }
      } else {
        if (!allowFields || !['page', 'numPages'].includes(objectKind)) throw new Error('Fields are top-level only')
        node = { type: 'wordField', attrs: { kind: objectKind, cached: '1' } }
      }
      onChange(insertStoryObject(nodes, Number(insertAt), node)); setError('')
    } catch (failure) { setError((failure as Error).message) }
  }
  const [error, setError] = useState('')
  const apply = (remove: boolean) => {
    try {
      if (!/^\d+$/.test(from) || !/^\d+$/.test(to)) throw new Error('Range offsets must be whole numbers')
      if (format === 'characterStyle' && !remove &&
        !catalogs.styles.some(style => style.type === 'character' && style.styleId === characterStyle)) {
        throw new Error('Choose a captured character style')
      }
      onChange(formatStoryRange(nodes, Number(from), Number(to), format, remove,
        format === 'characterStyle' ? characterStyle : value))
      setError('')
    } catch (failure) { setError((failure as Error).message) }
  }
  return <Box sx={{ width: '100%' }} data-testid={id}>
    <Typography variant="caption">Edit text or explicitly move image/field atoms. Breaks cannot move or be crossed.</Typography>
    {nodes.map((node, index) => node.type === 'text' ?
      <Box key={index} sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, my: 0.5 }}>
        <TextField label={`Text run ${index + 1}`} value={String(node.text ?? '')} size="small"
          slotProps={{ htmlInput: { 'data-testid': `${id}-text-${index}` } }}
          onChange={event => onChange(nodes.map((value, at) => at === index ? { ...value, text: event.target.value } : value))} />
        <Button size="small" disabled={nodes.length >= STORY_INLINE_LIMIT} data-testid={`${id}-insert-${index}`}
          onClick={() => onChange(insertStoryTextRun(nodes, index))}>Insert before</Button>
        <Button size="small" disabled={nodes[index - 1]?.type !== 'text'} data-testid={`${id}-up-${index}`}
          onClick={() => onChange(moveStoryTextRun(nodes, index, -1))}>Move up</Button>
        <Button size="small" disabled={nodes[index + 1]?.type !== 'text'} data-testid={`${id}-down-${index}`}
          onClick={() => onChange(moveStoryTextRun(nodes, index, 1))}>Move down</Button>
        <Button size="small" data-testid={`${id}-remove-${index}`}
          onClick={() => onChange(nodes.filter((_, at) => at !== index))}>Remove text run</Button>
      </Box> :
      <Box key={index} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography variant="caption" data-testid={`${id}-atom-${index}`}>
          {node.type === 'hardBreak' ? 'Line break' : node.type === 'wordField' ? 'Field' : 'Image'} (preserved)
        </Typography>
        <Button size="small" disabled={nodes.length >= STORY_INLINE_LIMIT} data-testid={`${id}-insert-${index}`}
          onClick={() => onChange(insertStoryTextRun(nodes, index))}>Insert text before object</Button>
        {['wordField', 'wordStoryImage'].includes(String(node.type)) && ([-1, 1] as const).map(direction =>
          <Button key={direction} size="small" data-testid={`${id}-object-${direction === -1 ? 'up' : 'down'}-${index}`}
            disabled={!nodes[index + direction] || nodes[index + direction].type === 'hardBreak'}
            onClick={() => onChange(moveStoryObject(nodes, index, direction))}>{direction === -1 ? 'Move object up' : 'Move object down'}</Button>)}
      </Box>)}
    <Button size="small" disabled={nodes.length >= STORY_INLINE_LIMIT} data-testid={`${id}-append`}
      onClick={() => onChange(insertStoryTextRun(nodes, nodes.length))}>Append text run</Button>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
      <TextField label="Range start" value={from} size="small" sx={{ width: 100 }}
        slotProps={{ htmlInput: { 'data-testid': `${id}-from` } }} onChange={event => setFrom(event.target.value)} />
      <TextField label="Range end" value={to} size="small" sx={{ width: 100 }}
        slotProps={{ htmlInput: { 'data-testid': `${id}-to` } }} onChange={event => setTo(event.target.value)} />
      <TextField select label="Range format" value={format} size="small"
        slotProps={{ htmlInput: { 'data-testid': `${id}-format` } }}
        onChange={event => setFormat(event.target.value as StoryRangeFormat)}>
        {(['bold', 'italic', 'underline', 'strike', 'characterStyle', 'color', 'fontFamily', 'fontSize', 'highlight'] as const).map(value =>
          <MenuItem key={value} value={value}>{value}</MenuItem>)}
      </TextField>
      {format === 'characterStyle' && <TextField select label="Character style" value={characterStyle} size="small"
        slotProps={{ htmlInput: { 'data-testid': `${id}-character-style` } }} onChange={event => setCharacterStyle(event.target.value)}>
        <MenuItem value="">(choose style)</MenuItem>
        {catalogs.styles.filter(style => style.type === 'character').map(style =>
          <MenuItem key={style.styleId} value={style.styleId}>{style.name || style.styleId}</MenuItem>)}
      </TextField>}
      {['color', 'fontFamily', 'fontSize', 'highlight'].includes(format) && <TextField label="Format value" value={value}
        size="small" slotProps={{ htmlInput: { 'data-testid': `${id}-value` } }} onChange={event => setValue(event.target.value)} />}
      <Button size="small" data-testid={`${id}-apply`} onClick={() => apply(false)}>Set range format</Button>
      <Button size="small" data-testid={`${id}-clear`} onClick={() => apply(true)}>Clear selected format</Button>
    </Box>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
      <TextField label="Insert at node index" value={insertAt} size="small"
        slotProps={{ htmlInput: { 'data-testid': `${id}-object-at` } }} onChange={event => setInsertAt(event.target.value)} />
      <TextField select label="Insert object" value={objectKind} size="small"
        slotProps={{ htmlInput: { 'data-testid': `${id}-object-kind` } }} onChange={event => setObjectKind(event.target.value)}>
        <MenuItem value="image">Verified image</MenuItem>
        {allowFields && <MenuItem value="page">PAGE</MenuItem>}
        {allowFields && <MenuItem value="numPages">NUMPAGES</MenuItem>}
      </TextField>
      {objectKind === 'image' && <>
        <TextField select label="Verified image" value={image} size="small"
          slotProps={{ htmlInput: { 'data-testid': `${id}-object-image` } }} onChange={event => setImage(event.target.value)}>
          <MenuItem value="">(choose image)</MenuItem>
          {catalogs.media.map(media => <MenuItem key={media.checksum} value={media.checksum}>{media.label}</MenuItem>)}
        </TextField>
        <TextField label="Image width" value={width} size="small" onChange={event => setWidth(event.target.value)} />
        <TextField label="Image height" value={height} size="small" onChange={event => setHeight(event.target.value)} />
      </>}
      <Button size="small" data-testid={`${id}-object-insert`} disabled={nodes.length >= STORY_INLINE_LIMIT} onClick={insert}>Insert object</Button>
    </Box>
    <Typography variant="caption">Offsets start at zero and count Unicode code points in text only, excluding objects.</Typography>
    {error && <Typography color="error" role="alert">{error}</Typography>}
  </Box>
}
