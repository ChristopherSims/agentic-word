import React, { type FC } from 'react'
import { Dialog, DialogTitle, DialogContent, DialogActions, Button, Box, Typography, Stepper, Step, StepLabel, Card, CardContent } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import NavigateNextIcon from '@mui/icons-material/NavigateNext'
import NavigateBeforeIcon from '@mui/icons-material/NavigateBefore'
import { useAppStore } from '../store/app-store'

export interface TutorialStep {
  title: string
  description: string
  action: string
  hint: string
  illustration?: string
}

export interface Tutorial {
  id: string
  title: string
  duration: string
  description: string
  steps: TutorialStep[]
}

export const TUTORIALS: Record<string, Tutorial> = {
  intro: {
    id: 'intro',
    title: 'Getting Started with Lexicon',
    duration: '5 min',
    description: 'Learn the basics of Lexicon v0.7.5',
    steps: [
      {
        title: 'Welcome to Lexicon!',
        description: 'Lexicon is a native DOCX editor with source-preserving OOXML editing, Git-backed version control, Print Preview, and AI Agent integration.',
        action: 'Click "Next" to continue',
        hint: 'You can jump to any step using the stepper on the left.'
      },
      {
        title: 'Creating & Opening Documents',
        description: 'Create a new document with File → New (Ctrl+N) or open an existing Word (.docx) file with File → Open (Ctrl+O). Lexicon keeps an ordered recovery log so unsaved edits survive crashes.',
        action: 'Try creating or opening a document from the File menu',
        hint: 'Use Ctrl+S to save or Ctrl+Shift+S for Save As.'
      },
      {
        title: 'Editing & Formatting',
        description: 'Click in the editor to type. Use the toolbar or shortcuts (Ctrl+B bold, Ctrl+I italic, Ctrl+U underline) to format text, and open the Outline panel to navigate headings.',
        action: 'Type and format a paragraph in the editor',
        hint: 'Press Ctrl+/ or open Help → Keyboard Shortcuts for the full shortcut list.'
      },
      {
        title: 'AI Agent & Memory',
        description: 'Open the AI Agent workspace to draft, revise, or analyze your document. Agent edits are proposed for review before they touch your document, and memory stays local.',
        action: 'Open the Agent panel from the sidebar or View menu',
        hint: 'Lexicon also supports local MCP connections for external agents.'
      },
      {
        title: 'Git-Backed Version Control',
        description: 'Track document history with branches, commits, diffs, and restore points in the VCS panel. Native DOCX archives are preserved byte-for-byte in history.',
        action: 'Open the VCS panel from the View menu',
        hint: 'You can inspect diffs and restore earlier revisions without losing package fidelity.'
      }
    ]
  },
  ooxml: {
    id: 'ooxml',
    title: 'Native DOCX & OOXML Fidelity',
    duration: '5 min',
    description: 'Work with Word styles, tabs, stories, comments, and tracked changes',
    steps: [
      {
        title: 'Source-Pinned DOCX Editing',
        description: 'When you open a .docx file, Lexicon preserves unsupported XML parts, media, relationships, and styles rather than flattening them to HTML.',
        action: 'Open a .docx file to see native fidelity in action',
        hint: 'Unchanged documents save byte-identically; unsupported structures are protected or explicitly refused.'
      },
      {
        title: 'Styles, Themes & Body Tabs',
        description: 'Lexicon resolves Word style chains, toggle properties, theme color transforms, and explicit body tab stops (left, center, right, decimal, bar, and leaders) with measured layout.',
        action: 'Inspect paragraph styles or insert a body tab stop from the toolbar',
        hint: 'Inherited stops remain separate from direct paragraph formatting on save.'
      },
      {
        title: 'Headers, Footers & Section Stories',
        description: 'Open Print Preview → Section stories… to manage default, first-page, and even-page headers and footers, link/unlink sections, and edit rich story text, tables, fields, and images.',
        action: 'Open Print Preview and click Section stories…',
        hint: 'Every story change goes through canonical review before updating the document.'
      },
      {
        title: 'Comments & Tracked Revisions',
        description: 'Review classic and rich Word comments in the comment rail, reply or resolve threads, and accept or reject nested insertions and deletions.',
        action: 'Click a comment highlight or open the Review controls',
        hint: 'Review decisions stay pinned to exact source coordinates.'
      }
    ]
  },
  editing: {
    id: 'editing',
    title: 'Document Editing & Navigation',
    duration: '3 min',
    description: 'Master formatting, Find & Replace, breaks, and outlines',
    steps: [
      {
        title: 'Text & Paragraph Formatting',
        description: 'Use the toolbar or keyboard shortcuts for formatting:\n• Ctrl+B for bold\n• Ctrl+I for italic\n• Ctrl+U for underline\nUse inline page breaks when you need a manual page break inside a paragraph.',
        action: 'Format some text in the editor',
        hint: 'Use the floating toolbar on selected text for quick formatting.'
      },
      {
        title: 'Find & Replace',
        description: 'Use Ctrl+F to search or Ctrl+H to open Find & Replace across your document, including regex and case-sensitive options.',
        action: 'Press Ctrl+H to open Find & Replace',
        hint: 'You can step through matches one by one or replace all.'
      },
      {
        title: 'Document Outline & Footnotes',
        description: 'Navigate large documents with the Outline panel, which extracts headings automatically, and manage footnotes and endnotes from the Notes panel.',
        action: 'Open the Outline panel from the View menu',
        hint: 'Clicking any heading in the outline scrolls straight to it.'
      }
    ]
  },
  agent: {
    id: 'agent',
    title: 'AI Agent & MCP Integration',
    duration: '4 min',
    description: 'Use the built-in AI workspace and local MCP tools safely',
    steps: [
      {
        title: 'Review-First Agent Edits',
        description: 'The AI Agent proposes structured edits instead of silently overwriting your document. You can inspect, accept, or reject every change.',
        action: 'Open the Agent workspace and ask for a revision',
        hint: 'Configure your model provider and token budget in Settings → Agent.'
      },
      {
        title: 'Document Memory',
        description: 'Lexicon can remember document facts and preferences locally with explicit approval and retention controls in the Memory panel.',
        action: 'Open the Memory panel to review or manage saved entries',
        hint: 'Background summarization and sidecar features stay off unless you opt in.'
      },
      {
        title: 'Live & Standalone MCP',
        description: 'Connect external AI agents (such as Hermes Agent) to Lexicon over local MCP to read document structure and propose edits safely.',
        action: 'Check docs/live-editor-mcp.md in Full Documentation for setup',
        hint: 'Click "View Full Documentation" in the Help panel to read the MCP guides.'
      }
    ]
  },
  vcs: {
    id: 'vcs',
    title: 'Version Control (VCS)',
    duration: '4 min',
    description: 'Track document history with Git-backed commits and branches',
    steps: [
      {
        title: 'Commits & Branches',
        description: 'Lexicon stores document history in a local Git repository per document. Create named commits before major edits and branch to explore alternatives.',
        action: 'Open the VCS panel and create a commit',
        hint: 'Each commit snapshots both canonical content and native DOCX package state.'
      },
      {
        title: 'Diffs & Restore',
        description: 'Compare any two commits side-by-side and restore an earlier revision cleanly. Protected branches prevent accidental history rewrites.',
        action: 'Select a commit in the VCS panel to inspect its diff',
        hint: 'You can also export unified diffs from the VCS panel.'
      }
    ]
  },
  export: {
    id: 'export',
    title: 'Print Preview & Export',
    duration: '3 min',
    description: 'Verify pagination and export to DOCX, PDF, and other formats',
    steps: [
      {
        title: 'Measured Print Preview',
        description: 'Open Print Preview to inspect page breaks, multi-column sections, headers/footers, notes, and tab stops before printing or exporting.',
        action: 'Open Print Preview from the File or View menu',
        hint: 'If a layout overflows or cannot be proven, Print Preview surfaces an explicit warning instead of silently clipping.'
      },
      {
        title: 'Export Formats',
        description: 'Save natively as .docx or export to PDF, HTML, Markdown, EPUB, LaTeX, RTF, and more from File → Export.',
        action: 'Open File → Export to see available formats',
        hint: 'Native .docx Save As preserves original package bytes for untouched parts.'
      }
    ]
  }
}

