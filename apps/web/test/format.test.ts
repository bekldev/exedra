import { describe, expect, it } from 'vitest'
import { type Inline, inCodeBlock, parseMessage, toggleMarker } from '../src/lib/format.ts'

/** A short notation for the result: tags in brackets, links with their target. */
const show = (parts: Inline[]): string =>
  parts
    .map((p) => {
      if (p.type === 'text') return p.text
      if (p.type === 'code') return `[code ${p.text}]`
      if (p.type === 'link') return p.text === p.href ? `[${p.href}]` : `[${p.text} -> ${p.href}]`
      return `[${p.type} ${show(p.children)}]`
    })
    .join('')
const inline = (text: string) => {
  const blocks = parseMessage(text)
  expect(blocks).toHaveLength(1)
  return blocks[0]!.type === 'paragraph' ? show(blocks[0].children) : 'code block'
}

describe('message formatting', () => {
  it('knows bold, italic and code', () => {
    expect(inline('das ist **sehr wichtig**!')).toBe('das ist [bold sehr wichtig]!')
    expect(inline('*eins* und _zwei_')).toBe('[italic eins] und [italic zwei]')
    expect(inline('**fett und *beides* hier**')).toBe('[bold fett und [italic beides] hier]')
    expect(inline('Haupt**wort**e')).toBe('Haupt[bold wort]e')
    expect(inline('nutze `a ** b ** c`')).toBe('nutze [code a ** b ** c]')
  })

  it('leaves ordinary text alone', () => {
    for (const text of [
      '2 * 3 * 4 = 24',
      'mein_datei_name.txt',
      'a*b*c',
      '** nichts **',
      '*offen',
      '*eine\nzweite*',
      '****',
      '`',
      '<b>kein HTML</b>',
      'xhttps://example.org',
      'https://',
      'javascript:alert(1)',
    ]) {
      expect(inline(text)).toBe(text)
    }
  })

  it('finds links without the punctuation around them', () => {
    expect(inline('Siehe https://example.org/a_b_c?x=1#y.')).toBe(
      'Siehe [https://example.org/a_b_c?x=1#y].',
    )
    expect(inline('(https://example.org/wiki/Foo_(bar))')).toBe(
      '([https://example.org/wiki/Foo_(bar)])',
    )
    expect(inline('**https://example.org/**')).toBe('[bold [https://example.org/]]')
    expect(inline('www.example.org, ja')).toBe('[www.example.org -> https://www.example.org/], ja')
    expect(inline('https://a.example/ https://b.example/')).toBe(
      '[https://a.example/] [https://b.example/]',
    )
  })

  it('does not hide where a link leads', () => {
    expect(inline('https://bank.example@evil.example/')).toBe('https://bank.example@evil.example/')
    // The first letter is a Cyrillic one.
    expect(inline('https://\u0430pple.com/x')).toBe('[https://xn--pple-43d.com/x]')
  })

  it('separates code blocks and keeps their content as it is', () => {
    expect(parseMessage('Vorher\n```ts\nconst a = **1**\n\n  b()\n```\nNachher')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'Vorher' }] },
      { type: 'codeblock', text: 'const a = **1**\n\n  b()' },
      { type: 'paragraph', children: [{ type: 'text', text: 'Nachher' }] },
    ])
    expect(parseMessage('```kurz```')).toEqual([{ type: 'codeblock', text: 'kurz' }])
    expect(inline('``````')).toBe('``````')
    expect(inline('```offen')).toBe('```offen')
    expect(inCodeBlock('a ```\nb')).toBe(true)
    expect(inCodeBlock('a ```b``` c')).toBe(false)
  })

  it('stays fast with hostile input', () => {
    const start = performance.now()
    for (const part of ['*a ', '**a ', '_a ', '`', '```', '[', 'www.', 'https://a)', '*_']) {
      parseMessage(part.repeat(4000 / part.length))
    }
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('adds and removes markers', () => {
    const apply = (text: string, start: number, end: number, marker: '**' | '*') => {
      const c = toggleMarker(text, start, end, marker)
      const result = text.slice(0, c.start) + c.insert + text.slice(c.end)
      return [result, result.slice(...c.select)]
    }
    expect(apply('ein Wort', 4, 8, '**')).toEqual(['ein **Wort**', 'Wort'])
    expect(apply('ein **Wort**', 6, 10, '**')).toEqual(['ein Wort', 'Wort'])
    expect(apply('ein **Wort**', 6, 10, '*')).toEqual(['ein ***Wort***', 'Wort'])
    expect(apply('***Wort***', 3, 7, '*')).toEqual(['**Wort**', 'Wort'])
    expect(apply('', 0, 0, '*')).toEqual(['**', ''])
  })
})
