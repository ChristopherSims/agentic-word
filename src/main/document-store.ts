import { readFile, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { join, dirname, resolve } from 'path'
import { atomicWriteFile } from './atomic-file'
// Legacy HTML-only export (bounded HTML subset → DOCX). See `exportLegacyHtmlOnlyDocx`.
import { exportDocx as exportLegacyHtmlDocx } from './docx-export'
import { loadSidecar, saveWithSidecar, prepareSidecarPublication } from './document-sidecar'
import { canonicalModelHTML } from './canonical-model'
import { analyzeDocxPackage } from './ooxml-preservation'
import { createHash, randomUUID } from 'crypto'
import { importWordFidelity, exportWordFidelity, type WordDerivedPublication } from './word-fidelity'
import { isWordDerivedPublication } from './ooxml/derived-publication'
import { exportCanonicalDocx } from './ooxml/canonical-export'
import { verifyCanonicalAssets, type AssetReadOptions } from './asset-verification'
import type { CanonicalNode } from '../shared/structured-backend-tools'
import type { DocumentSnapshot, OpenedDocument } from '../shared/document-sidecar'
import { OoxmlPackage } from './ooxml/package-store'
import { PublicationJournal } from './ooxml/publication-journal'
import { hashBytes, hashJson, type PublicationReceipt } from './ooxml/publication-receipt'
import { PackageBindingStore } from './ooxml/package-binding-store'
import type { PreparedMutationStore } from './ooxml/prepared-mutation-store'

const writes = new Map<string, Promise<PublicationReceipt | undefined>>()

// ─── Template definitions (memoized module-level, {DATE} substituted at call time) ───

const TEMPLATE_DEFINITIONS: Record<string, string> = {
  blank: '<p></p>',
  letter: `<h1>Letter</h1>
<p>Date: {DATE}</p>
<p><br></p>
<p>Dear Recipient,</p>
<p><br></p>
<p>Body of the letter goes here.</p>
<p><br></p>
<p>Sincerely,</p>
<p>Your Name</p>`,
  resume: `<h1>John Doe</h1>
<p>email@example.com · (555) 123-4567 · LinkedIn: linkedin.com/in/johndoe</p>
<h2>Professional Summary</h2>
<p>Experienced professional with expertise in relevant field. Proven track record of delivering results and driving innovation.</p>
<h2>Experience</h2>
<h3>Job Title — Company Name</h3>
<p><em>Month Year – Present</em></p>
<ul>
<li>Key accomplishment or responsibility</li>
<li>Another notable achievement with measurable impact</li>
<li>Leadership or initiative demonstrated</li>
</ul>
<h3>Previous Role — Previous Company</h3>
<p><em>Month Year – Month Year</em></p>
<ul>
<li>Responsibility or project</li>
<li>Quantified result or improvement</li>
</ul>
<h2>Education</h2>
<h3>Degree — University Name</h3>
<p><em>Year</em></p>
<h2>Skills</h2>
<p>Skill 1, Skill 2, Skill 3, Skill 4, Skill 5</p>`,
  report: `<h1>Report Title</h1>
<p><em>Author Name · {DATE}</em></p>
<h2>Executive Summary</h2>
<p>Brief overview of the report's key findings and recommendations.</p>
<h2>Introduction</h2>
<p>Background and context for the report.</p>
<h2>Findings</h2>
<h3>Finding 1</h3>
<p>Description of the first major finding.</p>
<h3>Finding 2</h3>
<p>Description of the second major finding.</p>
<h2>Recommendations</h2>
<ul>
<li>Recommendation 1</li>
<li>Recommendation 2</li>
<li>Recommendation 3</li>
</ul>
<h2>Conclusion</h2>
<p>Summary of key takeaways.</p>`,
  memo: `<h1>MEMORANDUM</h1>
<p><strong>TO:</strong> Recipient</p>
<p><strong>FROM:</strong> Sender</p>
<p><strong>DATE:</strong> {DATE}</p>
<p><strong>RE:</strong> Subject</p>
<hr>
<p><br></p>
<p>Body of the memo goes here.</p>
<p><br></p>
<p>Action items or next steps.</p>`,
}

export class DocumentStore {
  private readonly bindings?: PackageBindingStore
  private readonly prepared?: PreparedMutationStore
  constructor(options: { bindingDirectory?: string; preparedMutations?: PreparedMutationStore } = {}) {
    if (options.bindingDirectory) this.bindings = new PackageBindingStore(options.bindingDirectory)
    this.prepared = options.preparedMutations
  }
  private currentFilePath: string | null = null
  private wordSources = new Map<string, { hash: string; baseline: Record<string, unknown>; derived?: WordDerivedPublication }>()
  private pathKey(path: string): string { return process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path) }
  private assertWordCapacity(path: string, baseline: Record<string, unknown>): void {
    const key = this.pathKey(path)
    let bytes = Buffer.byteLength(JSON.stringify(baseline))
    this.wordSources.forEach((source, sourceKey) => { if (sourceKey !== key) bytes += Buffer.byteLength(JSON.stringify(source.baseline)) })
    if ((!this.wordSources.has(key) && this.wordSources.size >= 32) || bytes > 64 * 1024 * 1024) throw new Error('Word source capacity exceeded')
  }
  private retainWordSource(path: string, hash: string, baseline: Record<string, unknown>, derived?: WordDerivedPublication): void {
    this.assertWordCapacity(path, baseline)
    const key = this.pathKey(path)
    // Derived publication state survives re-opens of the same package bytes;
    // a different package invalidates it (provenance is re-established on save).
    const retained = derived ?? (this.wordSources.get(key)?.hash === hash ? this.wordSources.get(key)!.derived : undefined)
    this.wordSources.set(key, { hash, baseline: structuredClone(baseline), ...(retained ? { derived: structuredClone(retained) } : {}) })
  }
  async openedWordSource(filePath: string): Promise<{ bytes: Buffer; baseline: Record<string, unknown> } | null> {
    const source = this.wordSources.get(this.pathKey(filePath))
    if (!source) return null
    const bytes = await readFile(filePath)
    if (createHash('sha256').update(bytes).digest('hex') !== source.hash) throw new Error('Word source changed before archival')
    return { bytes, baseline: structuredClone(source.baseline) }
  }

  /**
   * Trusted captured baseline for the prepared-mutation pipeline: the exact
   * canonical model bound to the selected physical source hash, plus its
   * derived publication bindings. Never renderer-manufactured. Cloned.
   */
  capturedWordBaseline(filePath: string): { hash: string; baseline: Record<string, unknown>; derived?: WordDerivedPublication } | undefined {
    const source = this.wordSources.get(this.pathKey(filePath))
    if (!source) return undefined
    return { hash: source.hash, baseline: structuredClone(source.baseline),
      ...(source.derived ? { derived: structuredClone(source.derived) } : {}) }
  }

  async openFile(filePath: string): Promise<OpenedDocument> {
    const ext = filePath.split('.').pop()?.toLowerCase()
    const recoveryWarnings: string[] = []
    if (ext === 'docx' && existsSync(`${filePath}.publish`)) {
      const recovered = await new PublicationJournal(filePath).recover()
      if (recovered.status === 'needs-sidecar') throw new Error('Interrupted Word publication restored package bytes but needs its canonical metadata restored before editing.')
      if (recovered.status === 'quarantined') recoveryWarnings.push('Word publication recovery quarantined inconsistent metadata; the document bytes remain available.')
    }
    // Recovery may publish a missing or newer staged package. Never continue
    // with bytes read before the journal selected the authoritative package.
    const bytes = await readFile(filePath)
    const { sidecar, warnings } = ['docx', 'html', 'htm', 'md'].includes(ext || '')
      ? await loadSidecar(filePath, bytes) : { sidecar: undefined, warnings: [] }
    warnings.push(...recoveryWarnings)
    if (ext === 'docx') {
      const analysis = analyzeDocxPackage(bytes)
      if (!this.wordSources.has(this.pathKey(filePath)) && this.wordSources.size >= 32) throw new Error('Word source capacity exceeded')
      const baseline = sidecar?.version === 2 && sidecar.model ? structuredClone(sidecar.model) : importWordFidelity(bytes)
      const modelHash = hashBytes(JSON.stringify(baseline))
      const captured = this.wordSources.get(this.pathKey(filePath))
      let derived = captured?.hash === analysis.sha256 && hashJson(captured.baseline) === modelHash ? captured.derived : undefined
      if (this.bindings && sidecar?.documentId) {
        // Re-capture only when the package or exact model changed, so an open
        // never rewrites a record that still holds valid derived bindings.
        const existing = await this.bindings.load(sidecar.documentId).catch(() => undefined)
        if (existing && existing.packageHash === analysis.sha256 && existing.modelHash === modelHash) {
          const restored = await this.bindings.resolve(sidecar.documentId, { packageHash: analysis.sha256, modelHash })
          if (restored.derived !== undefined && !isWordDerivedPublication(restored.derived)) {
            throw new Error('Package binding derived publication is invalid; cannot safely reopen for editing')
          }
          derived = restored.derived as WordDerivedPublication | undefined
        } else {
          await this.bindings.capture(sidecar.documentId, new OoxmlPackage(bytes), baseline, analysis.sha256,
            derived ? { derived } : {})
        }
      }
      this.retainWordSource(filePath, analysis.sha256, baseline, derived)
      warnings.push(...analysis.warnings)
      warnings.push('Original Word objects are preserved. Supported native edits can be saved to this document after source verification; unsupported objects remain read-only.')
      if (analysis.features.macros) warnings.push('Macro-bearing Word packages cannot be exported.')
      if (!sidecar) {
        this.currentFilePath = filePath
        return { content: canonicalModelHTML(baseline), model: baseline, filePath, warnings }
      }
    }
    if (sidecar) {
      this.currentFilePath = filePath
      return { content: sidecar.html, filePath, documentId: sidecar.documentId, warnings,
        ...(sidecar.version === 2 ? { model: structuredClone(sidecar.model) } : {}) }
    }

    const content = bytes.toString('utf8')
    this.currentFilePath = filePath

    if (ext === 'md') {
      return { content: this.markdownToHtml(content), filePath, warnings }
    }

    return { content, filePath, warnings }
  }

  async saveFile(filePath: string, htmlContent: string, snapshot?: DocumentSnapshot, assets?: AssetReadOptions): Promise<PublicationReceipt | undefined> {
    snapshot = snapshot ? structuredClone(snapshot) : undefined
    const key = /\.docx$/i.test(filePath) ? 'word-package-publication' : this.pathKey(filePath)
    const previous = writes.get(key) || Promise.resolve()
    const write = previous.catch(() => {}).then(() => this.saveFileNow(filePath, htmlContent, snapshot, assets))
    writes.set(key, write)
    const cleanup = () => { if (writes.get(key) === write) writes.delete(key) }
    void write.then(cleanup, cleanup)
    return await write
  }

  private async publishWord(filePath: string, bytes: Buffer, html: string, snapshot: DocumentSnapshot | undefined,
    sourcePackageHash: string, derived?: WordDerivedPublication, expectedDestinationHash?: string): Promise<PublicationReceipt | undefined> {
    if (!snapshot?.model) {
      await saveWithSidecar(filePath, bytes, html, snapshot, () => atomicWriteFile(filePath, bytes, true))
      return
    }
    const publication = { ...snapshot, documentId: snapshot.documentId || randomUUID() }
    await prepareSidecarPublication(filePath, bytes, html, publication)
    const receipt = await new PublicationJournal(filePath).publish({
      documentId: publication.documentId, pkg: new OoxmlPackage(bytes),
      modelHash: hashJson(publication.model), sourcePackageHash,
      ...(expectedDestinationHash ? { exclusiveDestination: false, expectedDestinationHash } : {}),
      publishSidecar: () => saveWithSidecar(filePath, bytes, html, publication, async () => {})
    })
    if (this.bindings) {
      try {
        // The exact authored model is captured unchanged; derived publication
        // bindings travel as a separately hashed blob on the same record.
        await this.bindings.capture(publication.documentId, new OoxmlPackage(bytes), publication.model, sourcePackageHash,
          derived ? { derived } : {})
      } catch { throw new Error('Word package and canonical metadata were published, but restart binding capture failed. Reopen the saved document before editing further.') }
    }
    return receipt
  }

  /**
   * Legacy compatibility boundary: fresh DOCX export from HTML-only content.
   *
   * Reached only for a brand-new destination with no canonical model and no
   * captured Word package (see the fail-closed captured-source checks in
   * `saveFileNow`). It uses the bounded legacy HTML→DOCX converter kept for
   * approved CLI/HTML workflows; captured or source-bound Word content can
   * never reach it, and it is never merged into — or substituted for — a
   * captured package.
   */
  private async exportLegacyHtmlOnlyDocx(htmlContent: string): Promise<Buffer> {
    console.warn('[document-store] Legacy HTML-only DOCX export used: no canonical model or captured Word package is available for this destination')
    return exportLegacyHtmlDocx(htmlContent)
  }

  private async saveFileNow(filePath: string, htmlContent: string, snapshot?: DocumentSnapshot, assets?: AssetReadOptions): Promise<PublicationReceipt | undefined> {
    if (snapshot?.model) {
      await verifyCanonicalAssets(snapshot.model, { ...assets, basePath: snapshot.sourceFilePath || filePath })
      htmlContent = canonicalModelHTML(snapshot.model)
    }
    const ext = filePath.split('.').pop()?.toLowerCase()

    if (ext === 'docx') {
      // Conversion cannot preserve arbitrary OOXML. Never silently destroy an
      // existing package, including a destination chosen through Save As.
      const sourcePath = snapshot?.sourceFilePath?.toLowerCase().endsWith('.docx') ? snapshot.sourceFilePath : filePath
      let source = this.wordSources.get(this.pathKey(sourcePath))
      if (!source && this.bindings && snapshot?.documentId && snapshot?.sourceFilePath?.toLowerCase().endsWith('.docx')) {
        const selectedBytes = await readFile(sourcePath)
        const recovered = await this.bindings.resolve(snapshot.documentId, {
          packageHash: createHash('sha256').update(selectedBytes).digest('hex')
        })
        // Restart rebinding: the main-owned baseline plus any verified derived
        // publication bindings resolve together by the selected source hash.
        if (recovered.derived !== undefined && !isWordDerivedPublication(recovered.derived)) {
          throw new Error('Package binding derived publication is invalid; reopen the Word source before saving')
        }
        this.retainWordSource(sourcePath, recovered.binding.packageHash, recovered.model,
          recovered.derived as WordDerivedPublication | undefined)
        source = this.wordSources.get(this.pathKey(sourcePath))
      }
      if (source) {
        if (!this.wordSources.has(this.pathKey(filePath)) && this.wordSources.size >= 32) throw new Error('Word source capacity exceeded')
        if (!snapshot?.model) throw new Error('Word preservation requires a canonical model')
        this.assertWordCapacity(filePath, snapshot.model)
        const replacesSource = this.pathKey(filePath) === this.pathKey(sourcePath)
        if (existsSync(filePath) && !replacesSource) throw new Error('Word preservation cannot safely overwrite an existing document. Save to a new filename.')
        const original = await readFile(sourcePath)
        if (createHash('sha256').update(original).digest('hex') !== source.hash) throw new Error('Original Word package changed since opening; reopen before saving')
        const analysis = analyzeDocxPackage(original)
        if (analysis.features.macros) throw new Error('Macro-bearing Word packages cannot be exported')
        // Reviewed prepared mutations stage an internal candidate package for
        // this document. The candidate never replaces the physical source pin
        // (re-verified above): it is only the logical baseline for exports,
        // and only when it is bound to this exact source path and hash.
        const staged = snapshot.documentId && this.prepared ? this.prepared.accepted(snapshot.documentId) : undefined
        const usable = staged && staged.physicalHash === source.hash &&
          this.pathKey(staged.sourcePath) === this.pathKey(sourcePath) ? staged : undefined
        if (staged && !usable) await this.prepared!.purge(snapshot.documentId!)
        if (usable && (createHash('sha256').update(usable.candidateBytes).digest('hex') !== usable.candidateHash ||
            hashJson(usable.targetModel) !== usable.targetModelHash)) {
          await this.prepared!.purge(snapshot.documentId!)
          throw new Error('Staged Word mutation provenance is corrupt; prepare the mutation again')
        }
        const exportBytes = usable ? usable.candidateBytes : original
        const exportBaseline = usable ? usable.targetModel : source.baseline
        const priorDerived = usable ? (usable.derived ?? source.derived) : source.derived
        let derivedOut: WordDerivedPublication | undefined
        // Exact no-op against the acknowledged target publishes the candidate
        // verbatim; any further edits export through the fidelity diff.
        const bytes = usable && hashJson(snapshot.model) === usable.targetModelHash
          ? Buffer.from(usable.candidateBytes)
          : exportWordFidelity(exportBytes, exportBaseline, snapshot.model, {
            ...(priorDerived ? { priorDerived } : {}),
            captureDerived: derived => { derivedOut = derived }
          })
        const effectiveDerived = derivedOut ?? priorDerived
        const receipt = await this.publishWord(filePath, bytes, htmlContent, snapshot, source.hash, effectiveDerived,
          replacesSource ? source.hash : undefined)
        // The editor model is retained byte-exact; derived state travels apart.
        this.retainWordSource(filePath, createHash('sha256').update(bytes).digest('hex'), snapshot.model, effectiveDerived)
        // The published file becomes the document's source; the staged
        // candidate and its provenance are consumed.
        if (usable) await this.prepared!.purge(snapshot.documentId!)
        this.currentFilePath = filePath
        return receipt
      }
      // ─── Fresh DOCX export (no captured package) ─────────────────────────
      // Every branch above belongs to the captured-source path and fails
      // closed: a selected `.docx` source that is no longer captured, a model
      // that still references preserved source blocks, or an existing
      // destination all refuse. Captured or source-bound Word content can
      // therefore never reach the HTML-only fallback below; only a brand-new
      // destination without any captured package does.
      if (snapshot?.sourceFilePath?.toLowerCase().endsWith('.docx')) throw new Error('Original Word source is no longer captured; reopen before saving')
      const sourceBound = (node: CanonicalNode): boolean =>
        node.type === 'wordPreservedBlock' || node.attrs?.wordBlock != null ||
        !!(node.attrs?.wordStories as { stories?: Array<{ partName?: string }> } | undefined)?.stories?.some(story => story.partName) || !!node.content?.some(sourceBound)
      if (snapshot?.model && sourceBound(snapshot.model as unknown as CanonicalNode)) throw new Error('Preserved Word blocks require their original captured package; reopen the Word source')
      if (existsSync(filePath)) {
        throw new Error('DOCX conversion cannot safely overwrite an existing Word document. Save to a new filename or use HTML to preserve editable content.')
      }
      const buffer = Buffer.from(snapshot?.model
        // Canonical model: compiled by the native OOXML compiler.
        ? await exportCanonicalDocx(snapshot.model, { nativeComplexContent: true })
        // HTML-only snapshot: explicit legacy compatibility, never a fallback
        // for captured source content.
        : await this.exportLegacyHtmlOnlyDocx(htmlContent))
      const publishedBaseline = importWordFidelity(buffer)
      this.assertWordCapacity(filePath, publishedBaseline)
      const receipt = await this.publishWord(filePath, buffer, htmlContent, snapshot, createHash('sha256').update(buffer).digest('hex'))
      // New authoring models may contain nested lists/notes that are not yet
      // source-editable. Reopen supplies their preservation model/sidecar.
      if (snapshot?.model && (snapshot.model.content as Array<{ type: string }> | undefined)?.every(node =>
        ['paragraph', 'pageBreak', 'assetManifest'].includes(node.type))) {
        this.retainWordSource(filePath, createHash('sha256').update(buffer).digest('hex'), snapshot.model)
      }
      this.currentFilePath = filePath
      return receipt
    } else if (ext === 'md') {
      const md = this.htmlToMarkdown(htmlContent)
      await mkdir(dirname(filePath), { recursive: true })
      await saveWithSidecar(filePath, md, htmlContent, snapshot, () => atomicWriteFile(filePath, md))
    } else {
      await mkdir(dirname(filePath), { recursive: true })
      if (ext === 'html' || ext === 'htm') {
        await saveWithSidecar(filePath, htmlContent, htmlContent, snapshot, () => atomicWriteFile(filePath, htmlContent))
      } else {
        await atomicWriteFile(filePath, htmlContent)
      }
    }

    this.currentFilePath = filePath
  }

  getCurrentFilePath(): string | null {
    return this.currentFilePath
  }

  // ─── Templates ───

  getTemplate(name: string): string {
    const template = TEMPLATE_DEFINITIONS[name] || TEMPLATE_DEFINITIONS['blank']
    return template.replace(/\{DATE\}/g, new Date().toLocaleDateString())
  }

  listTemplates(): Array<{ name: string; description: string }> {
    return [
      { name: 'blank', description: 'Empty document' },
      { name: 'letter', description: 'Formal letter format' },
      { name: 'resume', description: 'Professional resume' },
      { name: 'report', description: 'Structured report' },
      { name: 'memo', description: 'Business memorandum' }
    ]
  }

  // ─── HTML to Markdown ───

  htmlToMarkdown(html: string): string {
    let md = html
    // Headings
    md = md.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '# $1\n\n')
    md = md.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '## $1\n\n')
    md = md.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '### $1\n\n')
    // Bold/italic
    md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    md = md.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*')
    // Underline (no MD equivalent — use <u>)
    md = md.replace(/<u[^>]*>([\s\S]*?)<\/u>/gi, '<u>$1</u>')
    // Strikethrough
    md = md.replace(/<(s|strike|del)[^>]*>([\s\S]*?)<\/\1>/gi, '~~$2~~')
    // Lists
    md = md.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    // Remove list containers
    md = md.replace(/<\/?(ul|ol)[^>]*>/gi, '')
    // Paragraphs
    md = md.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '$1\n\n')
    // Horizontal rules
    md = md.replace(/<hr[^>]*>/gi, '---\n\n')
    // Links
    md = md.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
    // Images
    md = md.replace(/<img[^>]*src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, '![$2]($1)')
    md = md.replace(/<img[^>]*src="([^"]*)"[^>]*\/?>/gi, '![]($1)')
    // Blockquotes
    md = md.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, '> $1\n\n')
    // Code
    md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    // Line breaks
    md = md.replace(/<br[^>]*>/gi, '\n')
    // Strip remaining tags
    md = md.replace(/<[^>]+>/g, '')
    // Decode entities
    md = md.replace(/&nbsp;/g, ' ')
    md = md.replace(/&amp;/g, '&')
    md = md.replace(/&lt;/g, '<')
    md = md.replace(/&gt;/g, '>')
    md = md.replace(/&quot;/g, '"')
    // Clean up excessive newlines
    md = md.replace(/\n{3,}/g, '\n\n')
    return md.trim() + '\n'
  }

  markdownToHtml(md: string): string {
    const escape = (s: string): string =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const inline = (s: string): string =>
      escape(s)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')

    const lines = md.replace(/\r\n/g, '\n').split('\n')
    const out: string[] = []
    let inUl = false
    let inOl = false
    let inCode = false
    const closeLists = (): void => {
      if (inUl) { out.push('</ul>'); inUl = false }
      if (inOl) { out.push('</ol>'); inOl = false }
    }

    for (const line of lines) {
      if (/^```/.test(line.trim())) {
        closeLists()
        out.push(inCode ? '</code></pre>' : '<pre><code>')
        inCode = !inCode
        continue
      }
      if (inCode) { out.push(escape(line)); continue }

      const heading = line.match(/^(#{1,6})\s+(.*)$/)
      if (heading) {
        closeLists()
        out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`)
        continue
      }
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/)
      if (bullet) {
        if (inOl) { out.push('</ol>'); inOl = false }
        if (!inUl) { out.push('<ul>'); inUl = true }
        out.push(`<li>${inline(bullet[1])}</li>`)
        continue
      }
      const ordered = line.match(/^\s*\d+\.\s+(.*)$/)
      if (ordered) {
        if (inUl) { out.push('</ul>'); inUl = false }
        if (!inOl) { out.push('<ol>'); inOl = true }
        out.push(`<li>${inline(ordered[1])}</li>`)
        continue
      }
      if (line.trim() === '') { closeLists(); continue }
      closeLists()
      out.push(`<p>${inline(line)}</p>`)
    }
    closeLists()
    if (inCode) out.push('</code></pre>')
    return out.join('')
  }
}