export const TUTORIAL_LIST: Tutorial[] = Object.values(TUTORIALS)

export const TutorialMode: FC = () => {
  const { tutorialMode, tutorialId, tutorialCurrentStep, setTutorialMode, setTutorialCurrentStep } = useAppStore()

  const currentTutorial = TUTORIALS[tutorialId] ?? TUTORIALS.intro
  const safeStepIndex = Math.min(Math.max(tutorialCurrentStep, 0), currentTutorial.steps.length - 1)
  const currentStep = currentTutorial.steps[safeStepIndex]

  const handleNext = () => {
    if (safeStepIndex < currentTutorial.steps.length - 1) {
      setTutorialCurrentStep(safeStepIndex + 1)
    } else {
      setTutorialMode(false)
    }
  }

  const handlePrev = () => {
    if (safeStepIndex > 0) {
      setTutorialCurrentStep(safeStepIndex - 1)
    }
  }

  const handleClose = () => {
    setTutorialMode(false)
    setTutorialCurrentStep(0)
  }

  return (
    <Dialog open={tutorialMode} onClose={handleClose} fullWidth sx={{ maxWidth: 'md' }}>
      <DialogTitle>
        {currentTutorial.title}
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', gap: 3, minHeight: 400 }}>
        {/* Stepper on the left */}
        <Box sx={{ minWidth: 200, maxWidth: 200 }}>
          <Stepper activeStep={safeStepIndex} orientation="vertical">
            {currentTutorial.steps.map((step, idx) => (
              <Step key={idx}>
                <StepLabel
                  sx={{
                    '& .MuiStepLabel-label': { fontSize: 12, cursor: 'pointer' },
                    '& .MuiStepLabel-label.Mui-active': { fontWeight: 600 }
                  }}
                  onClick={() => setTutorialCurrentStep(idx)}
                >
                  {step.title}
                </StepLabel>
              </Step>
            ))}
          </Stepper>
        </Box>

        {/* Content on the right */}
        <Box sx={{ flex: 1 }}>
          <Card sx={{ backgroundColor: 'action.hover', border: '1px solid', borderColor: 'divider' }}>
            <CardContent>
              <Typography variant="h6" sx={{ fontWeight: 600, mb: 1, fontSize: 14 }}>
                {currentStep?.title}
              </Typography>

              <Typography variant="body2" sx={{ mb: 2, fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
                {currentStep?.description}
              </Typography>

              <Box sx={{ p: 1.5, bgcolor: 'primary.light', borderRadius: 0.75, mb: 1.5 }}>
                <Typography variant="caption" sx={{ fontSize: 12, color: 'primary.dark', display: 'block', fontWeight: 600 }}>
                  ✓ Your Task
                </Typography>
                <Typography variant="caption" sx={{ fontSize: 12, color: 'primary.dark' }}>
                  {currentStep?.action}
                </Typography>
              </Box>

              <Box sx={{ p: 1, bgcolor: 'warning.light', borderRadius: 0.75 }}>
                <Typography variant="caption" sx={{ fontSize: 12, color: 'warning.dark', display: 'block', fontWeight: 600 }}>
                  💡 Hint
                </Typography>
                <Typography variant="caption" sx={{ fontSize: 12, color: 'warning.dark' }}>
                  {currentStep?.hint}
                </Typography>
              </Box>

              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 2, fontSize: 12 }}>
                Step {safeStepIndex + 1} of {currentTutorial.steps.length}
              </Typography>
            </CardContent>
          </Card>
        </Box>
      </DialogContent>

      <DialogActions>
        <Button onClick={handleClose} size="small">
          Skip
        </Button>
        <Button onClick={handlePrev} size="small" disabled={safeStepIndex === 0} startIcon={<NavigateBeforeIcon />}>
          Back
        </Button>
        <Button
          onClick={handleNext}
          variant="contained"
          size="small"
          endIcon={safeStepIndex === currentTutorial.steps.length - 1 ? <CloseIcon /> : <NavigateNextIcon />}
        >
          {safeStepIndex === currentTutorial.steps.length - 1 ? 'Finish' : 'Next'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
