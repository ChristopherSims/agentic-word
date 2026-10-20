/**
 * Hover/focus bubble for a native comment highlight. Rendered as an overlay
 * outside the editable document; it never touches the model and reads no
 * privileged IPC — the comment data comes from the editor's own projection.
 */
import React from 'react'
import type { WordComment } from '../../shared/ooxml-annotations'
import { WordCommentBodyDisplay } from './WordCommentBodyDisplay'

export function NativeCommentBubble({ comment, anchorRect, active, onOpen, onClose }: {
  comment: WordComment
  /** DOM rect of the hovered/focused highlight (viewport coordinates). */
  anchorRect: { top: number; left: number; bottom: number; right: number } | null
  /** True when shown because of keyboard focus/selection (not just hover). */
  active: boolean
  onOpen: (commentId: string) => void
  onClose: () => void
}) {
  const style: React.CSSProperties = anchorRect
    ? {
        position: 'fixed',
        top: Math.max(8, anchorRect.top - 8),
        left: Math.min(Math.max(8, anchorRect.left), typeof window !== 'undefined' ? window.innerWidth - 280 : anchorRect.left),
        transform: 'translateY(-100%)'
      }
    : { position: 'fixed', top: 8, right: 8 }
  return (
    <div
      className={`native-comment-bubble${active ? ' is-active' : ''}`}
      data-testid="native-comment-bubble"
      data-comment-id={comment.id}
      role="tooltip"
      style={style}
    >
      <div className="native-comment-bubble-header">
        <span className="native-comment-bubble-author">{comment.author ?? 'Unknown author'}</span>
        {comment.status === 'resolved' && <span className="native-comment-card-status">Resolved</span>}
      </div>
      <div className="native-comment-bubble-text">
        <WordCommentBodyDisplay body={comment.body} text={comment.text} />
      </div>
      {!comment.editableBody && <div className="native-comment-card-note">Preserved source body.</div>}
      <div className="native-comment-bubble-actions">
        <button type="button" data-testid="native-comment-bubble-open" onClick={() => onOpen(comment.id)}>
          Open in comments
        </button>
        <button type="button" aria-label="Dismiss comment bubble" onClick={onClose}>×</button>
      </div>
    </div>
  )
}
