/*
 * Turns the plain text of a message into a small tree that React renders as text. Nothing here
 * produces HTML, so a message can never bring markup of its own.
 */

import { MENTION_MARK } from '@exedra/protocol'

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'mention'; memberId: string; name: string }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; href: string }
  | { type: 'bold' | 'italic'; children: Inline[] }

export type Block = { type: 'paragraph'; children: Inline[] } | { type: 'codeblock'; text: string }

const MAX_DEPTH = 4

const FENCE = /```(?:[\w+#.-]{1,20}(?=\n))?\n?([\s\S]*?)```/g

/**
 * Code, link, bold and italic, in this order. A marker only counts with text right next to it,
 * so `2 * 3 * 4` stays as it is. Single markers inside a word, as in file_name_1, do not count.
 */
const INLINE = new RegExp(
  [
    '`([^`\\n]+)`',
    '(?<![\\p{L}\\p{N}])((?:https?://|www\\.)[^\\s<>"`\\ufffc]+)',
    '\\*\\*(?=[^\\s*])([^\\n]*?[^\\s])\\*\\*',
    '(?<![\\p{L}\\p{N}*])\\*(?=[^\\s*])([^\\n]*?[^\\s*])\\*(?![\\p{L}\\p{N}*])',
    '(?<![\\p{L}\\p{N}_])_(?=[^\\s_])([^\\n]*?[^\\s_])_(?![\\p{L}\\p{N}_])',
  ].join('|'),
  'giu',
)

/** Leaves out punctuation that belongs to the sentence, but keeps brackets that are balanced. */
function trimUrl(raw: string): string {
  let url = raw
  for (;;) {
    const last = url.at(-1) ?? ''
    if (/[.,;:!?'*_~…“”‘’»«]/.test(last)) {
      url = url.slice(0, -1)
      continue
    }
    const open = { ')': '(', ']': '[', '}': '{' }[last]
    if (!open || url.split(open).length >= url.split(last).length) return url
    url = url.slice(0, -1)
  }
}

/** Only web addresses become links, and what is shown is where they lead. */
function parseLink(text: string): Inline | null {
  let url: URL
  try {
    url = new URL(/^www\./i.test(text) ? `https://${text}` : text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  // https://bank.example@evil.example leads to evil.example.
  if (url.username || url.password || !/[^.]/.test(url.hostname)) return null
  // Letters of other scripts can imitate a known name; the encoded form gives them away.
  const authority = text.replace(/^https?:\/\//i, '').split(/[/?#\\]/)[0]!
  const plain = /^[\x21-\x7e]+$/.test(authority) && !text.includes('\\')
  return { type: 'link', text: plain ? text : url.href, href: url.href }
}

function parseInline(text: string, depth: number): Inline[] {
  const out: Inline[] = []
  let from = 0
  const push = (part: Inline, start: number, end: number) => {
    if (start > from) out.push({ type: 'text', text: text.slice(from, start) })
    out.push(part)
    from = end
  }
  const pattern = new RegExp(INLINE)
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const [whole, code, rawUrl, bold, star, underscore] = m
    const end = m.index + whole.length
    if (code !== undefined) {
      push({ type: 'code', text: code }, m.index, end)
    } else if (rawUrl !== undefined) {
      const url = trimUrl(rawUrl)
      const link = parseLink(url)
      if (link) {
        push(link, m.index, m.index + url.length)
        pattern.lastIndex = from
      }
    } else {
      const inner = bold ?? star ?? underscore ?? ''
      const children: Inline[] =
        depth < MAX_DEPTH ? parseInline(inner, depth + 1) : [{ type: 'text', text: inner }]
      push({ type: bold === undefined ? 'italic' : 'bold', children }, m.index, end)
    }
  }
  if (from < text.length) out.push({ type: 'text', text: text.slice(from) })
  return out
}

export interface Mention {
  memberId: string
  name: string
}

/** Puts the mentions in place of their marks, which are still in reading order here. */
function insertMentions(blocks: Block[], mentions: Mention[]): Block[] {
  const rest = [...mentions]
  const inText = (text: string) =>
    text.replaceAll(MENTION_MARK, () => {
      const mention = rest.shift()
      return mention ? `@${mention.name}` : ''
    })
  const inline = (parts: Inline[]): Inline[] =>
    parts.flatMap((part): Inline[] => {
      if (part.type === 'bold' || part.type === 'italic') {
        return [{ ...part, children: inline(part.children) }]
      }
      if (part.type === 'code') return [{ ...part, text: inText(part.text) }]
      if (part.type !== 'text') return [part]
      return part.text.split(MENTION_MARK).flatMap((text, i): Inline[] => {
        const mention = i > 0 ? rest.shift() : undefined
        return [
          ...(mention ? [{ type: 'mention' as const, ...mention }] : []),
          ...(text ? [{ type: 'text' as const, text }] : []),
        ]
      })
    })
  return blocks.map((block) =>
    block.type === 'codeblock'
      ? { ...block, text: inText(block.text) }
      : { ...block, children: inline(block.children) },
  )
}

export function parseMessage(body: string, mentions: Mention[] = []): Block[] {
  const blocks: Block[] = []
  const paragraph = (text: string) => {
    if (text.trim()) blocks.push({ type: 'paragraph', children: parseInline(text, 0) })
  }
  let from = 0
  for (const m of body.matchAll(FENCE)) {
    const code = m[1]!.replace(/\n$/, '')
    if (!code.trim()) continue
    paragraph(body.slice(from, m.index).replace(/\n$/, ''))
    blocks.push({ type: 'codeblock', text: code })
    from = m.index + m[0].length
    if (body[from] === '\n') from++
  }
  paragraph(body.slice(from))
  return insertMentions(blocks, mentions)
}

/** Whether the end of the text lies in a code block that is still open. */
export function inCodeBlock(text: string): boolean {
  return text.split('```').length % 2 === 0
}

/** Puts a marker around the selected text, or takes it away again. */
export function toggleMarker(
  text: string,
  start: number,
  end: number,
  marker: '**' | '*',
): { start: number; end: number; insert: string; select: [number, number] } {
  const size = marker.length
  const selected = text.slice(start, end)
  const before = /\**$/.exec(text.slice(0, start))![0].length
  const after = /^\**/.exec(text.slice(end))![0].length
  // Three stars are bold and italic at once.
  const has = (n: number) => (size === 1 ? n % 2 === 1 : n >= 2)
  if (has(before) && has(after)) {
    return {
      start: start - size,
      end: end + size,
      insert: selected,
      select: [start - size, end - size],
    }
  }
  return {
    start,
    end,
    insert: marker + selected + marker,
    select: [start + size, end + size],
  }
}
