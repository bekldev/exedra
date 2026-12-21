import { type ReactNode, memo } from 'react'
import { type Inline, parseMessage } from '../lib/format.ts'

/** Invitations to this server open in the app that is already running. */
function isInvite(href: string): boolean {
  const url = new URL(href)
  return url.origin === location.origin && url.hash.startsWith('#/invite/')
}

function render(parts: Inline[], me: string): ReactNode[] {
  return parts.map((part, i) => {
    switch (part.type) {
      case 'text':
        return part.text
      case 'mention':
        return (
          <span key={i} className={part.memberId === me ? 'mention me' : 'mention'}>
            @{part.name}
          </span>
        )
      case 'code':
        return <code key={i}>{part.text}</code>
      case 'bold':
        return <strong key={i}>{render(part.children, me)}</strong>
      case 'italic':
        return <em key={i}>{render(part.children, me)}</em>
      case 'link':
        return (
          <a
            key={i}
            href={part.href}
            {...(isInvite(part.href) ? {} : { target: '_blank', rel: 'noopener noreferrer' })}
          >
            {part.text}
          </a>
        )
    }
  })
}

/** The text of a message with links, mentions, bold, italic and code. */
export const MessageText = memo(function MessageText({
  body,
  mentions,
  me,
  nameOf,
}: {
  body: string
  mentions: string[]
  me: string
  nameOf: (memberId: string) => string
}) {
  const named = mentions.map((memberId) => ({ memberId, name: nameOf(memberId) }))
  return parseMessage(body, named).map((block, i) =>
    block.type === 'codeblock' ? (
      <pre key={i} className="msg-code" tabIndex={0}>
        <code>{block.text}</code>
      </pre>
    ) : (
      <p key={i} className="msg-text">
        {render(block.children, me)}
      </p>
    ),
  )
})
