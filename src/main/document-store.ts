import { readFile, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { join, dirname, resolve } from 'path'
import { atomicWriteFile } from './atomic-file'
import { exportDocx } from './docx-export'
import { loadSidecar, saveWithSidecar } from './document-sidecar'
import type { DocumentSnapshot, OpenedDocument } from '../shared/document-sidecar'

// Cache mammoth import to avoid re-importing on every DOCX file open
let mammothCache: typeof import('mammoth') | null = null

const writes = new Map<string, Promise<void>>()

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
  private currentFilePath: string | null = null

  async openFile(filePath: string): Promise<OpenedDocument> {
    const ext = filePath.split('.').pop()?.toLowerCase()
    const bytes = await readFile(filePath)
    const { sidecar, warnings } = ['docx', 'html', 'htm', 'md'].includes(ext || '')
      ? await loadSidecar(filePath, bytes) : { sidecar: undefined, warnings: [] }
    if (sidecar) {
      this.currentFilePath = filePath
      return { content: sidecar.html, filePath, documentId: sidecar.documentId, warnings }
    }

    if (ext === 'docx') {
      if (!mammothCache) {
        mammothCache = await import('mammoth')
      }
      const result = await mammothCache.convertToHtml({ buffer: bytes })
      this.currentFilePath = filePath
      return { content: result.value, filePath, warnings }
    }

    const content = bytes.toString('utf8')
    this.currentFilePath = filePath

    if (ext === 'md') {
      return { content: this.markdownToHtml(content), filePath, warnings }
    }

    return { content, filePath, warnings }
  }

  async saveFile(filePath: string, htmlContent: string, snapshot?: DocumentSnapshot): Promise<void> {
    const key = process.platform === 'win32' ? resolve(filePath).toLowerCase() : resolve(filePath)
    const previous = writes.get(key) || Promise.resolve()
    const write = previous.catch(() => {}).then(() => this.saveFileNow(filePath, htmlContent, snapshot))
    writes.set(key, write)
    const cleanup = () => { if (writes.get(key) === write) writes.delete(key) }
    void write.then(cleanup, cleanup)
    await write
  }

  private async saveFileNow(filePath: string, htmlContent: string, snapshot?: DocumentSnapshot): Promise<void> {
    const ext = filePath.split('.').pop()?.toLowerCase()

    if (ext === 'docx') {
      // Conversion cannot preserve arbitrary OOXML. Never silently destroy an
      // existing package, including a destination chosen through Save As.
      if (existsSync(filePath)) {
        throw new Error('DOCX conversion cannot safely overwrite an existing Word document. Save to a new filename or use HTML to preserve editable content.')
      }
      const buffer = Buffer.from(await exportDocx(htmlContent))
      await saveWithSidecar(filePath, buffer, htmlContent, snapshot, () => atomicWriteFile(filePath, buffer, true))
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
