/** Low-level text helpers and vim motions over a plain string. */

export const isBlank = (c: string | undefined) => c === ' ' || c === '\t'
export const isWs = (c: string | undefined) => c === ' ' || c === '\t' || c === '\n' || c === '\r'

const KEYWORD = /[\p{L}\p{N}_]/u

/** vim character class: 0 = whitespace, 1 = punctuation, 2 = keyword. */
export function cls(c: string | undefined, bigWord = false): number {
  if (c === undefined || isWs(c)) return 0
  if (bigWord) return 1
  return KEYWORD.test(c) ? 2 : 1
}

export function lineStart(text: string, pos: number): number {
  return text.lastIndexOf('\n', pos - 1) + 1
}

/** Position of the newline that ends the line (or text length). */
export function lineEnd(text: string, pos: number): number {
  const i = text.indexOf('\n', pos)
  return i === -1 ? text.length : i
}

/** Last valid normal-mode cursor position on the line containing pos. */
export function lineLastChar(text: string, pos: number): number {
  const s = lineStart(text, pos)
  const e = lineEnd(text, pos)
  return e > s ? e - 1 : s
}

export function firstNonBlank(text: string, pos: number): number {
  const s = lineStart(text, pos)
  const e = lineEnd(text, pos)
  let i = s
  while (i < e && isBlank(text[i])) i++
  if (i === e && e > s) return e - 1
  return i
}

/** Clamp to a valid normal-mode position (never on the newline unless the line is empty). */
export function clampNormal(text: string, pos: number): number {
  pos = Math.max(0, Math.min(pos, text.length))
  const s = lineStart(text, pos)
  const e = lineEnd(text, pos)
  if (pos >= e && e > s) return e - 1
  return pos
}

export function column(text: string, pos: number): number {
  return pos - lineStart(text, pos)
}

/** Is `pos` the start of an empty line? */
export function isEmptyLine(text: string, pos: number): boolean {
  if (pos > text.length) return false
  const atStart = pos === 0 || text[pos - 1] === '\n'
  return atStart && (pos === text.length || text[pos] === '\n')
}

/** Move `count` lines down (negative = up), honouring the desired column. */
export function verticalMove(text: string, pos: number, delta: number, curswant: number): number {
  let s = lineStart(text, pos)
  if (delta > 0) {
    for (let k = 0; k < delta; k++) {
      const e = lineEnd(text, s)
      if (e >= text.length) break
      s = e + 1
    }
  } else {
    for (let k = 0; k < -delta; k++) {
      if (s === 0) break
      s = lineStart(text, s - 1)
    }
  }
  const e = lineEnd(text, s)
  const last = e > s ? e - 1 : s
  if (curswant === Infinity) return last
  return Math.min(s + curswant, last)
}

export function lineIndex(text: string, pos: number): number {
  let n = 0
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) n++
  return n
}

export function lineCount(text: string): number {
  let n = 1
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++
  return n
}

/** Start position of 0-based line `n` (clamped). */
export function lineStartByIndex(text: string, n: number): number {
  let s = 0
  for (let k = 0; k < n; k++) {
    const e = text.indexOf('\n', s)
    if (e === -1) break
    s = e + 1
  }
  return s
}

// ---------------------------------------------------------------- word motions

/** One `w` step. May return text.length. */
export function wordForward(text: string, pos: number, big: boolean): number {
  const n = text.length
  let i = pos
  if (i >= n) return n
  const c0 = cls(text[i], big)
  if (c0 !== 0) {
    while (i < n && cls(text[i], big) === c0) i++
  }
  while (i < n && cls(text[i], big) === 0) {
    if (text[i] === '\n' && isEmptyLine(text, i + 1) && i + 1 !== pos) return i + 1
    i++
  }
  return i
}

/** One `e` step. */
export function wordEnd(text: string, pos: number, big: boolean): number {
  const n = text.length
  let i = pos + 1
  while (i < n && cls(text[i], big) === 0) i++
  if (i >= n) return Math.max(0, n - 1)
  const c = cls(text[i], big)
  while (i + 1 < n && cls(text[i + 1], big) === c) i++
  return i
}

/** One `b` step. */
export function wordBackward(text: string, pos: number, big: boolean): number {
  let i = pos - 1
  if (i < 0) return 0
  while (i > 0 && cls(text[i], big) === 0) {
    if (isEmptyLine(text, i)) return i
    i--
  }
  if (cls(text[i], big) === 0) return i
  const c = cls(text[i], big)
  while (i > 0 && cls(text[i - 1], big) === c) i--
  return i
}

/** One `ge` step. */
export function wordEndBackward(text: string, pos: number, big: boolean): number {
  let i = pos
  const c0 = cls(text[i], big)
  if (c0 !== 0) {
    while (i > 0 && cls(text[i - 1], big) === c0) i--
  }
  i--
  while (i >= 0 && cls(text[i], big) === 0) {
    if (isEmptyLine(text, i)) return i
    i--
  }
  return Math.max(0, i)
}

// ---------------------------------------------------------------- find in line

export type FindKind = 'f' | 'F' | 't' | 'T'

export function findInLine(
  text: string,
  pos: number,
  kind: FindKind,
  ch: string,
  count: number,
  repeat = false,
): number | null {
  const s = lineStart(text, pos)
  const e = lineEnd(text, pos)
  const forward = kind === 'f' || kind === 't'
  const till = kind === 't' || kind === 'T'
  let i = pos
  // Repeating a till motion (`;`) must not get stuck on the adjacent char.
  if (till && repeat) {
    if (forward && text[pos + 1] === ch) i = pos + 1
    if (!forward && text[pos - 1] === ch) i = pos - 1
  }
  for (let k = 0; k < count; k++) {
    if (forward) {
      const j = text.indexOf(ch, i + 1)
      if (j === -1 || j >= e) return null
      i = j
    } else {
      const j = i - 1 < s ? -1 : text.lastIndexOf(ch, i - 1)
      if (j === -1 || j < s) return null
      i = j
    }
  }
  if (till) i = forward ? i - 1 : i + 1
  return i
}

// ---------------------------------------------------------------- brackets

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' }
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' }

/** `%`: jump to the bracket matching the one at/after the cursor on this line. */
export function matchPair(text: string, pos: number): number | null {
  const e = lineEnd(text, pos)
  let i = pos
  while (i < e && !'()[]{}'.includes(text[i])) i++
  if (i >= e) return null
  const c = text[i]
  if (PAIRS[c]) {
    const close = PAIRS[c]
    let depth = 0
    for (let j = i; j < text.length; j++) {
      if (text[j] === c) depth++
      else if (text[j] === close && --depth === 0) return j
    }
  } else {
    const open = CLOSERS[c]
    let depth = 0
    for (let j = i; j >= 0; j--) {
      if (text[j] === c) depth++
      else if (text[j] === open && --depth === 0) return j
    }
  }
  return null
}

export { PAIRS, CLOSERS }
