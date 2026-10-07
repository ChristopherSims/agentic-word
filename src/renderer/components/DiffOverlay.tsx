import React, { useEffect, useRef, type FC } from 'react'
import { useAppStore } from '../store/app-store'
import type { PendingChange } from '../types'
import { boundedWordDiff } from '../../shared/bounded-diff'

/**
 * Computes a simple word-level diff between two HTML strings.
 * Returns an array of diff segments that can be rendered inline.
 */
function computeHtmlDiff(before: string, after: string): DiffSegment[] {
  const beforeText = stripTags(before)
  const afterText = stripTags(after)

  if (beforeText === afterText) {
    // Check for tag-level changes (formatting)
    if (before !== after) {
      return [{ type: 'replace', removed: before, added: after }]
    }
    return [{ type: 'same', content: afterText }]
  }

  const segments: DiffSegment[] = boundedWordDiff(beforeText, afterText).map((part) => ({
    type: part.type === 'delete' ? 'removed' : part.type === 'add' ? 'added' : 'same',
    content: part.text
  }))

  // Merge adjacent removed+added into replace segments
  const merged: DiffSegment[] = []
  for (let i = 0; i < segments.length; i++) {
    const cur = segments[i]
    const next = segments[i + 1]
    if (cur.type === 'removed' && next?.type === 'added') {
      merged.push({ type: 'replace', removed: cur.content!, added: next.content! })
      i++
    } else {
      merged.push(cur)
    }
  }

  return merged
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
}

interface DiffSegment {
  type: 'same' | 'removed' | 'added' | 'replace'
  content?: string
  removed?: string
  added?: string
}

export const DiffOverlay: FC = () => {
  const { pendingChanges, activePendingChangeId, acceptPendingChange, rejectPendingChange, acceptAllPendingChanges, rejectAllPendingChanges, setActivePendingChange } = useAppStore()
  const activeChange = pendingChanges.find((c) => c.id === activePendingChangeId && c.status === 'pending')
  const pending = pendingChanges.filter((c) => c.status === 'pending')
  const containerRef = useRef<HTMLDivElement>(null)

  if (!activeChange) {
    if (pending.length === 0) return null
    // Auto-select first pending
    setTimeout(() => setActivePendingChange(pending[0].id), 0)
    return null
  }

  const segments = computeHtmlDiff(activeChange.contentBefore, activeChange.contentAfter)
  const hasChanges = segments.some((s) => s.type !== 'same')

  return (
    <div className="diff-overlay" ref={containerRef}>
      <div className="diff-overlay-header">
        <div className="diff-overlay-title">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
          <span>AI Suggestion</span>
          <span className="diff-overlay-count">{pending.indexOf(activeChange) + 1}/{pending.length}</span>
        </div>
        <div className="diff-overlay-actions">
          <button
            className="diff-btn diff-btn-accept"
            onClick={() => acceptPendingChange(activeChange.id)}
            title="Accept change (Enter)"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            Accept
          </button>
          <button
            className="diff-btn diff-btn-reject"
            onClick={() => rejectPendingChange(activeChange.id)}
            title="Reject change (Escape)"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            Reject
          </button>
        </div>
      </div>

      {hasChanges ? (
        <div className="diff-overlay-body">
          {renderDiffDescription(activeChange)}
          <div className="diff-inline-preview">
            {segments.map((seg, i) => {
              switch (seg.type) {
                case 'same':
                  return <span key={i} className="diff-same">{seg.content}</span>
                case 'removed':
                  return (
                    <del key={i} className="diff-removed" aria-label="Removed">
                      <span aria-hidden="true">− </span>{seg.content}
                    </del>
                  )
                case 'added':
                  return (
                    <ins key={i} className="diff-added" aria-label="Added">
                      <span aria-hidden="true">+ </span>{seg.content}
                    </ins>
                  )
                case 'replace':
                  return (
                    <span key={i} className="diff-replace">
                      <del className="diff-removed" aria-label="Removed">
                        <span aria-hidden="true">− </span>{seg.removed}
                      </del>
                      <ins className="diff-added" aria-label="Added">
                        <span aria-hidden="true">+ </span>{seg.added}
                      </ins>
                    </span>
                  )
                default:
                  return null
              }
            })}
          </div>
        </div>
      ) : (
        <div className="diff-overlay-body">
          <div className="diff-no-change">No visible changes in text content (formatting change only)</div>
          <div className="diff-inline-preview" dangerouslySetInnerHTML={{ __html: activeChange.contentAfter }} />
        </div>
      )}

      {pending.length > 1 && (
        <div className="diff-overlay-footer">
          <button className="diff-btn diff-btn-accept-all" onClick={acceptAllPendingChanges}>
            Accept All ({pending.length})
          </button>
          <button className="diff-btn diff-btn-reject-all" onClick={rejectAllPendingChanges}>
            Reject All
          </button>
          <div className="diff-nav">
            <button
              className="diff-btn diff-btn-nav"
              disabled={pending.indexOf(activeChange) === 0}
              onClick={() => {
                const idx = pending.indexOf(activeChange)
                if (idx > 0) setActivePendingChange(pending[idx - 1].id)
              }}
            >← Prev</button>
            <button
              className="diff-btn diff-btn-nav"
              disabled={pending.indexOf(activeChange) === pending.length - 1}
              onClick={() => {
                const idx = pending.indexOf(activeChange)
                if (idx < pending.length - 1) setActivePendingChange(pending[idx + 1].id)
              }}
            >Next →</button>
          </div>
        </div>
      )}
    </div>
  )
}

function renderDiffDescription(change: PendingChange): React.ReactNode {
  const desc = change.description
  return (
    <div className="diff-description">
      <span>{desc}</span>
      <span className="diff-legend" aria-hidden="true">
        <span className="diff-legend-removed">− Removed</span>
        <span className="diff-legend-added">+ Added</span>
      </span>
    </div>
  )
}
