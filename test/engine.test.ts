import { describe, expect, it } from 'vitest'
import { Doc } from '../src/engine/doc'
import { Engine, Mode } from '../src/engine/vim'

/** Split "dw<Esc>" into tokens. */
function tokens(keys: string): string[] {
  const out: string[] = []
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === '<') {
      const j = keys.indexOf('>', i)
      if (j > i + 1) {
        out.push(keys.slice(i, j + 1))
        i = j
        continue
      }
    }
    out.push(keys[i])
  }
  return out
}

/**
 * Blocks are given with a "|" marking the cursor. Returns a harness that
 * feeds keys and renders the doc back with the cursor marker.
 */
function setup(blocks: string[], levels: number[] = []) {
  let cursor = 0
  const texts = blocks.map((b) => b)
  const joined = texts.join('\n')
  cursor = joined.indexOf('|')
  const clean = texts.map((t) => t.replace('|', ''))
  let doc = new Doc(clean, levels)
  const engine = new Engine()
  let anchor: number | null = null
  const h = {
    engine,
    get doc() {
      return doc
    },
    get mode(): Mode {
      return engine.mode
    },
    keys(keys: string) {
      for (const k of tokens(keys)) {
        if (engine.mode === 'insert') {
          if (k === '<Esc>') {
            cursor = engine.escapeInsert(doc, cursor, null)
          } else {
            const ch = k === '<CR>' ? '\n' : k
            doc.replaceRange(cursor, cursor, ch)
            cursor += ch.length
          }
          continue
        }
        const r = engine.feed(k, doc, cursor, anchor)
        cursor = r.cursor
        anchor = r.anchor
      }
      return h
    },
    /** Insert-mode typing that also records text for dot repeat. */
    typeInsert(text: string) {
      const start = cursor
      doc.replaceRange(cursor, cursor, text)
      cursor += text.length
      cursor = engine.escapeInsert(doc, cursor, doc.text.slice(start, start + text.length))
      return h
    },
    get cursor() {
      return cursor
    },
    get anchor() {
      return anchor
    },
    show(): string[] {
      const t = doc.text
      return (t.slice(0, cursor) + '|' + t.slice(cursor)).split('\n')
    },
    fresh() {
      doc = new Doc(doc.texts)
      return h
    },
  }
  return h
}

describe('motions', () => {
  it('hjkl and curswant', () => {
    const h = setup(['abc|def', 'x', 'longer line'])
    h.keys('j')
    expect(h.show()).toEqual(['abcdef', '|x', 'longer line'])
    h.keys('j')
    expect(h.show()).toEqual(['abcdef', 'x', 'lon|ger line'])
    h.keys('kk')
    expect(h.show()).toEqual(['abc|def', 'x', 'longer line'])
  })

  it('$ keeps end of line across lines', () => {
    const h = setup(['|ab', 'abcdef', 'a'])
    h.keys('$j')
    expect(h.show()).toEqual(['ab', 'abcde|f', 'a'])
    h.keys('j')
    expect(h.show()).toEqual(['ab', 'abcdef', '|a'])
  })

  it('soft newlines inside a block are lines for j/k', () => {
    const h = setup(['a|aa\nbbb', 'ccc'])
    h.keys('j')
    expect(h.show()).toEqual(['aaa', 'b|bb', 'ccc'])
    h.keys('j')
    expect(h.show()).toEqual(['aaa', 'bbb', 'c|cc'])
  })

  it('w b e across blocks', () => {
    const h = setup(['|foo bar', 'baz.qux'])
    h.keys('w')
    expect(h.cursor).toBe(4)
    h.keys('w')
    expect(h.show()).toEqual(['foo bar', '|baz.qux'])
    h.keys('w')
    expect(h.show()).toEqual(['foo bar', 'baz|.qux'])
    h.keys('e')
    expect(h.show()).toEqual(['foo bar', 'baz.qu|x'])
    h.keys('b')
    expect(h.show()).toEqual(['foo bar', 'baz.|qux'])
    h.keys('bb')
    expect(h.show()).toEqual(['foo bar', '|baz.qux'])
    h.keys('b')
    expect(h.show()).toEqual(['foo |bar', 'baz.qux'])
  })

  it('w stops at empty blocks', () => {
    const h = setup(['|foo', '', 'bar'])
    h.keys('w')
    expect(h.show()).toEqual(['foo', '|', 'bar'])
    h.keys('w')
    expect(h.show()).toEqual(['foo', '', '|bar'])
  })

  it('f t ; ,', () => {
    const h = setup(['|a,b,c,d'])
    h.keys('f,')
    expect(h.cursor).toBe(1)
    h.keys(';')
    expect(h.cursor).toBe(3)
    h.keys(',')
    expect(h.cursor).toBe(1)
    h.keys('0t,')
    expect(h.cursor).toBe(0)
    h.keys(';')
    expect(h.cursor).toBe(2)
  })

  it('gg G with counts address blocks', () => {
    const h = setup(['|a', '  b', 'c\nd'])
    h.keys('G')
    expect(h.show()).toEqual(['a', '  b', 'c', '|d'])
    h.keys('2G')
    expect(h.show()).toEqual(['a', '  |b', 'c\nd'.split('\n')[0], 'd'])
    h.keys('gg')
    expect(h.cursor).toBe(0)
  })
})

