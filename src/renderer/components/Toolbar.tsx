import React, { type FC, useState } from 'react'
import { type Editor, useEditorState } from '@tiptap/react'
import { Box, IconButton, Tooltip, Divider, Select, MenuItem, ToggleButton, ToggleButtonGroup, Chip, FormControl, Menu, ListItemIcon, ListItemText } from '@mui/material'
import NoteAddIcon from '@mui/icons-material/NoteAdd'
import FolderOpenIcon from '@mui/icons-material/FolderOpen'
import SaveIcon from '@mui/icons-material/Save'
import UndoIcon from '@mui/icons-material/Undo'
import RedoIcon from '@mui/icons-material/Redo'
import FormatBoldIcon from '@mui/icons-material/FormatBold'
import FormatItalicIcon from '@mui/icons-material/FormatItalic'
import FormatUnderlinedIcon from '@mui/icons-material/FormatUnderlined'
import StrikethroughSIcon from '@mui/icons-material/StrikethroughS'
import FormatListBulletedIcon from '@mui/icons-material/FormatListBulleted'
import FormatListNumberedIcon from '@mui/icons-material/FormatListNumbered'
import FormatQuoteIcon from '@mui/icons-material/FormatQuote'
import FormatAlignLeftIcon from '@mui/icons-material/FormatAlignLeft'
import FormatAlignCenterIcon from '@mui/icons-material/FormatAlignCenter'
import FormatAlignRightIcon from '@mui/icons-material/FormatAlignRight'
import FormatAlignJustifyIcon from '@mui/icons-material/FormatAlignJustify'
import TableChartIcon from '@mui/icons-material/GridOn'
import AddBoxIcon from '@mui/icons-material/AddBox'
import IndeterminateCheckBoxIcon from '@mui/icons-material/IndeterminateCheckBox'
import DeleteIcon from '@mui/icons-material/Delete'
import ImageIcon from '@mui/icons-material/Image'
import LinkIcon from '@mui/icons-material/Link'
import HorizontalRuleIcon from '@mui/icons-material/HorizontalRule'
import CommitIcon from '@mui/icons-material/SaveAs'
import SearchIcon from '@mui/icons-material/Search'
import ViewListIcon from '@mui/icons-material/ViewList'
import BarChartIcon from '@mui/icons-material/BarChart'
import SettingsIcon from '@mui/icons-material/Settings'
import ChatIcon from '@mui/icons-material/Chat'
import SuperscriptIcon from '@mui/icons-material/Superscript'
import GroupIcon from '@mui/icons-material/Group'
import CommentIcon from '@mui/icons-material/Comment'
import TrackChangesIcon from '@mui/icons-material/TrackChanges'
import PageBreakIcon from '@mui/icons-material/InsertPageBreak'
import KeyboardTabIcon from '@mui/icons-material/KeyboardTab'
import TocIcon from '@mui/icons-material/Toc'
import PrintIcon from '@mui/icons-material/Print'
import DifferenceIcon from '@mui/icons-material/Difference'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome'
import FunctionsIcon from '@mui/icons-material/Functions'
import MoreVertIcon from '@mui/icons-material/MoreVert'
import { useAppStore } from '../store/app-store'
import { useShallow } from 'zustand/react/shallow'
import { NativeAnchoredDrawingDialog } from './NativeAnchoredDrawingDialog'
import { NativeWordObjectDialog } from './NativeWordObjectDialog'
import { canAuthorInlinePageBreak } from '../utils/inline-page-break-authoring'
import { canAuthorNativeBodyTab, hasBoundNativeBodyTabDecimal, hasBoundNativeBodyTabDefaults } from '../utils/native-body-tab-authoring'

interface ToolbarProps {
  editor: Editor | null
  onOpen: () => void
  onNew: () => void
  onSave: () => void
}

const FONT_FAMILIES = ['Arial', 'Calibri', 'Cambria', 'Consolas', 'Courier New', 'Georgia', 'Helvetica', 'Segoe UI', 'Times New Roman', 'Verdana']
const FONT_SIZES = ['8', '9', '10', '11', '12', '14', '16', '18', '20', '24', '28', '36', '48', '72']

const TTip = ({ title, children }: { title: string; children: React.ReactElement }) => (
  <Tooltip title={title} arrow placement="bottom">{children}</Tooltip>
)

