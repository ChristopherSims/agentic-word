import { useState } from 'react'
import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material'
import type { AgentMemoryEntry } from '../../shared/types'

const MAX_CONTENT = 100_000
const TYPES: AgentMemoryEntry['type'][] = ['fact', 'preference', 'decision', 'correction', 'summary']

/** IPC handlers can resolve with an error envelope instead of rejecting. */
export function memoryResult<T>(result: T | undefined): T {
  if (result === undefined || result === null) throw new Error('Memory service is unavailable. Please try again.')
  if (typeof result === 'object' && 'success' in result && result.success === false) {
    throw new Error('error' in result && typeof result.error === 'string' ? result.error : 'The memory action could not be completed.')
  }
  return result
}

export function MemoryEntryForm({ documentId, entry, readOnly, onSaved, onCancel, onBusyChange }: {
  documentId: string
  entry?: AgentMemoryEntry
  readOnly: boolean
  onSaved: () => void
  onCancel: () => void
  onBusyChange: (busy: boolean) => void
}) {
  const [content, setContent] = useState(entry?.content ?? '')
  const [type, setType] = useState<AgentMemoryEntry['type']>(entry?.type ?? 'fact')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const tooLong = content.length > MAX_CONTENT

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (busy || readOnly || !content.trim() || tooLong) return
    setError('')
    setBusy(true)
    onBusyChange(true)
    try {
      if (entry) memoryResult(await window.wordapp?.agent.memoryUpdate(entry.id, content.trim()))
      else memoryResult(await window.wordapp?.agent.memoryCreate(documentId, type, content.trim()))
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save memory. Your draft has been kept.')
    } finally {
      setBusy(false)
      onBusyChange(false)
    }
  }

  return (
    <Box component="form" onSubmit={save} aria-label={entry ? 'Edit memory' : 'New memory'}>
      <Stack spacing={1.5}>
        <Typography variant="subtitle2">{entry ? 'Edit memory' : 'Add a memory'}</Typography>
        {!entry && (
          <TextField
            label="Memory type" select size="small" value={type} disabled={busy || readOnly}
            slotProps={{ select: { native: true } }}
            onChange={(event) => setType(event.target.value as AgentMemoryEntry['type'])}
          >
            {TYPES.map((value) => <option key={value} value={value}>{value[0].toUpperCase() + value.slice(1)}</option>)}
          </TextField>
        )}
        <TextField
          label="Memory content" autoFocus fullWidth multiline minRows={3} maxRows={10}
          value={content} onChange={(event) => setContent(event.target.value)}
          disabled={busy || readOnly} error={tooLong}
          helperText={tooLong ? 'Memory must be 100,000 characters or fewer.' : `${content.length.toLocaleString()} / 100,000 characters`}
          placeholder="For example: Use British spelling and keep paragraphs short."
        />
        <Typography variant="caption" color="text.secondary">
          {entry
            ? `${entry.scope === 'global' ? 'Changes apply to all documents. ' : ''}Editing keeps this memory’s current approval status.`
            : 'Saved as an approved memory for this document. The agent can use it in future responses.'}
        </Typography>
        {error && <Alert severity="error">{error}</Alert>}
        <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
          <Button onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button type="submit" variant="contained" disabled={busy || readOnly || !content.trim() || tooLong || (!!entry && content === entry.content)}>
            {busy ? 'Saving…' : entry ? 'Save changes' : 'Save memory'}
          </Button>
        </Stack>
      </Stack>
    </Box>
  )
}