describe('operators', () => {
  it('dw cw de', () => {
    const h = setup(['|foo bar baz'])
    h.keys('dw')
    expect(h.show()).toEqual(['|bar baz'])
    h.keys('cwxy<Esc>')
    expect(h.show()).toEqual(['x|y baz'])
    h.keys('wde')
    expect(h.show()).toEqual(['xy| '])
  })

  it('dw on last word does not join blocks', () => {
    const h = setup(['foo |bar', 'baz'])
    h.keys('dw')
    expect(h.show()).toEqual(['foo| ', 'baz'])
  })

  it('dd deletes a block (flat) and yanks it', () => {
    const h = setup(['a', 'b|b', 'c'])
    h.keys('dd')
    expect(h.show()).toEqual(['a', '|c'])
    expect(h.engine.register).toEqual({ text: 'bb', linewise: true, lines: ['bb'], starts: [true] })
    expect(h.doc.ops).toEqual([{ t: 'del', i: 1, j: 1 }])
    h.keys('P')
    expect(h.show()).toEqual(['a', '|bb', 'c'])
  })

  it('dd on a soft line deletes only that line', () => {
    const h = setup(['a', 'x\ny|y', 'c'])
    h.keys('dd')
    expect(h.show()).toEqual(['a', 'x', '|c'])
    expect(h.doc.texts).toEqual(['a', 'x', 'c'])
    expect(h.doc.ops).toEqual([{ t: 'set', i: 1, text: 'x' }])
  })

  it('dd on the first line of a multi-line block keeps the block', () => {
    const h = setup(['a', '|x\ny', 'c'])
    h.keys('dd')
    expect(h.doc.texts).toEqual(['a', 'y', 'c'])
    expect(h.doc.ops).toEqual([{ t: 'set', i: 1, text: 'y' }])
  })

  it('2dd across a block boundary removes lines from both blocks', () => {
    const h = setup(['a\n|b', 'c\nd'])
    h.keys('2dd')
    expect(h.doc.texts).toEqual(['a', 'd'])
  })

  it('dd on the last remaining block empties it', () => {
    const h = setup(['ab|c'])
    h.keys('dd')
    expect(h.show()).toEqual(['|'])
    expect(h.doc.texts).toEqual([''])
  })

  it('3dd and dj', () => {
    const h = setup(['|a', 'b', 'c', 'd', 'e'])
    h.keys('dj')
    expect(h.show()).toEqual(['|c', 'd', 'e'])
    h.keys('5dd')
    expect(h.show()).toEqual(['|'])
  })

  it('yy p puts blocks below', () => {
    const h = setup(['|one', 'two'])
    h.keys('yyjp')
    expect(h.show()).toEqual(['one', 'two', '|one'])
    expect(h.doc.ops).toEqual([{ t: 'ins', index: 2, texts: ['one'] }])
  })

  it('charwise yank and paste', () => {
    const h = setup(['|hello world'])
    h.keys('yiw$p')
    expect(h.show()).toEqual(['hello worldhell|o'])
  })

  it('x X D C s', () => {
    const h = setup(['ab|cdef'])
    h.keys('x')
    expect(h.show()).toEqual(['ab|def'])
    h.keys('X')
    expect(h.show()).toEqual(['a|def'])
    h.keys('D')
    expect(h.show()).toEqual(['|a'])
  })

  it('d across blocks merges them', () => {
    const h = setup(['foo b|ar', 'baz qux'])
    h.keys('d2w')
    // `2w` from "ar" lands on "qux"
    expect(h.show()).toEqual(['foo b|qux'])
    expect(h.doc.ops).toEqual([
      { t: 'del', i: 1, j: 1 },
      { t: 'set', i: 0, text: 'foo bqux' },
    ])
  })

  it('J joins the first line of the next block; its other lines follow', () => {
    const h = setup(['|a', 'b\nc', 'd'])
    h.keys('J')
    expect(h.doc.texts).toEqual(['a b\nc', 'd'])
  })

  it('J joins next block', () => {
    const h = setup(['|foo', '   bar', 'baz'])
    h.keys('J')
    expect(h.show()).toEqual(['foo| bar', 'baz'])
    h.keys('gJ')
    expect(h.show()).toEqual(['foo bar|baz'])
  })

  it('o and O create blocks', () => {
    const h = setup(['|a', 'b'])
    h.keys('ohi<Esc>')
    expect(h.show()).toEqual(['a', 'h|i', 'b'])
    h.keys('Oup<Esc>')
    expect(h.show()).toEqual(['a', 'u|p', 'hi', 'b'])
    expect(h.doc.texts).toEqual(['a', 'up', 'hi', 'b'])
  })

  it('r ~ and case operators', () => {
    const h = setup(['|abc def'])
    h.keys('rX')
    expect(h.show()).toEqual(['|Xbc def'])
    h.keys('~')
    expect(h.show()).toEqual(['x|bc def'])
    h.keys('gUiw')
    expect(h.show()).toEqual(['|XBC def'])
    h.keys('guu')
    expect(h.show()).toEqual(['|xbc def'])
  })
})

