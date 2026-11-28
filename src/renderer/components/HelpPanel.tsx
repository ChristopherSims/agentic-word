import React, { type FC } from 'react'
import { Box, Typography, Tabs, Tab, IconButton, TextField, List, ListItem, Chip, Stack, Button, Dialog, DialogTitle, DialogContent } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import SearchIcon from '@mui/icons-material/Search'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import ExpandIcon from '@mui/icons-material/OpenInNew'
import { useAppStore } from '../store/app-store'
import { DocumentationPanel } from './DocumentationPanel'
import { TUTORIAL_LIST } from './TutorialMode'

export const HelpPanel: FC = () => {
  const { helpPanelOpen, helpPanelView, setHelpPanelOpen, setHelpPanelView, setTutorialMode } = useAppStore()
  const [searchQuery, setSearchQuery] = React.useState('')
  const [docsPanelOpen, setDocsPanelOpen] = React.useState(false)

  if (!helpPanelOpen) return null

  const faqs = [
    {
      q: 'How do I save my document?',
      a: 'Use Ctrl+S or File → Save to save your work. Native .docx files preserve original package bytes for untouched parts, and an ordered recovery log protects unsaved edits.'
    },
    {
      q: 'Does Lexicon preserve Word (.docx) formatting?',
      a: 'Yes. Lexicon uses a source-pinned OOXML backend that preserves styles, themes, body tabs, headers/footers, comments, tracked changes, and unsupported XML parts instead of flattening them.'
    },
    {
      q: 'How do I edit headers, footers, or section stories?',
      a: 'Open Print Preview and click Section stories… to manage default, first-page, and even-page headers/footers, link or unlink sections, and edit rich story content through canonical review.'
    },
    {
      q: 'How does the AI Agent work with my document?',
      a: 'Open the Agent workspace to draft or revise text. Agent edits are proposed for review before modifying your document, and Lexicon also supports local MCP connections for external agents.'
    },
    {
      q: 'How does version control (VCS) work?',
      a: 'Lexicon tracks document history in a local Git repository per document. Open View → VCS to commit snapshots, create branches, compare diffs, and restore earlier revisions.'
    },
    {
      q: 'What formats can I export to?',
      a: 'Lexicon saves natively to .docx and exports to PDF, HTML, Markdown, EPUB, LaTeX, RTF, and more via File → Export.'
    },
    {
      q: 'How do I enable dark mode or change themes?',
      a: 'Go to Settings → Appearance to switch between Paper, Graphite, and custom themes.'
    }
  ]

  const resources = [
    { title: 'Repository & README', url: 'https://github.com/ChristopherSims/agentic-word', icon: '📖' },
    { title: 'OOXML Compatibility Matrix', url: 'https://github.com/ChristopherSims/agentic-word/blob/master/docs/ooxml-compatibility-matrix.md', icon: '📄' },
    { title: 'Live Editor MCP Guide', url: 'https://github.com/ChristopherSims/agentic-word/blob/master/docs/live-editor-mcp.md', icon: '🔌' },
    { title: 'Changelog (v0.7.5)', url: 'https://github.com/ChristopherSims/agentic-word/blob/master/CHANGELOG.md', icon: '📝' },
    { title: 'GitHub Issues', url: 'https://github.com/ChristopherSims/agentic-word/issues', icon: '🐛' }
  ]

  const q = searchQuery.toLowerCase()
  const filteredTutorials = TUTORIAL_LIST.filter(t => t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
  const filteredFaqs = faqs.filter(f => f.q.toLowerCase().includes(q) || f.a.toLowerCase().includes(q))
  const filteredResources = resources.filter(r => r.title.toLowerCase().includes(q))

  const handleOpenTutorial = (id: string) => {
    setHelpPanelOpen(false)
    setTutorialMode(true, id)
  }

  return (
    <Dialog
      open={helpPanelOpen}
      onClose={() => setHelpPanelOpen(false)}
      fullWidth
      scroll="paper"
      sx={{
        '& .MuiDialog-container': { height: '100%', alignItems: 'flex-start' },
        '& .MuiDialog-paper': {
          height: '85vh',
          maxHeight: '90vh',
          mx: 2,
          mt: 2,
          display: 'flex',
          flexDirection: 'column',
        }, maxWidth: 'sm',
      }}
    >
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1, px: 2 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, mr: 'auto' }}>
          <Box component="span" sx={{ px: 1, py: 0.25, borderRadius: 0.75, bgcolor: 'var(--accent-muted)', color: 'var(--accent)', border: 1, borderColor: 'var(--accent)', fontSize: '0.8rem', mr: 1 }}>Help</Box>
          Lexicon Help & Documentation
        </Typography>
        <IconButton onClick={() => setHelpPanelOpen(false)} sx={{ p: 1 }}><CloseIcon /></IconButton>
      </DialogTitle>

      <Box sx={{ px: 2, py: 1, borderBottom: 1, borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center', bgcolor: 'action.hover', borderRadius: 0.75, pl: 1 }}>
          <SearchIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
          <TextField size="small" variant="standard" placeholder="Search help..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} slotProps={{ input: { disableUnderline: true } }} sx={{ flex: 1, '& .MuiInputBase-input': { fontSize: 12 } }} />
        </Box>
      </Box>

      <Tabs value={helpPanelView === 'highlights' ? 'tutorials' : helpPanelView} onChange={(_, view) => setHelpPanelView(view)} variant="fullWidth" sx={{ borderBottom: 1, borderColor: 'divider', px: 2 }}>
        <Tab label="Tutorials" value="tutorials" sx={{ fontSize: 12, textTransform: 'none' }} />
        <Tab label="FAQ" value="faq" sx={{ fontSize: 12, textTransform: 'none' }} />
        <Tab label="Resources" value="resources" sx={{ fontSize: 12, textTransform: 'none' }} />
      </Tabs>

      <Box sx={{ px: 2, py: 1 }}>
        <Button size="small" variant="contained" endIcon={<ExpandIcon sx={{ fontSize: 14 }} />} onClick={() => setDocsPanelOpen(true)} fullWidth sx={{ textTransform: 'none', fontSize: 12, py: 0.75 }}>
          View Full Documentation
        </Button>
      </Box>

      <DialogContent sx={{ flex: 1, overflow: 'auto', p: 2, minHeight: 0 }}>
        {(helpPanelView === 'tutorials' || helpPanelView === 'highlights') && (
          <Box>
            <Typography variant="caption" sx={{ display: 'block', mb: 1, fontSize: 12, textTransform: 'uppercase', fontWeight: 600 }}>Interactive Tutorials</Typography>
            <List dense sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {filteredTutorials.map((tut) => (
                <ListItem key={tut.id} sx={{ p: 1, bgcolor: 'action.hover', borderRadius: 0.75, border: 1, borderColor: 'divider', cursor: 'pointer', '&:hover': { bgcolor: 'action.selected' } }} onClick={() => handleOpenTutorial(tut.id)}>
                  <PlayArrowIcon sx={{ fontSize: 16, mr: 1, color: 'primary.main' }} />
                  <Box sx={{ flex: 1 }}>
                    <Typography variant="caption" sx={{ fontSize: 12, display: 'block', fontWeight: 600 }}>{tut.title}</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block' }}>{tut.description}</Typography>
                  </Box>
                  <Chip label={tut.duration} size="small" variant="outlined" sx={{ fontSize: 12, height: 18 }} />
                </ListItem>
              ))}
            </List>
          </Box>
        )}
        {helpPanelView === 'faq' && (
          <Box>
            <Typography variant="caption" sx={{ display: 'block', mb: 1, fontSize: 12, textTransform: 'uppercase', fontWeight: 600 }}>Frequently Asked Questions</Typography>
            <Stack spacing={1.5}>
              {filteredFaqs.map((faq, idx) => (
                <Box key={idx} sx={{ p: 1, bgcolor: 'action.hover', borderRadius: 0.75, border: 1, borderColor: 'divider' }}>
                  <Typography variant="caption" sx={{ fontSize: 12, display: 'block', mb: 0.5, fontWeight: 600 }}>{faq.q}</Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block', lineHeight: 1.4 }}>{faq.a}</Typography>
                </Box>
              ))}
            </Stack>
          </Box>
        )}
        {helpPanelView === 'resources' && (
          <Box>
            <Typography variant="caption" sx={{ display: 'block', mb: 1, fontSize: 12, textTransform: 'uppercase', fontWeight: 600 }}>External Resources</Typography>
            <List dense sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
              {filteredResources.map((res, idx) => (
                <ListItem key={idx} component="a" href={res.url} target="_blank" rel="noopener noreferrer" sx={{ p: 0.75, bgcolor: 'action.hover', borderRadius: 0.75, border: 1, borderColor: 'divider', textDecoration: 'none', color: 'inherit', '&:hover': { bgcolor: 'action.selected', borderColor: 'primary.main' } }}>
                  <Typography variant="caption" sx={{ fontSize: 12 }}>{res.icon} {res.title}</Typography>
                </ListItem>
              ))}
            </List>
          </Box>
        )}
      </DialogContent>

      <DocumentationPanel open={docsPanelOpen} onClose={() => setDocsPanelOpen(false)} />
    </Dialog>
  )
}
