/**
 * Native analysis contract.
 * The Rust addon returns `{ keywords, readability, stats, tone }`; callers code
 * against the normalized result below, and the HTML entry point must preserve
 * block boundaries before handing text to the addon.
 */
import { describe, it, expect, vi } from 'vitest'
import { join } from 'path'
import { tmpdir } from 'os'

vi.mock('electron', () => ({
  app: {
    getAppPath: () => join(tmpdir(), 'lexicon-analysis-bridge-test'),
    getPath: () => join(tmpdir(), 'lexicon-analysis-bridge-test-data'),
    isPackaged: true
  }
}))

import {
  analysisPmJsonFromHtml,
  analyzeDocument,
  analyzeHtmlDocument,
  normalizeAnalysisResult,
  toDocStats
} from '../../src/main/rust-bridge'

// Captured from the compiled debug addon (native/target/debug/rust_core.dll).
const addonPayload = {
  keywords: [{ word: 'mat.', score: 10 }, { word: 'cat', score: 10 }],
  readability: {
    fleschKincaidGrade: 3.4204411764705895,
    fleschReadingEase: 78.10948529411766,
    gunningFog: 6.405882352941177,
    smogIndex: 7.168621630094336,
    colemanLiau: 3.868235294117646
  },
  stats: {
    wordCount: 17,
    charCount: 93,
    charNoSpacesCount: 77,
    sentenceCount: 4,
    paragraphCount: 2,
    avgSentenceLength: 4.25,
    avgWordLength: 4.529411764705882,
    readingTimeMinutes200Wpm: 0.1,
    readingTimeMinutes250Wpm: 0.1,
    readingTimeMinutes300Wpm: 0.1
  },
  tone: { formalityScore: 0, sentimentScore: 0, confidence: 0 }
}

describe('native analysis normalization', () => {
  it('maps the addon payload onto the caller contract', () => {
    const result = normalizeAnalysisResult(addonPayload)

    expect(result).not.toBeNull()
    expect(result!.readabilityScore).toBe(addonPayload.readability.fleschKincaidGrade)
    expect(result!.stats).toEqual({ wordCount: 17, charCount: 93, sentenceCount: 4, paragraphCount: 2 })
    expect(result!.keywords).toEqual(['mat.', 'cat'])
    expect(result!.tone).toBe('neutral')
    for (const value of [result!.readabilityScore, ...Object.values(result!.stats)]) expect(Number.isFinite(value)).toBe(true)
  })

  it('accepts snake_case fields, JSON strings and plain keyword entries', () => {
    const legacy = {
      keywords: ['alpha'],
      readability: { flesch_kincaid_grade: 8.25 },
      stats: { word_count: 10, char_count: 55, sentence_count: 2, paragraph_count: 1 },
      tone: { formality_score: 9, sentiment_score: -0.5 }
    }

    expect(normalizeAnalysisResult(JSON.stringify(legacy))).toMatchObject({
      readabilityScore: 8.25,
      tone: 'critical',
      keywords: ['alpha'],
      stats: { wordCount: 10, charCount: 55, sentenceCount: 2, paragraphCount: 1 }
    })
  })

  it('keeps every reported value finite', () => {
    const result = normalizeAnalysisResult({
      ...addonPayload,
      readability: { fleschKincaidGrade: Number.NaN },
      stats: { ...addonPayload.stats, paragraphCount: -3 }
    })

    expect(result).not.toBeNull()
    expect(result!.readabilityScore).toBe(0)
    expect(result!.stats.paragraphCount).toBe(0)
    const docStats = toDocStats(result!)
    for (const value of Object.values(docStats)) expect(Number.isFinite(value)).toBe(true)
  })

  it('declines payloads without usable statistics so callers can fall back', () => {
    expect(normalizeAnalysisResult(null)).toBeNull()
    expect(normalizeAnalysisResult('not json')).toBeNull()
    expect(normalizeAnalysisResult({ readability: addonPayload.readability })).toBeNull()
    expect(normalizeAnalysisResult({ stats: { wordCount: 1 } })).toBeNull()
    expect(normalizeAnalysisResult({
      ...addonPayload,
      stats: { ...addonPayload.stats, wordCount: Number.POSITIVE_INFINITY }
    })).toBeNull()
  })

  it('reports document statistics with one decimal and no NaN', () => {
    const stats = toDocStats({
      readabilityScore: 7.26,
      tone: 'neutral',
      keywords: [],
      stats: { wordCount: 200, charCount: 900, sentenceCount: 4, paragraphCount: 3 }
    })

    expect(stats).toEqual({
      fleschKincaid: 7.3,
      avgSentenceLen: 50,
      paragraphCount: 3,
      readingTimeMin: 1,
      sentenceCount: 4,
      syllableCount: 0
    })

    expect(toDocStats({
      readabilityScore: 0,
      tone: 'neutral',
      keywords: [],
      stats: { wordCount: 0, charCount: 0, sentenceCount: 0, paragraphCount: 0 }
    })).toEqual({
      fleschKincaid: 0,
      avgSentenceLen: 0,
      paragraphCount: 0,
      readingTimeMin: 0,
      sentenceCount: 0,
      syllableCount: 0
    })
  })

  it('returns null instead of throwing when the addon is not loaded', () => {
    expect(analyzeDocument('{"type":"doc","content":[]}')).toBeNull()
    expect(analyzeHtmlDocument('<p>Hello</p>')).toBeNull()
  })
})

describe('HTML analysis input', () => {
  function paragraphs(pmJson: string): string[] {
    const document = JSON.parse(pmJson) as { content: Array<{ content: Array<{ text: string }> }> }
    return document.content.map((block) => block.content[0].text)
  }

  it('keeps each block as its own paragraph', () => {
    const html = '<h1>Title</h1><p>First paragraph.</p><p>Second paragraph.</p><ul><li>Item one</li><li>Item two</li></ul>'
    expect(paragraphs(analysisPmJsonFromHtml(html))).toEqual([
      'Title',
      'First paragraph.',
      'Second paragraph.',
      'Item one',
      'Item two'
    ])
  })

  it('keeps inline markup and line breaks inside one paragraph and decodes entities', () => {
    const html = '<p>Alpha <strong>bold</strong> &amp; <em>italic</em><br>next line.</p><p>&nbsp;Gamma&nbsp; &lt;tag&gt; &#39;quoted&#39;</p>'
    expect(paragraphs(analysisPmJsonFromHtml(html))).toEqual([
      'Alpha bold & italic next line.',
      'Gamma <tag> \'quoted\''
    ])
  })

  it('ignores comments, script/style content and empty blocks', () => {
    const html = '<!-- note --><style>p { color: red }</style><p>Visible text.</p><p>  </p><script>alert(1)</script><div></div>'
    expect(paragraphs(analysisPmJsonFromHtml(html))).toEqual(['Visible text.'])
  })

  it('handles empty input as an empty document', () => {
    expect(paragraphs(analysisPmJsonFromHtml(''))).toEqual([])
    expect(paragraphs(analysisPmJsonFromHtml(undefined as unknown as string))).toEqual([])
  })
})
