import { cls, isBlank, lineEnd, lineStart, PAIRS, CLOSERS } from './text'

export interface Range {
  from: number
  /** exclusive */
  to: number
  /** inner bracket object spanning whole lines: `d` removes those lines entirely */
  lineInner?: boolean
}

/** iw / aw / iW / aW on the line containing pos. */
export function wordObject(text: string, pos: number, around: boolean, big: boolean, count = 1): Range | null {
  const ls = lineStart(text, pos)
  const le = lineEnd(text, pos)
  if (le === ls) return null
  const kindAt = (i: number) => (isBlank(text[i]) ? -1 : cls(text[i], big))
  const runEnd = (i: number) => {
    const k = kindAt(i)
    while (i < le && kindAt(i) === k) i++
    return i
  }
  let from = pos
  const k0 = kindAt(pos)
  while (from > ls && kindAt(from - 1) === k0) from--
  let to = pos
  for (let n = 0; n < count && to < le; n++) {
    const startedOnBlank = kindAt(to) === -1
    to = runEnd(to)
    if (around) {
      if (startedOnBlank) {
        // "aw" on whitespace: whitespace + following word
        if (to < le) to = runEnd(to)
      } else if (to < le && kindAt(to) === -1) {
        to = runEnd(to)
      } else if (n === 0) {
        // no trailing white space: include leading white space instead
        while (from > ls && isBlank(text[from - 1])) from--
      }
    }
  }
  return { from, to }
}

/** i" a" i' a' i` a` on the current line. */
export function quoteObject(text: string, pos: number, q: string, around: boolean): Range | null {
  const ls = lineStart(text, pos)
  const le = lineEnd(text, pos)
  const quotes: number[] = []
  for (let i = ls; i < le; i++) {
    if (text[i] === q && text[i - 1] !== '\\') quotes.push(i)
  }
  let open = -1
  let close = -1
  const idx = quotes.indexOf(pos)
  if (idx !== -1) {
    // Cursor on a quote: pair it according to its parity on the line.
    if (idx % 2 === 0) {
      open = quotes[idx]
      close = quotes[idx + 1] ?? -1
    } else {
      open = quotes[idx - 1]
      close = quotes[idx]
    }
  } else {
    const before = quotes.filter((i) => i < pos)
    const after = quotes.filter((i) => i > pos)
    if (before.length % 2 === 1 && after.length) {
      open = before[before.length - 1]
      close = after[0]
    } else if (after.length >= 2) {
      open = after[0]
      close = after[1]
    }
  }
  if (open === -1 || close === -1) return null
  if (!around) return { from: open + 1, to: close }
  let from = open
  let to = close + 1
  if (to < le && isBlank(text[to])) {
    while (to < le && isBlank(text[to])) to++
  } else {
    while (from > ls && isBlank(text[from - 1])) from--
  }
  return { from, to }
}

/** i( a( i[ a[ i{ a{ i< a< — may span lines (and blocks). */
export function bracketObject(text: string, pos: number, ch: string, around: boolean, count = 1): Range | null {
  const open = PAIRS[ch] ? ch : CLOSERS[ch]
  const close = PAIRS[open]
  if (!open || !close) return null
  let start = -1
  let from = pos
  for (let n = 0; n < count; n++) {
    // find enclosing opener
    let depth = 0
    let i = from
    if (n === 0 && text[i] === close) i-- // cursor on closer belongs to this pair
    else if (n === 0 && text[i] === open) {
      start = i
      from = i - 1
      continue
    }
    start = -1
    for (; i >= 0; i--) {
      if (text[i] === close) depth++
      else if (text[i] === open) {
        if (depth === 0) {
          start = i
          break
        }
        depth--
      }
    }
    if (start === -1) return null
    from = start - 1
  }
  let depth = 0
  let end = -1
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++
    else if (text[i] === close && --depth === 0) {
      end = i
      break
    }
  }
  if (end === -1) return null
  if (around) return { from: start, to: end + 1 }
  let f = start + 1
  let t = end
  // vim: "i{" on a multi-line block excludes the newline after the opener
  // and the indent before the closer.
  let trimmedStart = false
  let trimmedEnd = false
  if (text[f] === '\n') {
    f++
    trimmedStart = true
  }
  if (t > f) {
    let k = t
    while (k > f && isBlank(text[k - 1])) k--
    if (k > f && text[k - 1] === '\n') {
      t = k - 1
      trimmedEnd = true
    }
  }
  return { from: f, to: Math.max(f, t), lineInner: trimmedStart && trimmedEnd }
}

export function textObject(
  text: string,
  pos: number,
  kind: 'i' | 'a',
  ch: string,
  count: number,
): Range | null {
  const around = kind === 'a'
  switch (ch) {
    case 'w':
      return wordObject(text, pos, around, false, count)
    case 'W':
      return wordObject(text, pos, around, true, count)
    case '"':
    case "'":
    case '`':
      return quoteObject(text, pos, ch, around)
    case '(':
    case ')':
    case 'b':
      return bracketObject(text, pos, '(', around, count)
    case '[':
    case ']':
      return bracketObject(text, pos, '[', around, count)
    case '{':
    case '}':
    case 'B':
      return bracketObject(text, pos, '{', around, count)
    case '<':
    case '>':
      return bracketObject(text, pos, '<', around, count)
    default:
      return null
  }
}