describe('markdown line model', () => {
  it('o inside a multi-line block opens a soft line, on its last line a new block', () => {
    const h = setup(['|a\nb', 'c'])
    h.keys('ox<Esc>')
    expect(h.doc.texts).toEqual(['a\nx\nb', 'c'])
    h.keys('jo')
    h.keys('y<Esc>')
    expect(h.doc.texts).toEqual(['a\nx\nb', 'y', 'c'])
  })

  it('O on a soft line opens a soft line above', () => {
    const h = setup(['a\n|b'])
    h.keys('Ox<Esc>')
    expect(h.doc.texts).toEqual(['a\nx\nb'])
  })

  it('V works on soft lines', () => {
    const h = setup(['a\n|b\nc', 'd'])
    h.keys('Vd')
    expect(h.doc.texts).toEqual(['a\nc', 'd'])
  })

  it('yy of a soft line pastes as a soft line', () => {
    const h = setup(['a\n|b', 'c'])
    h.keys('yyjp')
    expect(h.doc.texts).toEqual(['a\nb', 'c\nb'])
  })

  it('yy of a block line pastes as a new block', () => {
    const h = setup(['|a', 'c'])
    h.keys('yyjp')
    expect(h.doc.texts).toEqual(['a', 'c', 'a'])
    expect(h.doc.ops).toEqual([{ t: 'ins', index: 2, texts: ['a'] }])
  })

  it('pasting a block in the middle of a block splits it like markdown', () => {
    const h = setup(['|x', 'a\nb'])
    h.keys('yyjp')
    expect(h.doc.texts).toEqual(['x', 'a', 'x\nb'])
  })

  it('G and gg count lines', () => {
    const h = setup(['|a\nb', 'c'])
    h.keys('2G')
    expect(h.show()).toEqual(['a', '|b', 'c'])
  })
})

describe('paragraph motions', () => {
  // levels:  a(1) [a1(2) a2(2)] b(1) [b1(2)] c(1)
  const blocks = ['|a', 'a1', 'a2', 'b', 'b1', 'c']
  const levels = [1, 2, 2, 1, 2, 1]
  it('} and { jump between blocks on the same level', () => {
    const h = setup(blocks, levels)
    h.keys('}')
    expect(h.doc.blockOf(h.cursor)).toBe(3)
    h.keys('}')
    expect(h.doc.blockOf(h.cursor)).toBe(5)
    h.keys('{{')
    expect(h.doc.blockOf(h.cursor)).toBe(0)
  })

  it('} from a child goes to its sibling, then up a level', () => {
    const h = setup(['a', '|a1', 'a2', 'b'], [1, 2, 2, 1])
    h.keys('}')
    expect(h.doc.blockOf(h.cursor)).toBe(2)
    h.keys('}')
    expect(h.doc.blockOf(h.cursor)).toBe(3)
  })

  it('d} deletes the block and its children', () => {
    const h = setup(blocks, levels)
    h.keys('d}')
    expect(h.doc.texts).toEqual(['b', 'b1', 'c'])
  })
})

