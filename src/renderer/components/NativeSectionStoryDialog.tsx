import { useState } from 'react'
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField, Typography } from '@mui/material'
import { effectiveStorySlots, type WordSections } from '../../shared/ooxml-sections'
import { isWordStoryRichModel } from '../../shared/word-story-rich'
import { isBlankWordStoryModel, type WordStories } from '../../shared/word-stories'
import { buildWordRichStoryRequest, type WordRichStoryOperation, type WordRichStoryRequest } from '../../shared/word-story-rich-request'

export interface SectionStorySelection {
  section: number
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
}

export function NativeSectionStoryDialog({ sections, stories, initialSection, onClose, onSubmit, onEdit, onCreate }: {
  sections: WordSections
  stories: WordStories | null
  initialSection: number
  onClose: () => void
  onSubmit: (request: WordRichStoryRequest) => void
  onEdit: (selection: SectionStorySelection) => void
  /** Launch the rich authoring dialog in SECTION-CREATE mode for this fixed slot. */
  onCreate: (selection: SectionStorySelection) => void
}) {
  const [section, setSection] = useState(Math.max(0, Math.min(initialSection, sections.sections.length - 1)))
  const [kind, setKind] = useState<SectionStorySelection['kind']>('header')
  const [variant, setVariant] = useState<SectionStorySelection['variant']>('default')
  const matches = (slot: { kind: string; variant: string }) => slot.kind === kind && slot.variant === variant
  const effective = effectiveStorySlots(sections, section).find(matches)
  const previous = section > 0 ? effectiveStorySlots(sections, section - 1).find(matches) : undefined
  const explicit = sections.sections[section].stories?.some(matches)
  const linked = section > 0 && (!effective || effective.target === previous?.target)
  // Resolve the captured slot by target and kind, never by the catalog entry's
  // variant: one source part may be referenced under a different variant than
  // the catalog recorded for it.
  const captured = stories?.stories.find(story => story.partName === effective?.target && story.kind === kind)
  const supported = !!captured && isWordStoryRichModel(captured.model)
  const blank = !!captured && isBlankWordStoryModel(captured.model)
  // Sharing is a property of the source part, not of the selected variant:
  // count every explicit reference to the effective target across all
  // kinds and variants (including the first section and nonadjacent owners).
  const owners = effective ? sections.sections.reduce((count, entry) =>
    count + (entry.stories || []).filter(slot => slot.target === effective.target).length, 0) : 0
  const shared = owners > 1
  // Suppression replaces a nonblank inherited story with an explicit blank
  // boundary (section > 0, resolves to the previous section's target, supported).
  const suppressible = section > 0 && !!effective && effective.target === previous?.target && supported && !blank
  // Isolation copies a supported source part reused by several explicit owners
  // so this section (and its inherited downstream) becomes independent.
  const isolatable = !!effective && supported && shared
  const submit = (op: 'link' | 'unlink' | 'suppress' | 'isolate') =>
    onSubmit(buildWordRichStoryRequest({ op, section, kind, variant } as WordRichStoryOperation))
  return <Dialog open onClose={onClose} fullWidth maxWidth="sm">
    <DialogTitle>Section headers and footers</DialogTitle>
    <DialogContent>
      <Stack spacing={2} sx={{ mt: 1 }}>
        <TextField select label="Section" value={section} onChange={event => setSection(Number(event.target.value))}>
          {sections.sections.map((_, index) => <MenuItem key={index} value={index}>Section {index + 1}</MenuItem>)}
        </TextField>
        <TextField select label="Story" value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
          <MenuItem value="header">Header</MenuItem><MenuItem value="footer">Footer</MenuItem>
        </TextField>
        <TextField select label="Variant" value={variant} onChange={event => setVariant(event.target.value as typeof variant)}>
          <MenuItem value="default">Default</MenuItem><MenuItem value="first">First page</MenuItem><MenuItem value="even">Even pages</MenuItem>
        </TextField>
        <Typography role="status">{!effective ? 'Blank (no effective story).' : linked ?
          'Linked to previous section.' : `Own story, declared in section ${effective.declaredBy + 1}.`}</Typography>
        <Typography variant="body2">
          Changes also affect later sections that inherit this variant, up to the next explicit reference.
          Creating a new story only writes the selected section; later sections keep inheriting it up to the next explicit reference.
          Suppressing an inherited story writes an explicit blank boundary without touching the shared source part.
          Unlinking or making an independent copy clones supported content so the selected owner becomes editable on its own.
          A source part reused by another explicit section cannot be edited section-specifically until it is made independent.
          Unsupported source objects stay read-only. First-page and even-page activation stays unchanged.
        </Typography>
      </Stack>
    </DialogContent>
    <DialogActions>
      <Button onClick={onClose}>Cancel</Button>
      <Button disabled={!!explicit} onClick={() => onCreate({ section, kind, variant })}>New story</Button>
      <Button disabled={section === 0 || !explicit} onClick={() => submit('link')}>Link to previous</Button>
      <Button disabled={!linked || (!!effective && !captured?.model)} onClick={() => submit('unlink')}>Unlink from previous</Button>
      <Button disabled={!suppressible} onClick={() => submit('suppress')}>Suppress inherited story</Button>
      <Button disabled={!isolatable} onClick={() => submit('isolate')}>Make independent copy</Button>
      <Button disabled={!captured || !isWordStoryRichModel(captured.model) || linked || shared || effective?.declaredBy !== section}
        onClick={() => onEdit({ section, kind, variant })}>Edit selected story</Button>
    </DialogActions>
  </Dialog>
}
