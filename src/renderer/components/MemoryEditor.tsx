import { Dialog, DialogTitle, DialogContent, IconButton, Box, Typography } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import { useAppStore } from '../store/app-store'
import { MemoryPanel } from './MemoryPanel'

export function MemoryEditor() {
  const memoryOpen = useAppStore(s => s.memoryOpen)
  const memoryFilePath = useAppStore(s => s.memoryFilePath)
  const memoryDocumentId = useAppStore(s => s.memoryDocumentId)
  const closeMemoryPopup = useAppStore(s => s.closeMemoryPopup)

  if (!memoryOpen) return null

  const fileName = (memoryFilePath ? memoryFilePath.split(/[\\/]/).pop() : 'Untitled') ?? 'Untitled'
  const displayName = fileName.replace(/\.\w+$/, '')

  return (
    <Dialog
      open={memoryOpen}
      aria-labelledby="memory-editor-title"
      onClose={closeMemoryPopup}
      fullWidth
      maxWidth="sm"
      scroll="paper"
      sx={{
        '& .MuiDialog-paper': {
          maxHeight: '85vh',
          display: 'flex',
          flexDirection: 'column',
        },
      }}
    >
      <DialogTitle id="memory-editor-title" component="div" sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 2, px: 2.5, borderBottom: 1, borderColor: 'divider' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="h6">Memory</Typography>
          <Typography variant="body2" color="text.secondary" noWrap>{displayName}</Typography>
        </Box>
        <IconButton aria-label="Close memory" onClick={closeMemoryPopup}>
          <CloseIcon sx={{ fontSize: 18 }} />
        </IconButton>
      </DialogTitle>
      <DialogContent sx={{ overflow: 'auto', p: 2.5, minHeight: 0 }}>
        {/* Pinned identity (memory.md §10.2): stays bound to the document that
            was active when the popup opened, even if the user switches tabs */}
        <MemoryPanel documentId={memoryDocumentId ?? undefined} />
      </DialogContent>
    </Dialog>
  )
}