describe('scroll', () => {
  it('zz zt zb report a scroll request', () => {
    const h = setup(['a|bc'])
    expect(h.engine.feed('z', h.doc, 1, null).status).toBe('pending')
    expect(h.engine.feed('z', h.doc, 1, null).scroll).toBe('center')
    h.engine.feed('z', h.doc, 1, null)
    expect(h.engine.feed('t', h.doc, 1, null).scroll).toBe('top')
    h.engine.feed('z', h.doc, 1, null)
    expect(h.engine.feed('b', h.doc, 1, null).scroll).toBe('bottom')
  })
})

describe('text objects', () => {
  it('ciw diw daw', () => {
    const h = setup(['foo b|ar baz'])
    h.keys('daw')
    expect(h.show()).toEqual(['foo |baz'])
    h.keys('ciwq<Esc>')
    expect(h.show()).toEqual(['foo |q'])
  })

  it('quotes and brackets', () => {
    const h = setup(['say "he|llo" (a [b] c)'])
    h.keys('di"')
    expect(h.show()).toEqual(['say "|" (a [b] c)'])
    h.keys('f[ci(z<Esc>')
    expect(h.show()).toEqual(['say "" (|z)'])
    h.keys('da(')
    // cursor is clamped onto the trailing space, like vim
    expect(h.show()).toEqual(['say ""| '])
  })

  it('brackets across blocks', () => {
    const h = setup(['call(', '  ar|g', ')'])
    h.keys('di(')
    expect(h.doc.texts).toEqual(['call(', ')'])
  })
})

describe('visual', () => {
  it('v selection delete across blocks', () => {
    const h = setup(['ab|cd', 'efgh'])
    h.keys('vjd')
    expect(h.show()).toEqual(['ab|h'])
    expect(h.mode).toBe('normal')
  })

  it('V selects blocks flat and deletes them', () => {
    const h = setup(['a', '|b', 'c', 'd'])
    h.keys('Vjd')
    expect(h.show()).toEqual(['a', '|d'])
  })

  it('V y then p', () => {
    const h = setup(['|a', 'b', 'c'])
    h.keys('VjyGp')
    expect(h.show()).toEqual(['a', 'b', 'c', '|a', 'b'])
  })

  it('o swaps ends, Esc returns to normal', () => {
    const h = setup(['ab|cdef'])
    h.keys('vll')
    expect(h.anchor).toBe(2)
    expect(h.cursor).toBe(4)
    h.keys('o')
    expect(h.cursor).toBe(2)
    expect(h.anchor).toBe(4)
    h.keys('<Esc>')
    expect(h.mode).toBe('normal')
    expect(h.anchor).toBe(null)
  })

  it('viw selects word', () => {
    const h = setup(['foo b|ar baz'])
    h.keys('viw')
    expect(h.anchor).toBe(4)
    expect(h.cursor).toBe(6)
    h.keys('U')
    expect(h.show()).toEqual(['foo |BAR baz'])
  })
})

describe('dot repeat', () => {
  it('repeats dw', () => {
    const h = setup(['|a b c d'])
    h.keys('dw..')
    expect(h.show()).toEqual(['|d'])
  })

  it('repeats change with inserted text', () => {
    const h = setup(['|foo foo foo'])
    h.keys('cw')
    h.typeInsert('bar')
    expect(h.show()).toEqual(['ba|r foo foo'])
    h.keys('w.')
    expect(h.show()).toEqual(['bar ba|r foo'])
  })

  it('repeats dd with count', () => {
    const h = setup(['|a', 'b', 'c', 'd', 'e'])
    h.keys('dd2.')
    expect(h.show()).toEqual(['|d', 'e'])
  })
})

describe('undo request', () => {
  it('u returns a history request', () => {
    const h = setup(['|a'])
    const r = h.engine.feed('u', h.doc, 0, null)
    expect(r.history).toEqual({ kind: 'undo', count: 1 })
  })
})
