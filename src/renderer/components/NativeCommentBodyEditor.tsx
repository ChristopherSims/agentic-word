import { useState } from 'react'
import { Box, Button, Checkbox, FormControlLabel, MenuItem, Select, TextField, Typography } from '@mui/material'
import {
  COMMENT_BODY_FONT_SIZE_MAX, COMMENT_BODY_FONT_SIZE_MIN, COMMENT_BODY_INLINE_LIMIT, COMMENT_BODY_PARAGRAPH_LIMIT,
  isWordCommentBody, isWordCommentBodyColor, isWordCommentBodyFontSize, wordCommentBodyAlignments,
  wordCommentBodyInlineCount,
  type WordCommentBody, type WordCommentBodyInline, type WordCommentBodyParagraph, type WordCommentBodyText
} from '../../shared/ooxml-comment-body'

/** Typed controls only: captured paragraph metadata is retained, never edited as XML. */
export function NativeCommentBodyEditor({ value, onChange }: {
  value: WordCommentBody
  onChange: (body: WordCommentBody) => void
}) {
  const [error, setError] = useState('')
  const update = (edit: (body: WordCommentBody) => void) => {
    const next = structuredClone(value)
    edit(next)
    if (!isWordCommentBody(next)) {
      setError('Comment body exceeds its limits or contains unsupported text characters.')
      return
    }
    setError('')
    onChange(next)
  }
  const add = (paragraph: number, inline: WordCommentBodyInline) =>
    update(body => { body.paragraphs[paragraph].inlines.push(inline) })
  const full = wordCommentBodyInlineCount(value) >= COMMENT_BODY_INLINE_LIMIT
  return <Box sx={{ mt: 1 }}>
    <Typography variant="caption">
      Paragraphs, text, tabs and line breaks only. Bold, italic, underline, strike, text color and font size apply
      to each text piece; alignment applies per paragraph. Captured paragraph identities are not editable.
    </Typography>
    {value.paragraphs.map((paragraph, paragraphIndex) => <Box key={paragraphIndex} sx={{ mt: 1, p: 1, border: 1, borderColor: 'divider' }}>
      <Typography variant="subtitle2">Body paragraph {paragraphIndex + 1}</Typography>
      <Select size="small" displayEmpty sx={{ my: 1, minWidth: 220 }}
        value={paragraph.alignment ?? ''}
        inputProps={{ 'aria-label': `Paragraph alignment ${paragraphIndex + 1}` }}
        onChange={event => update(body => {
          const target: WordCommentBodyParagraph = body.paragraphs[paragraphIndex]
          const chosen = event.target.value
          if (chosen) target.alignment = chosen as WordCommentBodyParagraph['alignment']
          else delete target.alignment
        })}>
        <MenuItem value=""><em>No alignment (inherited)</em></MenuItem>
        {wordCommentBodyAlignments.map(alignment =>
          <MenuItem key={alignment} value={alignment}>
            {alignment === 'both' ? 'Justify' : `${alignment[0].toUpperCase()}${alignment.slice(1)}`}
          </MenuItem>)}
      </Select>
      {paragraph.inlines.map((inline, inlineIndex) => {
        const label = `${paragraphIndex + 1}.${inlineIndex + 1}`
        return <Box key={inlineIndex} sx={{ my: 1 }}>
          {inline.kind === 'text' ? <>
            <TextField fullWidth size="small" label={`Body text ${label}`} value={inline.text}
              onChange={event => update(body => {
                (body.paragraphs[paragraphIndex].inlines[inlineIndex] as WordCommentBodyText).text = event.target.value
              })} />
            {(['bold', 'italic', 'underline', 'strike'] as const).map(mark =>
              <FormControlLabel key={mark} label={`${mark[0].toUpperCase()}${mark.slice(1)} ${label}`}
                control={<Checkbox size="small" checked={inline[mark]} onChange={event => update(body => {
                  (body.paragraphs[paragraphIndex].inlines[inlineIndex] as WordCommentBodyText)[mark] = event.target.checked
                })} />} />)}
            <TextField size="small" label={`Text color ${label} (hex)`} value={inline.color ?? ''}
              placeholder="RRGGBB" sx={{ width: 180, mr: 1 }}
              onChange={event => {
                const typed = event.target.value.trim().replace(/^#/, '')
                if (typed === '') {
                  update(body => { delete (body.paragraphs[paragraphIndex].inlines[inlineIndex] as WordCommentBodyText).color })
                } else if (isWordCommentBodyColor(typed)) {
                  update(body => { (body.paragraphs[paragraphIndex].inlines[inlineIndex] as WordCommentBodyText).color = typed })
                } else {
                  setError('Text color must be six hex digits (RRGGBB); clear the field to inherit.')
                }
              }} />
            <TextField size="small" type="number" label={`Font size ${label} (pt)`}
              value={inline.fontSize != null ? inline.fontSize / 2 : ''}
              slotProps={{ htmlInput: { min: COMMENT_BODY_FONT_SIZE_MIN / 2, max: COMMENT_BODY_FONT_SIZE_MAX / 2, step: 0.5 } }}
              sx={{ width: 140 }}
              onChange={event => {
                const typed = event.target.value
                if (typed === '') {
                  update(body => { delete (body.paragraphs[paragraphIndex].inlines[inlineIndex] as WordCommentBodyText).fontSize })
                  return
                }
                const points = Number(typed)
                const halfPoints = Math.round(points * 2)
                if (Number.isFinite(points) && isWordCommentBodyFontSize(halfPoints)) {
                  update(body => { (body.paragraphs[paragraphIndex].inlines[inlineIndex] as WordCommentBodyText).fontSize = halfPoints })
                } else {
                  setError(`Font size must be between ${COMMENT_BODY_FONT_SIZE_MIN / 2}pt and ${COMMENT_BODY_FONT_SIZE_MAX / 2}pt; clear the field to inherit.`)
                }
              }} />
          </> : <Typography variant="body2">{inline.kind === 'tab' ? 'Tab' : 'Line break'} {label}</Typography>}
          <Button size="small" onClick={() => update(body => { body.paragraphs[paragraphIndex].inlines.splice(inlineIndex, 1) })}>
            Remove piece {label}
          </Button>
        </Box>
      })}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
        <Button size="small" disabled={full} onClick={() => add(paragraphIndex,
          { kind: 'text', text: '', bold: false, italic: false, underline: false, strike: false })}>
          Add text to paragraph {paragraphIndex + 1}
        </Button>
        <Button size="small" disabled={full} onClick={() => add(paragraphIndex, { kind: 'tab' })}>
          Add tab to paragraph {paragraphIndex + 1}
        </Button>
        <Button size="small" disabled={full} onClick={() => add(paragraphIndex, { kind: 'break' })}>
          Add line break to paragraph {paragraphIndex + 1}
        </Button>
        <Button size="small" disabled={value.paragraphs.length === 1}
          onClick={() => update(body => { body.paragraphs.splice(paragraphIndex, 1) })}>
          Remove paragraph {paragraphIndex + 1}
        </Button>
      </Box>
    </Box>)}
    <Button size="small" disabled={value.paragraphs.length >= COMMENT_BODY_PARAGRAPH_LIMIT}
      onClick={() => update(body => { body.paragraphs.push({ kind: 'paragraph', attributes: null, inlines: [] }) })}>
      Add body paragraph
    </Button>
    {error && <Typography role="alert" color="error" variant="body2">{error}</Typography>}
  </Box>
}