// Memo boundary: the toolbar is MUI/Emotion-heavy (measured as the largest
// React subtree cost during typing) and its props (editor + stable callbacks)
// do not change per keystroke, so parent-driven re-renders must bail out here.
// Its own useEditorState subscription keeps displayed formatting fresh.
const ToolbarImpl: FC<ToolbarProps> = ({ editor, onOpen, onNew, onSave }) => {
  const [drawingOpen, setDrawingOpen] = useState(false)
  const [objectDialogOpen, setObjectDialogOpen] = useState(false)
  const { toggleChatSidebar, setVcsPanelOpen, setVcsPanelView,
    pendingCount, setFindBarOpen, findBarOpen, inspectorOpen } = useAppStore(useShallow(state => ({
      toggleChatSidebar: state.toggleChatSidebar, setVcsPanelOpen: state.setVcsPanelOpen,
      setVcsPanelView: state.setVcsPanelView, setFindBarOpen: state.setFindBarOpen,
      findBarOpen: state.findBarOpen,
      // The agent workspace (inspector panel) narrows the editor; the toolbar
      // then stays single-row and collapses secondary tools into a kebab.
      inspectorOpen: state.inspectorOpen,
      pendingCount: state.pendingChanges.filter(change => change.status === 'pending').length
    })))

  // Subscribe to displayed formatting, not every cursor move or content update.
  const toolbarState = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      currentFontFamily: current?.getAttributes('textStyle').fontFamily || '',
      currentFontSize: current?.getAttributes('textStyle').fontSize || '',
      currentColor: current?.getAttributes('textStyle').color || '#000000',
      currentHighlight: current?.getAttributes('highlight').color || '#ffff00',
      headingFmt: current?.isActive('heading') ? `H${current.getAttributes('heading').level}` : '',
      active: ['bold', 'italic', 'underline', 'strike', 'bulletList', 'orderedList', 'blockquote', 'table']
        .map(name => current?.isActive(name) ?? false),
      headings: [1, 2, 3].map(level => current?.isActive('heading', { level }) ?? false),
      alignments: ['left', 'center', 'right', 'justify'].map(textAlign => current?.isActive({ textAlign }) ?? false),
      canUndo: current?.can().undo() ?? false, canRedo: current?.can().redo() ?? false,
      canInlinePageBreak: !!current && canAuthorInlinePageBreak(current.state.selection) &&
        (current.can().insertInlinePageBreak?.() ?? false),
      canBodyTab: !!current && canAuthorNativeBodyTab(current.state.selection) &&
        (current.can().insertWordTab?.() ?? false),
      bodyTabDefaultsBound: !!current && hasBoundNativeBodyTabDefaults(current.state.selection),
      bodyTabDecimalBound: !!current && hasBoundNativeBodyTabDecimal(current.state.selection)
    })
  })
  const { currentFontFamily, currentFontSize, currentColor, currentHighlight, headingFmt } = toolbarState ?? {
    currentFontFamily: '', currentFontSize: '', currentColor: '#000000', currentHighlight: '#ffff00', headingFmt: ''
  }
  // The explicit-stop label is inaccurate once a bound default-tab or decimal
  // context is available (the tab may advance to Word's implicit grid, or align
  // on the host decimal separator). The aria-label is stable for the legacy
  // context and switches only when a context is BOUND (binding only, never
  // eligibility: a disabled control still shows the accurate label). A bound
  // decimal context can include an earlier left/right/center target, so don't
  // claim that the next target itself is necessarily decimal.
  const bodyTabLabel = toolbarState?.bodyTabDecimalBound || toolbarState?.bodyTabDefaultsBound
    ? 'Insert tab at next Word stop' : 'Insert tab at explicit stop'

  if (!editor) return <Box sx={{ height: 42, borderBottom: 1, borderColor: 'divider', bgcolor: 'background.paper' }} />

  const handleCommit = () => { setVcsPanelOpen(true); setVcsPanelView('commit') }

  // With the agent workspace open the editor panel is narrow: the toolbar
  // stays one row and secondary tools move into the kebab menu; otherwise
  // the row wraps to a second line when the window is very narrow.
  const slim = inspectorOpen
  const [kebabAnchor, setKebabAnchor] = useState<null | HTMLElement>(null)

  return (
    <Box sx={{
      display: 'flex',
      alignItems: 'center',
      flexWrap: 'wrap',
      columnGap: slim ? 0.25 : 0.5,
      rowGap: 0.25,
      minHeight: 42,
      py: 0.25,
      px: 1.5,
      bgcolor: 'background.paper',
      borderBottom: '1px solid',
      borderColor: 'divider',
      flexShrink: 0
    }}>
      {drawingOpen && <NativeAnchoredDrawingDialog editor={editor} onClose={() => setDrawingOpen(false)} />}
      {objectDialogOpen && <NativeWordObjectDialog open onClose={() => setObjectDialogOpen(false)} />}
      {/* File */}
      <TTip title="New Document"><IconButton size="small" onClick={onNew}><NoteAddIcon sx={{ fontSize: 18 }} /></IconButton></TTip>
      <TTip title="Open Document"><IconButton size="small" onClick={onOpen}><FolderOpenIcon sx={{ fontSize: 18 }} /></IconButton></TTip>
      <TTip title="Save (Ctrl+S)"><IconButton size="small" onClick={onSave}><SaveIcon sx={{ fontSize: 18 }} /></IconButton></TTip>
      <TTip title="Floating drawing"><IconButton aria-label="Floating drawing" size="small" onClick={() => setDrawingOpen(true)}><ImageIcon sx={{ fontSize: 18 }} /></IconButton></TTip>
      <TTip title="Captured Word objects"><IconButton aria-label="Captured Word objects" size="small" onClick={() => setObjectDialogOpen(true)}><FunctionsIcon sx={{ fontSize: 18 }} /></IconButton></TTip>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Undo/Redo */}
      <TTip title="Undo"><span><IconButton size="small" onClick={() => editor.chain().focus().undo().run()} disabled={!editor.can().undo()}><UndoIcon sx={{ fontSize: 18 }} /></IconButton></span></TTip>
      <TTip title="Redo"><span><IconButton size="small" onClick={() => editor.chain().focus().redo().run()} disabled={!editor.can().redo()}><RedoIcon sx={{ fontSize: 18 }} /></IconButton></span></TTip>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Font family */}
      <FormControl size="small" sx={{ minWidth: slim ? 64 : 90, display: 'flex', alignItems: 'center' }}>
        <Select
          value={currentFontFamily}
          displayEmpty
          onChange={(e) => { if (e.target.value) editor.chain().focus().setFontFamily(e.target.value).run(); else editor.chain().focus().unsetFontFamily().run() }}
          sx={{ height: 28, fontSize: 11, alignSelf: 'center', '& .MuiSelect-select': { py: 0.5, px: 1, display: 'flex', alignItems: 'center' } }}
        >
          <MenuItem value="" sx={{ fontSize: 11 }}>Font</MenuItem>
          {FONT_FAMILIES.map((f) => <MenuItem key={f} value={f} sx={{ fontSize: 11, fontFamily: f }}>{f}</MenuItem>)}
        </Select>
      </FormControl>

      {/* Font size */}
      <FormControl size="small" sx={{ minWidth: slim ? 52 : 74, ml: 0.25, display: 'flex', alignItems: 'center' }}>
        <Select
          value={currentFontSize}
          displayEmpty
          onChange={(e) => { if (e.target.value) editor.chain().focus().setFontSize(e.target.value).run(); else editor.chain().focus().unsetFontSize().run() }}
          sx={{ height: 28, fontSize: 11, alignSelf: 'center', '& .MuiSelect-select': { py: 0.5, px: 1, display: 'flex', alignItems: 'center' } }}
        >
          <MenuItem value="" sx={{ fontSize: 11 }}>Size</MenuItem>
          {FONT_SIZES.map((s) => <MenuItem key={s} value={`${s}px`} sx={{ fontSize: 11 }}>{s}</MenuItem>)}
        </Select>
      </FormControl>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Text formatting */}
      <ToggleButtonGroup size="small" sx={{ '& .MuiToggleButton-root': { px: slim ? 0.4 : 0.75, py: 0.25, border: 'none', fontSize: 14, '&:hover': { backgroundColor: 'action.hover' }, '&.Mui-selected': { backgroundColor: 'action.selected' } } }}>
        <ToggleButton value="bold" selected={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}><FormatBoldIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="italic" selected={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()}><FormatItalicIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="underline" selected={editor.isActive('underline')} onClick={() => editor.chain().focus().toggleUnderline().run()}><FormatUnderlinedIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="strike" selected={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()}><StrikethroughSIcon sx={{ fontSize: 17 }} /></ToggleButton>
      </ToggleButtonGroup>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Colors */}
      <TTip title="Text Color">
        <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', padding: slim ? '2px 2px' : '4px 6px', borderRadius: 0.75, transition: 'background-color 140ms cubic-bezier(0.2, 0, 0, 1)' }} onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'color-mix(in oklab, var(--ui-text) 8%, transparent)' }} onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent' }}>
          <span style={{ color: currentColor, fontWeight: 700, fontFamily: 'serif', fontSize: 14, margin: '0 2px' }}>A</span>
          <input type="color" value={currentColor} onChange={(e) => editor.chain().focus().setColor(e.target.value).run()} style={{ width: 0, height: 0, opacity: 0, position: 'absolute' }} />
        </label>
      </TTip>
      <TTip title="Highlight Color">
        <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', padding: slim ? '2px 2px' : '4px 6px', borderRadius: 0.75, transition: 'background-color 140ms cubic-bezier(0.2, 0, 0, 1)' }} onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'color-mix(in oklab, var(--ui-text) 8%, transparent)' }} onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent' }}>
          <span style={{ background: currentHighlight, color: '#1e1e2e', fontWeight: 700, fontFamily: 'serif', fontSize: 13, borderRadius: 3, padding: '1px 3px', margin: '0 2px' }}>A</span>
          <input type="color" value={currentHighlight} onChange={(e) => editor.chain().focus().toggleHighlight({ color: e.target.value }).run()} style={{ width: 0, height: 0, opacity: 0, position: 'absolute' }} />
        </label>
      </TTip>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Headings */}
      <ToggleButtonGroup size="small" sx={{ '& .MuiToggleButton-root': { px: slim ? 0.4 : 0.75, py: 0.25, border: 'none', fontSize: 12, fontWeight: 600, '&:hover': { backgroundColor: 'action.hover' }, '&.Mui-selected': { backgroundColor: 'action.selected' } } }}>
        <ToggleButton value="h1" selected={editor.isActive('heading', { level: 1 })} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>H1</ToggleButton>
        <ToggleButton value="h2" selected={editor.isActive('heading', { level: 2 })} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>H2</ToggleButton>
        <ToggleButton value="h3" selected={editor.isActive('heading', { level: 3 })} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>H3</ToggleButton>
      </ToggleButtonGroup>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Lists */}
      <ToggleButtonGroup size="small" sx={{ '& .MuiToggleButton-root': { px: slim ? 0.4 : 0.75, py: 0.25, border: 'none', '&:hover': { backgroundColor: 'action.hover' }, '&.Mui-selected': { backgroundColor: 'action.selected' } } }}>
        <ToggleButton value="bullet" selected={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()}><FormatListBulletedIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="ordered" selected={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()}><FormatListNumberedIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="quote" selected={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()}><FormatQuoteIcon sx={{ fontSize: 17 }} /></ToggleButton>
      </ToggleButtonGroup>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Alignment */}
      <ToggleButtonGroup size="small" sx={{ '& .MuiToggleButton-root': { px: slim ? 0.4 : 0.75, py: 0.25, border: 'none', '&:hover': { backgroundColor: 'action.hover' }, '&.Mui-selected': { backgroundColor: 'action.selected' } } }}>
        <ToggleButton value="left" selected={editor.isActive({ textAlign: 'left' })} onClick={() => editor.chain().focus().setTextAlign('left').run()}><FormatAlignLeftIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="center" selected={editor.isActive({ textAlign: 'center' })} onClick={() => editor.chain().focus().setTextAlign('center').run()}><FormatAlignCenterIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="right" selected={editor.isActive({ textAlign: 'right' })} onClick={() => editor.chain().focus().setTextAlign('right').run()}><FormatAlignRightIcon sx={{ fontSize: 17 }} /></ToggleButton>
        <ToggleButton value="justify" selected={editor.isActive({ textAlign: 'justify' })} onClick={() => editor.chain().focus().setTextAlign('justify').run()}><FormatAlignJustifyIcon sx={{ fontSize: 17 }} /></ToggleButton>
      </ToggleButtonGroup>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* Insert */}
      {!slim && <TTip title="Insert Table"><IconButton size="small" onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}><TableChartIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {editor.isActive('table') && (
        <>
          <TTip title="Add Row"><IconButton size="small" onClick={() => editor.chain().focus().addRowBefore().run()}><AddBoxIcon sx={{ fontSize: 15 }} /></IconButton></TTip>
          <TTip title="Add Column"><IconButton size="small" onClick={() => editor.chain().focus().addColumnAfter().run()}><AddBoxIcon sx={{ fontSize: 15, transform: 'rotate(90deg)' }} /></IconButton></TTip>
          <TTip title="Delete Row"><IconButton size="small" onClick={() => editor.chain().focus().deleteRow().run()}><IndeterminateCheckBoxIcon sx={{ fontSize: 15 }} /></IconButton></TTip>
          <TTip title="Delete Column"><IconButton size="small" onClick={() => editor.chain().focus().deleteColumn().run()}><IndeterminateCheckBoxIcon sx={{ fontSize: 15, transform: 'rotate(90deg)' }} /></IconButton></TTip>
          <TTip title="Delete Table"><IconButton size="small" onClick={() => editor.chain().focus().deleteTable().run()} color="error"><DeleteIcon sx={{ fontSize: 15 }} /></IconButton></TTip>
        </>
      )}
      {!slim && <TTip title="Insert Image from Disk"><IconButton size="small" onClick={async () => { const dataUri = await window.wordapp?.file.openImageDialog(); if (dataUri) editor.chain().focus().setImage({ src: dataUri }).run() }}><ImageIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Insert Link"><IconButton size="small" onClick={() => { const url = window.prompt('Link URL:'); if (url) editor.chain().focus().setLink({ href: url }).run() }}><LinkIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Horizontal Rule"><IconButton size="small" onClick={() => editor.chain().focus().setHorizontalRule().run()}><HorizontalRuleIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />

      {/* VCS */}
      {!slim && <TTip title="Commit"><IconButton size="small" onClick={handleCommit}><CommitIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <Divider orientation="vertical" flexItem sx={{ mx: 0.5, opacity: 0.5, height: 24, alignSelf: 'center' }} />}

      {/* v0.3.3 features */}
      {!slim && <TTip title="Page Break (Ctrl+Enter)"><IconButton size="small" onClick={() => editor?.commands.insertPageBreak()}><PageBreakIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && (
        <TTip title="Page break within paragraph">
          <span>
            <IconButton size="small" aria-label="Insert page break within paragraph"
              disabled={!toolbarState?.canInlinePageBreak}
              onClick={() => {
                if (canAuthorInlinePageBreak(editor.state.selection)) editor.chain().focus().insertInlinePageBreak().run()
              }}>
              <PageBreakIcon sx={{ fontSize: 17 }} />
              <Box component="span" sx={{ fontSize: 9, lineHeight: 1, ml: 0.25 }}>¶</Box>
            </IconButton>
          </span>
        </TTip>
      )}
      {!slim && (
        <TTip title={`${bodyTabLabel} (Tab key unchanged)`}>
          <span>
            <IconButton size="small" aria-label={bodyTabLabel} disabled={!toolbarState?.canBodyTab}
              onClick={() => {
                if (canAuthorNativeBodyTab(editor.state.selection)) editor.chain().focus().insertWordTab().run()
              }}>
              <KeyboardTabIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </span>
        </TTip>
      )}
      {!slim && <TTip title="Track Changes"><IconButton size="small" color={useAppStore.getState().trackChangesOn ? 'success' : 'default'} onClick={() => useAppStore.getState().setTrackChangesOn(!useAppStore.getState().trackChangesOn)}><TrackChangesIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Comment (Ctrl+Shift+M)"><IconButton size="small" onClick={() => {
        const sel = window.getSelection()?.toString() || ''
        if (sel && editor) {
          const { from, to } = editor.state.selection
          useAppStore.getState().setCommentSelection(from, to, sel)
          useAppStore.getState().setCommentInputOpen(true)
          useAppStore.getState().setCommentPanelOpen(true)
        } else {
          useAppStore.getState().setCommentPanelOpen(!useAppStore.getState().commentPanelOpen)
        }
      }}><CommentIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Inline Diff"><IconButton size="small" onClick={async () => {
        const state = useAppStore.getState()
        const log = await window.wordapp?.vcs.log()
        if (log && log.length >= 2) {
          state.setInlineDiffFromCommitId(log[1].id)
          state.setInlineDiffOpen(true)
        } else {
          state.addToast('info', 'Need at least 2 commits to show diff')
        }
      }}><DifferenceIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Table of Contents"><IconButton size="small" onClick={() => useAppStore.getState().setTocOpen(!useAppStore.getState().tocOpen)}><TocIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      <TTip title="Print Preview"><IconButton size="small" onClick={() => useAppStore.getState().setPrintPreviewOpen(true)}><PrintIcon sx={{ fontSize: 17 }} /></IconButton></TTip>

      {/* Slim (agent-workspace-open) mode keeps the tail adjacent to the
      tools instead of pushing it to the pane's far edge, avoiding a large
      dead gap in a narrowed editor pane. */}
      <Box sx={slim ? { width: 12 } : { flex: 1 }} />

      {/* Find */}
      <TTip title="Find & Replace (Ctrl+F)"><IconButton size="small" color={findBarOpen ? 'primary' : 'default'} onClick={() => setFindBarOpen(!findBarOpen)}><SearchIcon sx={{ fontSize: 17 }} /></IconButton></TTip>

      {pendingCount > 0 && <Chip label={`${pendingCount} pending`} size="small" color="primary" variant="outlined" sx={{ fontSize: 10, height: 20 }} />}

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5 }} />

      {!slim && <TTip title="Outline"><IconButton size="small" onClick={() => useAppStore.getState().setOutlineOpen(!useAppStore.getState().outlineOpen)}><ViewListIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Statistics"><IconButton size="small" onClick={() => useAppStore.getState().setDocStatsPanelOpen(!useAppStore.getState().docStatsPanelOpen)}><BarChartIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Footnote (Ctrl+Shift+F)"><IconButton size="small" onClick={() => editor?.commands.insertFootnote()}><SuperscriptIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="Collaboration"><IconButton size="small" onClick={() => {
        if (!useAppStore.getState().collabMcpPort) {
          useAppStore.getState().addToast('info', 'Please configure collab server endpoint first (Settings → Collab)')
          return
        }
        useAppStore.getState().setCollabPanelOpen(!useAppStore.getState().collabPanelOpen)
      }}><GroupIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      {!slim && <TTip title="AI Writing Assistant (Ctrl+K)"><IconButton size="small" onClick={() => useAppStore.getState().setAIAssistantOpen(!useAppStore.getState().aiAssistantOpen)}><AutoAwesomeIcon sx={{ fontSize: 17 }} /></IconButton></TTip>}
      <TTip title="Toggle Chat"><IconButton size="small" onClick={toggleChatSidebar}><ChatIcon sx={{ fontSize: 17 }} /></IconButton></TTip>

      {slim && (
        <TTip title="More tools">
          <IconButton
            size="small"
            aria-label="More toolbar tools"
            onClick={(event) => setKebabAnchor(event.currentTarget)}
          ><MoreVertIcon sx={{ fontSize: 18 }} /></IconButton>
        </TTip>
      )}

      <Menu
        anchorEl={kebabAnchor}
        open={Boolean(kebabAnchor)}
        onClose={() => setKebabAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        {[
          { key: 'table', icon: <TableChartIcon sx={{ fontSize: 16 }} />, label: 'Insert table (3×3)', run: () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
          { key: 'image', icon: <ImageIcon sx={{ fontSize: 16 }} />, label: 'Insert image from disk…', run: async () => { const dataUri = await window.wordapp?.file.openImageDialog(); if (dataUri) editor.chain().focus().setImage({ src: dataUri }).run() } },
          { key: 'pagebreak', icon: <PageBreakIcon sx={{ fontSize: 16 }} />, label: 'Page break (Ctrl+Enter)', run: () => editor?.commands.insertPageBreak() },
          { key: 'track', icon: <TrackChangesIcon sx={{ fontSize: 16 }} />, label: 'Track changes', run: () => useAppStore.getState().setTrackChangesOn(!useAppStore.getState().trackChangesOn) },
          { key: 'commit', icon: <CommitIcon sx={{ fontSize: 16 }} />, label: 'Commit…', run: handleCommit },
          { key: 'link', icon: <LinkIcon sx={{ fontSize: 16 }} />, label: 'Insert link…', run: () => { const url = window.prompt('Link URL:'); if (url) editor.chain().focus().setLink({ href: url }).run() } },
          { key: 'rule', icon: <HorizontalRuleIcon sx={{ fontSize: 16 }} />, label: 'Insert horizontal rule', run: () => editor.chain().focus().setHorizontalRule().run() },
          { key: 'inline-break', icon: <PageBreakIcon sx={{ fontSize: 16 }} />, label: 'Page break within paragraph (Ctrl+Enter + ¶)', run: () => { if (canAuthorInlinePageBreak(editor.state.selection)) editor.chain().focus().insertInlinePageBreak().run() } },
          { key: 'word-tab', icon: <KeyboardTabIcon sx={{ fontSize: 16 }} />, label: `${bodyTabLabel} (Tab key unchanged)`, run: () => { if (canAuthorNativeBodyTab(editor.state.selection)) editor.chain().focus().insertWordTab().run() } },
          { key: 'comment', icon: <CommentIcon sx={{ fontSize: 16 }} />, label: 'Comment (Ctrl+Shift+M)', run: () => {
            const sel = window.getSelection()?.toString() || ''
            if (sel && editor) {
              const { from, to } = editor.state.selection
              useAppStore.getState().setCommentSelection(from, to, sel)
              useAppStore.getState().setCommentInputOpen(true)
              useAppStore.getState().setCommentPanelOpen(true)
            } else {
              useAppStore.getState().setCommentPanelOpen(!useAppStore.getState().commentPanelOpen)
            }
          } },
          { key: 'diff', icon: <DifferenceIcon sx={{ fontSize: 16 }} />, label: 'Inline diff', run: async () => {
            const state = useAppStore.getState()
            const log = await window.wordapp?.vcs.log()
            if (log && log.length >= 2) {
              state.setInlineDiffFromCommitId(log[1].id)
              state.setInlineDiffOpen(true)
            } else {
              state.addToast('info', 'Need at least 2 commits to show diff')
            }
          } },
          { key: 'toc', icon: <TocIcon sx={{ fontSize: 16 }} />, label: 'Table of contents', run: () => useAppStore.getState().setTocOpen(!useAppStore.getState().tocOpen) },
          { key: 'outline', icon: <ViewListIcon sx={{ fontSize: 16 }} />, label: 'Outline', run: () => useAppStore.getState().setOutlineOpen(!useAppStore.getState().outlineOpen) },
          { key: 'stats', icon: <BarChartIcon sx={{ fontSize: 16 }} />, label: 'Statistics', run: () => useAppStore.getState().setDocStatsPanelOpen(!useAppStore.getState().docStatsPanelOpen) },
          { key: 'footnote', icon: <SuperscriptIcon sx={{ fontSize: 16 }} />, label: 'Footnote (Ctrl+Shift+F)', run: () => editor?.commands.insertFootnote() },
          { key: 'collab', icon: <GroupIcon sx={{ fontSize: 16 }} />, label: 'Collaboration', run: () => {
            if (!useAppStore.getState().collabMcpPort) {
              useAppStore.getState().addToast('info', 'Please configure collab server endpoint first (Settings → Collab)')
              return
            }
            useAppStore.getState().setCollabPanelOpen(!useAppStore.getState().collabPanelOpen)
          } },
          { key: 'assistant', icon: <AutoAwesomeIcon sx={{ fontSize: 16 }} />, label: 'AI Writing Assistant (Ctrl+K)', run: () => useAppStore.getState().setAIAssistantOpen(!useAppStore.getState().aiAssistantOpen) }
        ].map(item => (
          <MenuItem
            key={item.key}
            onClick={() => { setKebabAnchor(null); void item.run() }}
          >
            <ListItemIcon>{item.icon}</ListItemIcon>
            <ListItemText primary={item.label} slotProps={{ primary: { sx: { fontSize: 13 } } }} />
          </MenuItem>
        ))}
      </Menu>
    </Box>
  )
}

export const Toolbar = React.memo(ToolbarImpl)
Toolbar.displayName = 'Toolbar'
