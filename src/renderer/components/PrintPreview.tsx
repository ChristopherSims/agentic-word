import React, { useEffect, useMemo, useRef, useState, type FC } from 'react'
import { Box, Paper, Typography, IconButton, Button, Dialog, DialogContent, DialogTitle, DialogActions, TextField, Select, MenuItem, FormControl, InputLabel, Tooltip, Chip } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import PrintIcon from '@mui/icons-material/Print'
import SettingsIcon from '@mui/icons-material/Settings'
import NavigateBeforeIcon from '@mui/icons-material/NavigateBefore'
import NavigateNextIcon from '@mui/icons-material/NavigateNext'
import { useAppStore } from '../store/app-store'
import DOMPurify from 'dompurify'
import { projectStoryPageFields } from '../utils/word-story-page-fields'
import { DEFAULT_WORD_PAGE_LAYOUT, isWordPageLayout } from '../../shared/word-formatting'
import { DOCUMENT_PRINT_CSS, DOCUMENT_PREVIEW_CSS } from '../utils/document-pagination'
import { paginateOoxmlSections, buildOoxmlPrintDocument, presentOoxmlPage, type OoxmlPaginationResult } from '../utils/ooxml-print'
import { layoutWarningsBlockPrint } from '../utils/ooxml-print-validation'
import { canonicalLayoutSections } from '../utils/ooxml-layout-canonical'
import { wordStylesChecksum } from '../utils/word-body-tab-layout'
import { isWordBodyTabDefaults } from '../../shared/word-body-tab-defaults'
import { isWordBodyTabDecimalProfile } from '../../shared/word-body-tab-decimal'
import { selectStoryVariant, type OoxmlLayoutWarning } from '../utils/ooxml-layout'
import { isWordSections, effectiveStorySlots, type WordColumns, type WordSectionBreakType, type WordSectionPageNumbering } from '../../shared/ooxml-sections'
import { isWordStories, type WordStories } from '../../shared/word-stories'
import { editStoryParagraph } from '../utils/word-story-edit'
import { editSectionGeometry } from '../utils/word-section-edit'
import { NativeWordCatalogDialog } from './NativeWordCatalogDialog'
import { NativeWordStyleDialog } from './NativeWordStyleDialog'
import { NativeWordStoryFieldDialog } from './NativeWordStoryFieldDialog'
import { NativeRichWordStoryDialog } from './NativeRichWordStoryDialog'
import { NativeSectionStoryDialog, type SectionStorySelection } from './NativeSectionStoryDialog'
import { isWordRichStories, isWordStoryRichModel } from '../../shared/word-story-rich'
import type { WordRichStoryCatalogs, WordRichStoryRequest } from '../../shared/word-story-rich-request'
import { nativeMutationToast, submitNativeMutation } from '../utils/native-word-mutation'
import { projectNativeEndnotes, projectNativeNoteNumbers } from '../utils/native-note-projection'
import type { WordStoryPreviewResult } from '../../shared/word-story-rich-preview'
import { verifyWordStoryPreviewFit } from '../utils/word-story-preview-fit'
import type { WordNumberingLayoutProjection } from '../../shared/word-numbering-layout'
import { applyMeasuredChapterLabels, measureNumberingPositions } from '../utils/measured-numbering-layout'

/**
 * Closed-gate wrapper: the preview overlay used to stay mounted app-wide with
 * a whole-store subscription, so every keystroke re-ran DOMPurify, a full
 * DOMParser pass and a JSON.stringify of the section/story catalogs before
 * hitting `return null`. Now the body only mounts while the preview is open;
 * when closed the cost is a single boolean selector.
 */
export const PrintPreview: FC = () => {
  const printPreviewOpen = useAppStore(state => state.printPreviewOpen)
  if (!printPreviewOpen) return null
  return <PrintPreviewBody />
}

