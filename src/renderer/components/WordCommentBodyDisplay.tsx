import { Fragment, memo, type CSSProperties } from 'react'
import {
  flattenWordCommentBody, isWordCommentBody, type WordCommentBody
} from '../../shared/ooxml-comment-body'

/** Source wrapper attributes are never forwarded to the application DOM. */
export const WordCommentBodyDisplay = memo(function WordCommentBodyDisplay({
  body, text
}: { body?: WordCommentBody | null; text: string }) {
  if (!body || !isWordCommentBody(body) || flattenWordCommentBody(body) !== text) {
    return <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</span>
  }
  return <span data-testid="word-comment-body-display" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
    {body.paragraphs.map((paragraph, paragraphIndex) => <span key={paragraphIndex} style={{
      display: 'block',
      ...(paragraph.alignment ? { textAlign: paragraph.alignment === 'both' ? 'justify' : paragraph.alignment } : {})
    }}>
      {paragraph.inlines.length ? paragraph.inlines.map((inline, index) => {
        if (inline.kind === 'break') return <br key={index} />
        if (inline.kind === 'tab') return <Fragment key={index}>{'\t'}</Fragment>
        const decoration = [inline.underline && 'underline', inline.strike && 'line-through'].filter(Boolean).join(' ')
        const style: CSSProperties = {
          fontWeight: inline.bold ? 700 : 400,
          fontStyle: inline.italic ? 'italic' : 'normal',
          textDecoration: decoration || 'none',
          ...(inline.color ? { color: `#${inline.color}` } : {}),
          ...(inline.fontSize != null ? { fontSize: `${inline.fontSize / 2}pt` } : {})
        }
        return <span key={index} style={style}>{inline.text}</span>
      }) : <br />}
    </span>)}
  </span>
})