const PrintPreviewBody: FC = () => {
  // Selective subscriptions — a whole-store subscription re-rendered (and
  // re-ran the heavy serialization below) on every keystroke and cursor move.
  const documentContent = useAppStore(state => state.documentContent)
  const documentTitle = useAppStore(state => state.documentTitle)
  const pageHeaderFooter = useAppStore(state => state.pageHeaderFooter)
  const docTabs = useAppStore(state => state.docTabs)
  const activeTabId = useAppStore(state => state.activeTabId)
  const documentId = useAppStore(state => state.getActiveDocumentId())
  const [currentPage, setCurrentPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [hfDialogOpen, setHfDialogOpen] = useState(false)
  const [sectionDialogOpen, setSectionDialogOpen] = useState(false)
  const [catalogDialogOpen, setCatalogDialogOpen] = useState(false)
  const [styleDialogOpen, setStyleDialogOpen] = useState(false)
  const [storyFieldDialogOpen, setStoryFieldDialogOpen] = useState(false)
  const [richCatalogs, setRichCatalogs] = useState<WordRichStoryCatalogs | null>(null)
  const [sectionStoriesOpen, setSectionStoriesOpen] = useState(false)
  const [richSelection, setRichSelection] = useState<SectionStorySelection | null>(null)
  const [richCreate, setRichCreate] = useState(false)
  const richBase = useRef<{ documentId: string; json: string } | null>(null)
  const [sectionDraft, setSectionDraft] = useState<{ index: number; layout: typeof DEFAULT_WORD_PAGE_LAYOUT; titlePage: boolean;
    breakType: WordSectionBreakType; columns: WordColumns; pageNumbering?: WordSectionPageNumbering } | null>(null)
  const sectionBase = useRef<{ documentId: string; json: string } | null>(null)
  const [localHF, setLocalHF] = useState(pageHeaderFooter)
  const previewRef = useRef<HTMLDivElement>(null)
  const [paginationResult, setPagination] = useState<OoxmlPaginationResult | null>(null)
  const [paginationIdentity, setPaginationIdentity] = useState<string | null>(null)
  const [layoutWarnings, setLayoutWarnings] = useState<OoxmlLayoutWarning[]>([])
  const [layoutError, setLayoutError] = useState('')
  const [printing, setPrinting] = useState(false)
  const [storyDraft, setStoryDraft] = useState<WordStories | null>(null)
  const storyBase = useRef<{ documentId: string; json: string } | null>(null)
  useEffect(() => {
    setHfDialogOpen(false); setSectionDialogOpen(false); setCatalogDialogOpen(false); setStyleDialogOpen(false); setStoryFieldDialogOpen(false)
    setStoryDraft(null); setSectionDraft(null)
    storyBase.current = null; sectionBase.current = null
    richBase.current = null; setRichCatalogs(null)
    setSectionStoriesOpen(false); setRichSelection(null); setRichCreate(false)
  }, [documentId])
  const model = docTabs.find(tab => tab.id === activeTabId)?.model
  const activeAttrs = useAppStore.getState().editor?.state.doc.attrs || model?.attrs as Record<string, unknown> | undefined
  const storyCandidate = activeAttrs?.wordStories
  const stories = isWordRichStories(storyCandidate) ? storyCandidate : null
  const storiesIdentity = JSON.stringify(stories)
  const sourceModelIdentity = JSON.stringify(model)
  const nativeNumberingRequired = /\.docx$/i.test(docTabs.find(tab => tab.id === activeTabId)?.filePath ?? '')
  const [numberingProjection, setNumberingProjection] = useState<{ documentId: string; value: WordNumberingLayoutProjection } | null>(null)
  const [numberingError, setNumberingError] = useState('')
  const numbering = numberingProjection?.documentId === documentId &&
    numberingProjection.value.modelIdentity === sourceModelIdentity ? numberingProjection.value : undefined
  useEffect(() => {
    let cancelled = false
    setNumberingProjection(null); setNumberingError('')
    if (!nativeNumberingRequired || !sourceModelIdentity) return
    void window.wordapp.ooxmlMutation.numberingLayout(sourceModelIdentity).then(value => {
      if ('error' in value) throw new Error(String(value.error))
      if (!cancelled && value.version === 1 && value.modelIdentity === sourceModelIdentity) setNumberingProjection({ documentId, value })
      else if (!cancelled) setNumberingError('Source numbering identity changed')
    }).catch(error => {
      if (!cancelled) setNumberingError(error instanceof Error ? error.message : 'Source numbering resolution failed')
    })
    return () => { cancelled = true }
  }, [documentId, nativeNumberingRequired, sourceModelIdentity])
  const [storyPreview, setStoryPreview] = useState<{ documentId: string; sourceModelIdentity: string; result: WordStoryPreviewResult } | null>(null)
  const [storyPreviewError, setStoryPreviewError] = useState('')
  const resolvedStories = storyPreview?.documentId === documentId && storyPreview.sourceModelIdentity === sourceModelIdentity &&
    storyPreview.result.storiesIdentity === storiesIdentity ? storyPreview.result : null
  const richStoryPreviewBlocked = !!stories?.stories.length && !resolvedStories
  useEffect(() => {
    let cancelled = false
    setStoryPreview(null); setStoryPreviewError('')
    if (!stories?.stories.length) return
    void window.wordapp.ooxmlMutation.storyPreview(storiesIdentity).then(result => {
      if ('error' in result) throw new Error(String(result.error))
      if (!cancelled && result.version === 1 && result.storiesIdentity === storiesIdentity &&
        result.html.length === stories.stories.length) setStoryPreview({ documentId, sourceModelIdentity, result })
      else if (!cancelled) setStoryPreviewError('Source story preview identity changed')
    }).catch(error => {
      if (!cancelled) setStoryPreviewError(error instanceof Error ? error.message : 'Source story preview failed')
    })
    return () => { cancelled = true }
  }, [documentId, storiesIdentity, sourceModelIdentity])
  const [storyFitIdentity, setStoryFitIdentity] = useState<string | null>(null)
  const [storyFitError, setStoryFitError] = useState('')
  const warningsBlockPrint = layoutWarningsBlockPrint(layoutWarnings) || richStoryPreviewBlocked || (nativeNumberingRequired && !numbering) ||
    (!!stories?.stories.length && storyFitIdentity !== JSON.stringify([sourceModelIdentity, paginationIdentity, resolvedStories?.packageHash]))
  const openRichStories = async (selection: SectionStorySelection | null = null, create = false) => {
    const state = useAppStore.getState()
    if (!state.editor) return
    const capture = { documentId: state.getActiveDocumentId(), json: JSON.stringify(state.editor.getJSON()) }
    try {
      const catalogs = await window.wordapp.ooxmlMutation.storyCatalogs()
      const current = useAppStore.getState()
      if (current.getActiveDocumentId() !== capture.documentId || JSON.stringify(current.editor?.getJSON()) !== capture.json) {
        throw new Error('Document changed while reading the story catalogs')
      }
      richBase.current = capture; setRichSelection(selection); setRichCreate(create); setRichCatalogs(catalogs)
    } catch (error) {
      useAppStore.getState().addToast('error', `Rich story catalogs unavailable: ${(error as Error).message}`)
    }
  }
  const submitRichStory = async (request: WordRichStoryRequest) => {
    const capture = richBase.current, state = useAppStore.getState()
    if (!capture || capture.documentId !== state.getActiveDocumentId() ||
      JSON.stringify(state.editor?.getJSON()) !== capture.json) {
      state.addToast('warning', 'Document changed. Reopen the rich story dialog.'); return
    }
    setRichCatalogs(null); setRichCreate(false); setSectionStoriesOpen(false)
    state.setPrintPreviewOpen(false); state.setChatSidebarOpen(true)
    try {
      const result = await submitNativeMutation({ version: 1, domain: 'storyRich', operation: request.operation },
        { documentId: capture.documentId }, { activeDocumentId: () => useAppStore.getState().getActiveDocumentId() })
      const toast = nativeMutationToast(result)
      if (toast) useAppStore.getState().addToast(toast.type, toast.message)
    } catch (error) {
      useAppStore.getState().addToast('error', `Rich story change failed: ${(error as Error).message}`)
    }
  }
  const sectionCatalog = isWordSections(activeAttrs?.wordSections) ? activeAttrs.wordSections : null
  const richTarget = sectionCatalog && richSelection ?
    effectiveStorySlots(sectionCatalog, richSelection.section).find(slot =>
      slot.kind === richSelection.kind && slot.variant === richSelection.variant)?.target : undefined
  // Unbound additions explicitly request the flags the native publisher enables.
  // Existing captured variants alone never imply settings activation.
  const authoredEven = !!stories?.stories.some(story => !story.partName && story.variant === 'even')
  const authoredFirst = !!stories?.stories.some(story => !story.partName && story.variant === 'first')
  const capturedSingleSectionAddition = sectionCatalog?.sections.length === 1 && !!stories?.stories.some(story => story.partName)
  const evenAndOddHeaders = authoredEven || (stories?.evenAndOddHeaders ?? false)
  const unknownEvenActivation = !!stories?.stories.some(story => story.partName && story.variant === 'even') && stories.evenAndOddHeaders === undefined
  const storyHtml = (kind: 'header' | 'footer', page = pagination?.pages[currentPage - 1]) => {
    const slots = sectionCatalog && page ? effectiveStorySlots(sectionCatalog, page.sectionIndex) : null
    const available: Partial<Record<'default' | 'first' | 'even', string>> = {}
    if (slots) slots.filter(slot => slot.kind === kind).forEach(slot => { available[slot.variant] = slot.target })
    else stories?.stories.filter(story => story.kind === kind).forEach(story => { available[story.variant] = story.partName || `model:${kind}:${story.variant}` })
    if (capturedSingleSectionAddition) stories?.stories.filter(story => story.kind === kind && !story.partName)
      .forEach(story => { available[story.variant] = `model:${kind}:${story.variant}` })
    const variant = page ? selectStoryVariant({ kind, available, isFirstOfSection: page.isFirstOfSection,
      titlePage: capturedSingleSectionAddition && authoredFirst ? true : sectionCatalog?.sections[page.sectionIndex]?.titlePage ?? authoredFirst,
      pageNumber: page.pageNumber, evenAndOddHeaders: evenAndOddHeaders === true }).variant : 'default'
    const target = variant && available[variant]
    const story = stories?.stories.find(story => story.kind === kind && (target?.startsWith('model:')
      ? target === `model:${kind}:${story.variant}` : story.partName === target))
    if (!story?.model) return ''
    if (richStoryPreviewBlocked) return `<p>${DOMPurify.sanitize(storyPreviewError || 'Resolving source-owned rich stories…')}</p>`
    const html = DOMPurify.sanitize(resolvedStories?.html[stories!.stories.indexOf(story)] ?? '')
    if (!page || !pagination) return html
    return projectStoryPageFields(html, { pageNumber: page.pageNumber, displayNumber: page.displayNumber,
      chapterComposite: !!sectionCatalog?.sections[page.sectionIndex]?.pageNumberingChapter }, pagination.pages.length)
  }
  const candidate = activeAttrs?.wordPageLayout
  const geometry = isWordPageLayout(candidate) ? candidate : DEFAULT_WORD_PAGE_LAYOUT
  const openSectionSettings = () => {
    const editor = useAppStore.getState().editor
    const catalog = editor?.state.doc.attrs.wordSections
    const index = pagination?.pages[currentPage - 1]?.sectionIndex ?? 0
    if (!isWordSections(catalog) || !catalog.sections[index]?.layout) return
    sectionBase.current = { documentId: useAppStore.getState().getActiveDocumentId(), json: JSON.stringify(catalog) }
    setSectionDraft({ index, layout: structuredClone(catalog.sections[index].layout!), titlePage: catalog.sections[index].titlePage === true,
      breakType: catalog.sections[index].breakType ?? 'nextPage',
      columns: structuredClone(catalog.sections[index].columns ?? { count: 1 }),
      pageNumbering: catalog.sections[index].pageNumbering ? structuredClone(catalog.sections[index].pageNumbering) : undefined })
    setSectionDialogOpen(true)
  }
  const applySectionSettings = () => {
    const state = useAppStore.getState(), editor = state.editor, base = sectionBase.current
    if (!editor || !base || !sectionDraft) return
    try {
      if (base.documentId !== state.getActiveDocumentId() || base.json !== JSON.stringify(editor.state.doc.attrs.wordSections)) {
        throw new Error('Section settings changed or another document is active. Reopen section settings.')
      }
      const next = editSectionGeometry(editor.state.doc.attrs.wordSections, sectionDraft.index, sectionDraft.layout, sectionDraft.titlePage)
      next.sections[sectionDraft.index].breakType = sectionDraft.breakType
      next.sections[sectionDraft.index].columns = sectionDraft.columns
      if (sectionDraft.pageNumbering !== undefined) next.sections[sectionDraft.index].pageNumbering = sectionDraft.pageNumbering
      if (!isWordSections(next)) throw new Error('Invalid section break or column geometry')
      editor.commands.command(({ tr }) => { tr.setDocAttribute('wordSections', next); return true })
      setSectionDialogOpen(false)
    } catch (error) { state.addToast('error', error instanceof Error ? error.message : 'Section edit failed') }
  }
  // Sanitize/parse the document once per content change. Page navigation and
  // dialog state changes re-render the overlay but must not re-run this.
  const prepared = useMemo(() => {
    const sanitized = DOMPurify.sanitize(numbering?.html ?? documentContent, { FORBID_TAGS: ['iframe', 'object', 'embed', 'form'],
      ADD_TAGS: ['footnote-reference', 'endnote-reference'],
      FORBID_ATTR: ['srcset', 'href'], ALLOWED_URI_REGEXP: /^data:image\/(?:png|jpeg|gif|webp);base64,/i })
    const parsed = new DOMParser().parseFromString(sanitized, 'text/html')
    parsed.querySelectorAll('img').forEach(image => {
      if (!/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(image.getAttribute('src') || '')) image.removeAttribute('src')
    })
    parsed.querySelectorAll('[style]').forEach(element => {
      if (/url\s*\(|@import|expression\s*\(/i.test(element.getAttribute('style') || '')) element.removeAttribute('style')
    })
    projectNativeEndnotes(parsed.body, activeAttrs?.wordNotes)
    let projectionError = ''
    try { projectNativeNoteNumbers(parsed.body, activeAttrs?.wordNotes, !!numbering) }
    catch (error) { projectionError = (error as Error).message }
    return {
      safeContent: parsed.body.innerHTML,
      projectionError,
      hasPreservedObjects: !!parsed.querySelector('[data-word-preserved]'),
      hasUnmeasuredBlocks: !!parsed.querySelector('[data-word-block]')
    }
  }, [documentContent, activeAttrs?.wordNotes, numbering])
  const { safeContent } = prepared
  // Trustworthy root style checksum: inherited body-tab contexts bind to it.
  const rootStylesChecksum = wordStylesChecksum(activeAttrs?.wordStyles)
  // Trustworthy root default tab interval: derived default-tab contexts bind to it.
  const rootTabDefaults = isWordBodyTabDefaults(activeAttrs?.wordBodyTabDefaults) ? activeAttrs.wordBodyTabDefaults : null
  // Trustworthy root decimal profile: derived decimal-alignment contexts bind to it.
  const rootDecimalProfile = isWordBodyTabDecimalProfile(activeAttrs?.wordBodyTabDecimalProfile)
    ? activeAttrs.wordBodyTabDecimalProfile : null
  const layoutIdentity = useMemo(
    () => JSON.stringify([documentId, safeContent, geometry, activeAttrs?.wordSections, stories, numbering, rootStylesChecksum, rootTabDefaults, rootDecimalProfile]),
    [documentId, safeContent, geometry, activeAttrs, stories, numbering, rootStylesChecksum, rootTabDefaults, rootDecimalProfile])
  const pagination = paginationIdentity === layoutIdentity ? paginationResult : null
  const hasUnrenderedObjects = prepared.hasPreservedObjects ||
    !!stories?.stories.some(story => !story.model) || unknownEvenActivation

  useEffect(() => {
    const controller = new AbortController()
    setPagination(null); setPaginationIdentity(null); setLayoutError(''); setLayoutWarnings([])
    const layout = async () => {
      if (nativeNumberingRequired && !numbering) throw new Error(numberingError || 'Resolving source-owned numbering…')
      if (prepared.projectionError) throw new Error(prepared.projectionError)
      if (!sectionCatalog && !isWordPageLayout(candidate) && prepared.hasUnmeasuredBlocks) {
        throw new Error('Captured Word page geometry is unknown. Preview will not guess an authored page size.')
      }
      const adapted = canonicalLayoutSections(safeContent, geometry, activeAttrs?.wordSections, numbering,
        { rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      const result = await paginateOoxmlSections({ sections: adapted.sections, css: DOCUMENT_PRINT_CSS, signal: controller.signal,
        noteNumbering: numbering?.notePolicies,
        evenAndOddHeaders: evenAndOddHeaders === true })
      if (numbering?.chapterSections.length) applyMeasuredChapterLabels(result, numbering, await measureNumberingPositions(result, controller.signal))
      return { ...result, warnings: [...adapted.warnings, ...result.warnings] }
    }
    void layout()
      .then(result => {
        if (controller.signal.aborted) return
        setPagination(result); setPaginationIdentity(layoutIdentity); setTotalPages(result.pages.length)
        setLayoutWarnings(result.warnings)
        setCurrentPage(page => Math.min(page, result.pages.length))
      }).catch(error => {
        if (!controller.signal.aborted) setLayoutError(error instanceof Error ? error.message : 'Page layout failed')
      })
    return () => controller.abort()
  }, [layoutIdentity, evenAndOddHeaders, numberingError])

  useEffect(() => {
    setLocalHF(pageHeaderFooter)
  }, [pageHeaderFooter])

  const formatPageNum = (page: number) => {
    return pageHeaderFooter.footerCenter
      .replace('{n}', pagination?.pages[page - 1]?.displayNumber ?? String(pagination?.pages[page - 1]?.pageNumber ?? page))
      .replace('{N}', String(totalPages))
  }

  const formatDate = () => new Date().toLocaleDateString()

  const renderHeader = () => {
    if (stories) return <div style={{ font: '9px Georgia,serif', color: '#666' }} dangerouslySetInnerHTML={{ __html: storyHtml('header') }} />
    const { headerLeft, headerCenter, headerRight, showTitle, showDate } = pageHeaderFooter
    const left = headerLeft || (showTitle ? documentTitle : '')
    const center = headerCenter || (showDate ? formatDate() : '')
    const right = headerRight
    if (!left && !center && !right) return null
    return (
      <Box sx={{ display: 'flex', justifyContent: 'space-between', px: 1, fontSize: 9, color: '#666', borderBottom: '1px solid #ddd', pb: 0.25, mb: 0.5 }}>
        <span>{left}</span>
        <span>{center}</span>
        <span>{right}</span>
      </Box>
    )
  }

  const renderFooter = (page: number) => {
    if (stories) return <div style={{ font: '9px Georgia,serif', color: '#666' }} dangerouslySetInnerHTML={{ __html: storyHtml('footer') }} />
    const { footerLeft, footerCenter, footerRight, showPageNumbers } = pageHeaderFooter
    const center = showPageNumbers ? formatPageNum(page) : footerCenter
    if (!footerLeft && !center && !footerRight) return null
    return (
      <Box sx={{ display: 'flex', justifyContent: 'space-between', px: 1, fontSize: 9, color: '#666', borderTop: '1px solid #ddd', pt: 0.25, mt: 'auto' }}>
        <span>{footerLeft}</span>
        <span>{center}</span>
        <span>{footerRight}</span>
      </Box>
    )
  }

  const assemblePrintHtml = () => {
    if (!pagination || hasUnrenderedObjects || richStoryPreviewBlocked) throw new Error('Document layout is not verified for printing')
    const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const hf = (page: number, header: boolean) => {
      if (stories) return storyHtml(header ? 'header' : 'footer', pagination.pages[page - 1])
      const values = header
        ? [pageHeaderFooter.headerLeft || (pageHeaderFooter.showTitle ? documentTitle : ''),
          pageHeaderFooter.headerCenter || (pageHeaderFooter.showDate ? formatDate() : ''), pageHeaderFooter.headerRight]
        : [pageHeaderFooter.footerLeft, pageHeaderFooter.showPageNumbers ? formatPageNum(page) : pageHeaderFooter.footerCenter,
          pageHeaderFooter.footerRight]
      return values.map(value => `<span>${escape(value)}</span>`).join('')
    }
    return buildOoxmlPrintDocument(pagination, { title: documentTitle,
      pageStories: page => page.blank ? { header: '', footer: '' } :
        ({ header: hf(page.index + 1, true), footer: hf(page.index + 1, false) }) })
  }
  const fitIdentity = JSON.stringify([sourceModelIdentity, paginationIdentity, resolvedStories?.packageHash])
  useEffect(() => {
    const controller = new AbortController()
    setStoryFitIdentity(null); setStoryFitError('')
    if (!stories?.stories.length || !resolvedStories || !pagination || hasUnrenderedObjects) return
    void verifyWordStoryPreviewFit(assemblePrintHtml(), controller.signal).then(() => {
      if (!controller.signal.aborted) setStoryFitIdentity(fitIdentity)
    }).catch(error => {
      if (!controller.signal.aborted) setStoryFitError(error instanceof Error ? error.message : 'Rich story layout failed')
    })
    return () => controller.abort()
  }, [fitIdentity, !!pagination, hasUnrenderedObjects])
  const measuredPrintHtml = () => {
    if (warningsBlockPrint) throw new Error(storyFitError || storyPreviewError || 'Document layout is not verified for printing')
    return assemblePrintHtml()
  }
  const handlePdf = async () => {
    if (printing) return
    const owner = useAppStore.getState().getActiveDocumentId()
    const sourceModel = JSON.stringify(useAppStore.getState().editor?.getJSON())
    try {
      const html = measuredPrintHtml()
      const path = await window.wordapp.file.saveAsDialog([{ name: 'PDF', extensions: ['pdf'] }])
      if (!path) return
      if (owner !== useAppStore.getState().getActiveDocumentId()) throw new Error('Document changed before PDF publication')
      if (sourceModel !== JSON.stringify(useAppStore.getState().editor?.getJSON())) throw new Error('Document contents changed before PDF publication')
      setPrinting(true)
      const result = await window.wordapp.file.exportPdf(path, html)
      if (!result.success) throw new Error(result.error || 'PDF export failed')
    } catch (error) { setLayoutError(error instanceof Error ? error.message : 'PDF export failed') }
    finally { setPrinting(false) }
  }
  const handlePrint = async () => {
    if (!pagination || hasUnrenderedObjects || warningsBlockPrint) return
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
    frame.style.cssText = 'position:fixed;left:-100000px;top:0;width:1px;height:1px;border:0'
    try { frame.srcdoc = measuredPrintHtml()
    } catch (error) { setLayoutError(error instanceof Error ? error.message : 'Print assembly failed'); return }
    setPrinting(true)
    let timer: ReturnType<typeof setTimeout>
    const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Print dialog timed out')), 120000) })
    const loaded = new Promise<void>((resolve, reject) => {
      frame.onload = () => resolve()
      frame.onerror = () => reject(new Error('Print frame failed to load'))
    })
    document.body.appendChild(frame)
    try {
      await Promise.race([loaded, deadline])
      const doc = frame.contentDocument, win = frame.contentWindow
      if (!doc || !win) throw new Error('Print frame is unavailable')
      await Promise.race([doc.fonts.ready, deadline])
      await Promise.race([Promise.all(Array.from(doc.images).map(image => image.complete ? Promise.resolve() :
        new Promise<void>(resolve => { image.onload = () => resolve(); image.onerror = () => resolve() }))), deadline])
      const finished = new Promise<void>((resolve) => win.addEventListener('afterprint', () => resolve(), { once: true }))
      win.print()
      await Promise.race([finished, deadline])
    } catch (error) {
      setLayoutError(error instanceof Error ? error.message : 'Printing failed')
    } finally { clearTimeout(timer!); frame.remove(); setPrinting(false) }
  }

  const handleSaveHF = () => {
    if (storyDraft) {
      const state = useAppStore.getState(), editor = state.editor
      if (!editor || state.getActiveDocumentId() !== storyBase.current?.documentId ||
        JSON.stringify(editor.getJSON().attrs?.wordStories ?? null) !== storyBase.current.json) {
        setLayoutError('Header/footer draft is stale. Reopen its settings.'); return
      }
      editor.view.dispatch(editor.state.tr.setDocAttribute('wordStories', storyDraft))
      setHfDialogOpen(false); return
    }
    useAppStore.getState().setPageHeaderFooter(localHF)
    setHfDialogOpen(false)
  }

  // Render all pages
  const pages = []
  for (let p = currentPage; pagination && p <= currentPage; p++) {
    const presentation = presentOoxmlPage(pagination, p - 1)
    const { width, height, left, right, top, bottom, header: headerOffset, footer: footerOffset } = presentation.geometryPx
    pages.push(
      <Box key={p} sx={{
        width, height, bgcolor: 'white', color: '#111',
        mx: 'auto', mb: 2, display: 'flex', flexDirection: 'column',
        boxShadow: 2, overflow: 'hidden', position: 'relative',
        '@media print': { boxShadow: 'none', margin: 0 }
      }}>
        {!presentation.blank && <>
          <Box sx={{ position: 'absolute', top: headerOffset, left, right }}>{renderHeader()}</Box>
          <Box className="lexicon-page-content" sx={{ position: 'absolute', left, top, width: presentation.contentBox.width,
            height: presentation.contentBox.height - presentation.noteAreaHeightPx, overflow: 'hidden' }}>
            <div dangerouslySetInnerHTML={{ __html: `<div class="lexicon-page-flow" style="${presentation.contentStyle}">${presentation.contentHtml}</div>` }} />
          </Box>
          {!!presentation.notes.length && <Box className="lexicon-page-notes" sx={{ position: 'absolute', left, right, bottom,
            height: presentation.noteAreaHeightPx, overflow: 'hidden' }}>
            {presentation.notes.map((note, index) => <div key={`${note.id}:${index}`}
              data-note-id={note.id} data-note-continuation={note.continuation || undefined}
              dangerouslySetInnerHTML={{ __html: note.html }} />)}
          </Box>}
          <Box sx={{ position: 'absolute', bottom: footerOffset, left, right }}>{renderFooter(p)}</Box>
        </>}
      </Box>
    )
  }

  return (
    <Box id="lexicon-print-preview" sx={{ position: 'fixed', inset: 0, zIndex: 200, bgcolor: 'grey.300', display: 'flex', flexDirection: 'column' }}>
      {/* Toolbar */}
      <Paper sx={{ display: 'flex', alignItems: 'center', gap: 2, px: 2, py: 1, zIndex: 201, background: 'linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)', boxShadow: 4 }}>
        <Typography variant="h6" sx={{ fontWeight: 700, letterSpacing: '0.5px', color: '#fff', display: 'flex', alignItems: 'center', gap: 1 }}>
          <PrintIcon sx={{ fontSize: 22 }} />
          Print Preview
        </Typography>
        <Chip label={`${currentPage} / ${totalPages}`} size="small" sx={{ fontSize: 10, height: 24, fontWeight: 600, bgcolor: 'primary.main', color: 'white' }} />
        <IconButton aria-label="Previous page" size="small" onClick={() => setCurrentPage(Math.max(1, currentPage - 1))} disabled={currentPage <= 1} sx={{ color: '#fff', '&:hover': { bgcolor: 'rgba(255,255,255,0.1)' } }}>
          <NavigateBeforeIcon sx={{ fontSize: 20 }} />
        </IconButton>
        <IconButton aria-label="Next page" size="small" onClick={() => setCurrentPage(Math.min(totalPages, currentPage + 1))} disabled={currentPage >= totalPages} sx={{ color: '#fff', '&:hover': { bgcolor: 'rgba(255,255,255,0.1)' } }}>
          <NavigateNextIcon sx={{ fontSize: 20 }} />
        </IconButton>
        <Box sx={{ flex: 1 }} />
        <Tooltip title="Header / Footer Settings">
          <IconButton aria-label="Header / Footer Settings" size="small" onClick={() => {
            const state = useAppStore.getState()
            setStoryDraft(stories ? structuredClone(stories) : null)
            storyBase.current = stories ? { documentId: state.getActiveDocumentId(), json: JSON.stringify(stories) } : null
            setHfDialogOpen(true)
          }} sx={{ color: '#fff', '&:hover': { bgcolor: 'rgba(255,255,255,0.1)' } }}><SettingsIcon sx={{ fontSize: 20 }} /></IconButton>
        </Tooltip>
        <Button disabled={!pagination || !!layoutError || hasUnrenderedObjects || warningsBlockPrint || printing} size="small" variant="contained" startIcon={<PrintIcon />} onClick={handlePrint} sx={{ fontWeight: 600, bgcolor: '#4CAF50', '&:hover': { bgcolor: '#45a049' } }}>Print</Button>
        <Button disabled={!pagination || !!layoutError || hasUnrenderedObjects || warningsBlockPrint || printing} size="small" variant="contained" onClick={handlePdf}>Export PDF</Button>
        <Tooltip title="Close (Esc)">
          <IconButton size="small" onClick={() => useAppStore.getState().setPrintPreviewOpen(false)} sx={{ color: '#ff6b6b', fontSize: 24, '&:hover': { bgcolor: 'rgba(255,107,107,0.2)' } }}><CloseIcon sx={{ fontSize: 22 }} /></IconButton>
        </Tooltip>
      </Paper>

      {/* Page(s) */}
      <Box id="lexicon-print-pages" sx={{ flex: 1, overflow: 'auto', py: 3, px: 2 }} ref={previewRef}>
        {layoutWarnings.map((warning, index) => <Typography key={index} color="warning.main">{warning.message}</Typography>)}
        <style>{DOCUMENT_PREVIEW_CSS}</style>
        {!pagination && <Typography>{layoutError || 'Calculating pages…'}</Typography>}
        {(storyPreviewError || storyFitError || numberingError) && <Typography color="error">{storyPreviewError || storyFitError || numberingError}</Typography>}
        <Typography variant="caption">Browser layout preview. Complex Word objects and substituted fonts may differ from Word.</Typography>
        {hasUnrenderedObjects && <Typography color="error">Printing is unavailable while this document contains unrendered Word objects.</Typography>}
        {pages}
      </Box>

      <Button disabled={!sectionCatalog || !sectionCatalog.sections[pagination?.pages[currentPage - 1]?.sectionIndex ?? 0]?.layout}
        onClick={openSectionSettings}>Section settings</Button>
      <Button disabled={!activeAttrs?.wordAnnotations && !activeAttrs?.wordFields} onClick={() => setCatalogDialogOpen(true)}>Native Word annotations</Button>
      <NativeWordCatalogDialog open={catalogDialogOpen} onClose={() => setCatalogDialogOpen(false)} />
      <Button disabled={!activeAttrs?.wordStyles} onClick={() => setStyleDialogOpen(true)}>Word styles…</Button>
      <NativeWordStyleDialog open={styleDialogOpen} onClose={() => setStyleDialogOpen(false)} />
      <Button disabled={!activeAttrs?.wordStoryFields} onClick={() => setStoryFieldDialogOpen(true)}>Native story fields…</Button>
      <NativeWordStoryFieldDialog open={storyFieldDialogOpen} onClose={() => setStoryFieldDialogOpen(false)} />
      <Button onClick={() => void openRichStories()}>Native rich stories…</Button>
      <Button disabled={!sectionCatalog} onClick={() => {
        const state = useAppStore.getState()
        if (!state.editor) return
        richBase.current = { documentId: state.getActiveDocumentId(), json: JSON.stringify(state.editor.getJSON()) }
        setSectionStoriesOpen(true)
      }}>Section stories…</Button>
      {sectionStoriesOpen && sectionCatalog && <NativeSectionStoryDialog sections={sectionCatalog} stories={stories}
        initialSection={paginationResult?.pages[currentPage - 1]?.sectionIndex ?? 0}
        onClose={() => setSectionStoriesOpen(false)} onSubmit={request => void submitRichStory(request)}
        onEdit={selection => { setSectionStoriesOpen(false); void openRichStories(selection) }}
        onCreate={selection => { setSectionStoriesOpen(false); void openRichStories(selection, true) }} />}
      {richCatalogs && <NativeRichWordStoryDialog open onClose={() => { setRichCatalogs(null); setRichCreate(false) }}
        catalogs={richCatalogs} section={richSelection?.section}
        createFor={richCreate && richSelection ? richSelection : undefined}
        captured={!richCreate ? stories?.stories.find(story => isWordStoryRichModel(story.model) &&
          (richSelection ? story.partName === richTarget && story.kind === richSelection.kind : true)) : undefined}
        onSubmit={request => void submitRichStory(request)} />}
      <Dialog open={sectionDialogOpen} onClose={() => setSectionDialogOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>Section {(sectionDraft?.index ?? 0) + 1} settings</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 2 }}>Edit page geometry, section start and columns. Story references and boundary paragraphs stay unchanged.</Typography>
          {sectionDraft && <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            {(['width', 'height', 'top', 'bottom', 'left', 'right'] as const).map(key =>
              <TextField key={key} label={`${key[0].toUpperCase() + key.slice(1)} (twips)`} type="number"
                value={sectionDraft.layout[key]} onChange={event => setSectionDraft({
                  ...sectionDraft, layout: { ...sectionDraft.layout, [key]: Number(event.target.value) }
                })} />)}
            <FormControl><InputLabel>First-page stories</InputLabel><Select label="First-page stories" value={String(sectionDraft.titlePage)}
              onChange={event => setSectionDraft({ ...sectionDraft, titlePage: event.target.value === 'true' })}>
              <MenuItem value="false">Use default</MenuItem><MenuItem value="true">Use first-page variant</MenuItem>
            </Select></FormControl>
            <FormControl><InputLabel>Section start</InputLabel><Select label="Section start" value={sectionDraft.breakType}
              onChange={event => setSectionDraft({ ...sectionDraft, breakType: event.target.value as WordSectionBreakType })}>
              <MenuItem value="nextPage">Next page</MenuItem><MenuItem value="continuous">Continuous</MenuItem>
              <MenuItem value="oddPage">Odd page</MenuItem><MenuItem value="evenPage">Even page</MenuItem>
            </Select></FormControl>
            <TextField label="Column count" type="number" value={sectionDraft.columns.count}
              disabled={sectionDraft.columns.equalWidth === false}
              onChange={event => setSectionDraft({ ...sectionDraft, columns: { ...sectionDraft.columns, count: Number(event.target.value) } })} />
            <TextField label="Column gap (twips)" type="number" value={sectionDraft.columns.space ?? 720}
              disabled={sectionDraft.columns.equalWidth === false}
              onChange={event => setSectionDraft({ ...sectionDraft, columns: { ...sectionDraft.columns, space: Number(event.target.value) } })} />
            {sectionDraft.columns.equalWidth === false && <Typography variant="caption">Captured unequal-width columns are measured at their actual widths. Invalid widths refuse printing.</Typography>}
            <TextField label="Page-number restart" type="number" value={sectionDraft.pageNumbering?.start ?? ''}
              helperText="Leave empty to continue sequential numbering. Zero is valid for decimal."
              onChange={event => {
                const numbering = { ...sectionDraft.pageNumbering }
                if (event.target.value === '') delete numbering.start
                else numbering.start = Number(event.target.value)
                setSectionDraft({ ...sectionDraft, pageNumbering: numbering })
              }} />
            <FormControl><InputLabel>Page-number format</InputLabel><Select<string> label="Page-number format"
              inputProps={{ 'aria-label': 'Page-number format' }}
              value={sectionDraft.pageNumbering?.format ?? ''}
              onChange={event => {
                const numbering = { ...sectionDraft.pageNumbering }
                if (event.target.value === '') delete numbering.format
                else numbering.format = event.target.value as NonNullable<WordSectionPageNumbering['format']>
                setSectionDraft({ ...sectionDraft, pageNumbering: numbering })
              }}>
              <MenuItem value="">Inherit</MenuItem><MenuItem value="decimal">1, 2, 3</MenuItem>
              <MenuItem value="decimalZero">01, 02, 03</MenuItem>
              <MenuItem value="hex">Hexadecimal (1, …, A, …)</MenuItem>
              <MenuItem value="decimalFullWidth">Full-width digits (１, ２, ３)</MenuItem>
              <MenuItem value="decimalEnclosedCircle">Circled digits (①–⑳ only)</MenuItem>
              <MenuItem value="upperRoman">I, II, III</MenuItem><MenuItem value="lowerRoman">i, ii, iii</MenuItem>
              <MenuItem value="upperLetter">A, B, C</MenuItem><MenuItem value="lowerLetter">a, b, c</MenuItem>
            </Select></FormControl>
          </Box>}
        </DialogContent>
        <DialogActions><Button onClick={() => setSectionDialogOpen(false)}>Cancel</Button><Button onClick={applySectionSettings}>Apply section settings</Button></DialogActions>
      </Dialog>
      <Dialog open={hfDialogOpen} onClose={() => setHfDialogOpen(false)} fullWidth sx={{ maxWidth: "sm" }}>
        <DialogTitle>Header &amp; Footer Settings</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, pt: 2 }}>
          {!storyDraft && <Button onClick={() => {
            const state = useAppStore.getState(), editor = state.editor
            if (!editor) return
            storyBase.current = { documentId: state.getActiveDocumentId(), json: JSON.stringify(editor.state.doc.attrs.wordStories ?? null) }
            setStoryDraft({ version: 1, stories: [] })
          }}>Create document-owned header/footer</Button>}
          {storyDraft && <Box>
            {(['header', 'footer'] as const).map(kind => (['default', 'first', 'even'] as const).map(variant =>
              <Button key={`${kind}-${variant}`} disabled={storyDraft.stories.some(story => story.kind === kind && story.variant === variant)}
                onClick={() => setStoryDraft({ ...storyDraft, stories: [...storyDraft.stories, {
                  kind, variant, model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: crypto.randomUUID() }, content: [] }] }
                }] })}>Add {variant} {kind}</Button>))}
          </Box>}
          {storyDraft ? storyDraft.stories.map((story, storyIndex) => <Box key={story.partName || `${story.kind}-${story.variant}`}>
            <Typography>{story.kind} ({story.variant})</Typography>
            {story.model ? (story.model.content as Array<{ content?: Array<{ type: string; text?: string }> }>).map((paragraph, paragraphIndex) =>
              <TextField key={paragraphIndex} fullWidth multiline size="small" label={`${story.kind} ${story.variant} paragraph ${paragraphIndex + 1}`}
                value={(paragraph.content || []).map(node => node.type === 'hardBreak' ? '\n' : node.text || '').join('')}
                onChange={event => {
                  const editor = useAppStore.getState().editor
                  if (editor) setStoryDraft(editStoryParagraph(storyDraft, storyIndex, paragraphIndex, event.target.value, editor.schema))
                }} />) : <Typography variant="caption">Preserved complex story, read-only.</Typography>}
          </Box>) : <>
          <Typography variant="caption" color="text.secondary">Use {`{n}`} for page number, {`{N}`} for total pages, {`{date}`} for today's date</Typography>
          <TextField label="Header Left" size="small" value={localHF.headerLeft} onChange={(e) => setLocalHF({ ...localHF, headerLeft: e.target.value })} />
          <TextField label="Header Center" size="small" value={localHF.headerCenter} onChange={(e) => setLocalHF({ ...localHF, headerCenter: e.target.value })} />
          <TextField label="Header Right" size="small" value={localHF.headerRight} onChange={(e) => setLocalHF({ ...localHF, headerRight: e.target.value })} />
          <TextField label="Footer Left" size="small" value={localHF.footerLeft} onChange={(e) => setLocalHF({ ...localHF, footerLeft: e.target.value })} />
          <TextField label="Footer Center" size="small" value={localHF.footerCenter} onChange={(e) => setLocalHF({ ...localHF, footerCenter: e.target.value })} placeholder="Page {n} of {N}" />
          <TextField label="Footer Right" size="small" value={localHF.footerRight} onChange={(e) => setLocalHF({ ...localHF, footerRight: e.target.value })} />
          </>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setHfDialogOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={handleSaveHF}>Save</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
