import { Doc, LineItem } from './doc'
import { Cmd, Motion, parseNormal, parseVisual } from './parser'
import {
  clampNormal,
  cls,
  column,
  findInLine,
  FindKind,
  firstNonBlank,
  isBlank,
  lineEnd,
  lineLastChar,
  lineStart,
  matchPair,
  verticalMove,
  wordBackward,
  wordEnd,
  wordEndBackward,
  wordForward,
} from './text'
import { Range, textObject } from './textobj'

export type Mode = 'normal' | 'insert' | 'visual' | 'vline'

export interface Register {
  text: string
  linewise: boolean
  /** linewise registers: the lines, and whether each one started a block */
  lines: string[]
  starts: boolean[]
}

export function registerClipText(r: Register): string {
  return r.linewise ? r.lines.join('\n') : r.text
}

export type ScrollKind = 'center' | 'top' | 'bottom'

export interface FeedResult {
  status: 'pending' | 'done' | 'invalid'
  cursor: number
  anchor: number | null
  mode: Mode
  /** Text that was yanked/deleted and should go to the clipboard. */
  yank?: Register
  history?: { kind: 'undo' | 'redo'; count: number }
  /** A change command switched to insert mode (start recording for dot repeat). */
  enteredInsert?: boolean
  scroll?: ScrollKind
}

type MotionType = 'exclusive' | 'inclusive' | 'linewise'
interface MotionResult {
  pos: number
  type: MotionType
  /** explicit line range for operators (paragraph motions) */
  lines?: [number, number]
}

interface Ctx {
  doc: Doc
  cursor: number
  anchor: number | null
  mode: Mode
  yank?: Register
  history?: { kind: 'undo' | 'redo'; count: number }
  enteredInsert?: boolean
  scroll?: ScrollKind
  /** set by vertical motions so curswant is kept */
  keepCurswant?: boolean
}

const VERTICAL = new Set(['j', 'k', '<Up>', '<Down>', 'gj', 'gk'])

const CHANGE_ACTIONS = new Set([
  'x', 'X', 'D', 'C', 's', 'S', 'p', 'P', 'J', 'gJ', 'r', '~', 'i', 'a', 'I', 'A', 'gI', 'o', 'O', '<Del>',
])

const SCROLL: Record<string, ScrollKind> = {
  zz: 'center', 'z.': 'center', zt: 'top', 'z<CR>': 'top', zb: 'bottom', 'z-': 'bottom',
}

export class Engine {
  mode: Mode = 'normal'
  curswant = 0
  pending: string[] = []
  register: Register | null = null
  /** Clipboard contents, provided by the host right before a paste. */
  clipboard: string | null = null
  lastFind: { kind: FindKind; ch: string } | null = null
  lastChange: { cmd: Cmd; insertText: string } | null = null
  private awaitingInsert: Cmd | null = null
  private lastCursor = -1

  /** The pending keys, for display in the status line. */
  get pendingText(): string {
    return this.pending.join('')
  }

  reset() {
    this.pending = []
  }

  /** Escape from insert mode: cursor moves one left (vim behaviour). */
  escapeInsert(doc: Doc, cursor: number, insertedText: string | null): number {
    this.mode = 'normal'
    if (this.awaitingInsert) {
      this.lastChange = { cmd: this.awaitingInsert, insertText: insertedText ?? '' }
      this.awaitingInsert = null
    }
    const text = doc.text
    const s = lineStart(text, cursor)
    const pos = clampNormal(text, cursor > s ? cursor - 1 : cursor)
    this.curswant = column(text, pos)
    this.lastCursor = pos
    return pos
  }

  setMode(mode: Mode) {
    this.mode = mode
    this.pending = []
    if (mode !== 'insert') this.awaitingInsert = null
  }

  feed(key: string, doc: Doc, cursor: number, anchor: number | null): FeedResult {
    // The cursor moved outside the engine (mouse click, typing): forget curswant.
    if (cursor !== this.lastCursor) this.curswant = column(doc.text, cursor)
    const r = this.feedInner(key, doc, cursor, anchor)
    this.lastCursor = r.cursor
    return r
  }

  private feedInner(key: string, doc: Doc, cursor: number, anchor: number | null): FeedResult {
    this.pending.push(key)
    const visual = this.mode === 'visual' || this.mode === 'vline'
    const parsed = visual ? parseVisual(this.pending) : parseNormal(this.pending)
    const base = { cursor, anchor, mode: this.mode }
    if (parsed.status === 'pending') return { status: 'pending', ...base }
    this.pending = []
    if (parsed.status === 'invalid') return { status: 'invalid', ...base }

    const ctx: Ctx = { doc, cursor, anchor, mode: this.mode }
    const ok = visual ? this.execVisual(ctx, parsed.cmd) : this.execNormal(ctx, parsed.cmd, false)
    this.mode = ctx.mode
    if (ctx.mode !== 'insert') ctx.cursor = clampNormal(doc.text, ctx.cursor)
    if (!ctx.keepCurswant && ctx.mode !== 'insert') this.curswant = column(doc.text, ctx.cursor)
    if (ctx.yank) this.register = ctx.yank
    return {
      status: ok ? 'done' : 'invalid',
      cursor: ctx.cursor,
      anchor: ctx.mode === 'visual' || ctx.mode === 'vline' ? ctx.anchor : null,
      mode: ctx.mode,
      yank: ctx.yank,
      history: ctx.history,
      enteredInsert: ctx.enteredInsert,
      scroll: ctx.scroll,
    }
  }

  // ------------------------------------------------------------------ motions

  private motion(ctx: Ctx, m: Motion, count: number, op?: string): MotionResult | null {
    const doc = ctx.doc
    const text = doc.text
    const pos = ctx.cursor
    const n = Math.max(1, count)
    switch (m.key) {
      case 'h':
      case '<Left>':
      case '<BS>': {
        const s = lineStart(text, pos)
        if (pos === s && !op) return null
        return { pos: Math.max(s, pos - n), type: 'exclusive' }
      }
      case 'l':
      case '<Right>':
      case '<Space>': {
        const limit = op ? lineEnd(text, pos) : lineLastChar(text, pos)
        if (pos >= limit && !op) return null
        return { pos: Math.min(limit, pos + n), type: 'exclusive' }
      }
      case 'j':
      case '<Down>':
      case 'gj':
      case '+':
      case '<CR>':
      case 'k':
      case '<Up>':
      case 'gk':
      case '-': {
        const down = ['j', '<Down>', 'gj', '+', '<CR>'].includes(m.key)
        const p = verticalMove(text, pos, down ? n : -n, this.curswant)
        if (lineStart(text, p) === lineStart(text, pos)) return null
        if (m.key === '+' || m.key === '<CR>' || m.key === '-') return { pos: firstNonBlank(text, p), type: 'linewise' }
        ctx.keepCurswant = true
        return { pos: p, type: 'linewise' }
      }
      case '_': {
        const p = verticalMove(text, pos, n - 1, 0)
        return { pos: firstNonBlank(text, p), type: 'linewise' }
      }
      case '0':
      case '<Home>':
      case 'g0':
        return { pos: lineStart(text, pos), type: 'exclusive' }
      case '^':
      case 'g^':
        return { pos: firstNonBlank(text, pos), type: 'exclusive' }
      case '$':
      case '<End>':
      case 'g$': {
        const p = verticalMove(text, pos, n - 1, 0)
        this.curswant = Infinity
        ctx.keepCurswant = true
        return { pos: lineLastChar(text, p), type: 'inclusive' }
      }
      case 'g_': {
        const p = verticalMove(text, pos, n - 1, 0)
        let e = lineEnd(text, p) - 1
        const s = lineStart(text, p)
        while (e > s && isBlank(text[e])) e--
        return { pos: Math.max(s, e), type: 'inclusive' }
      }
      case '|': {
        const s = lineStart(text, pos)
        return { pos: Math.min(s + n - 1, lineLastChar(text, pos)), type: 'exclusive' }
      }
      case 'w':
      case 'W': {
        const big = m.key === 'W'
        if (op === 'c' && cls(text[pos]) !== 0) {
          // "cw" behaves like "ce" when on a non-blank
          let e = pos
          for (let k = 0; k < n; k++) {
            const atEnd = k === 0 && cls(text[e + 1], big) !== cls(text[e], big)
            e = atEnd ? e : wordEnd(text, e, big)
          }
          return { pos: e, type: 'inclusive' }
        }
        let p = pos
        for (let k = 0; k < n; k++) {
          const next = wordForward(text, p, big)
          if (op && k === n - 1) {
            // `dw` on the last word of a line stops at the end of that line
            const e = lineEnd(text, p)
            p = next > e && e > p ? e : next
          } else {
            p = next
          }
        }
        return { pos: p, type: 'exclusive' }
      }
      case 'b':
      case 'B': {
        let p = pos
        for (let k = 0; k < n; k++) p = wordBackward(text, p, m.key === 'B')
        return { pos: p, type: 'exclusive' }
      }
      case 'e':
      case 'E': {
        let p = pos
        for (let k = 0; k < n; k++) p = wordEnd(text, p, m.key === 'E')
        return { pos: p, type: 'inclusive' }
      }
      case 'ge':
      case 'gE': {
        let p = pos
        for (let k = 0; k < n; k++) p = wordEndBackward(text, p, m.key === 'gE')
        return { pos: p, type: 'inclusive' }
      }
      case 'f':
      case 'F':
      case 't':
      case 'T': {
        const kind = m.key as FindKind
        this.lastFind = { kind, ch: m.arg! }
        const p = findInLine(text, pos, kind, m.arg!, n)
        if (p === null) return null
        return { pos: p, type: kind === 'f' || kind === 't' ? 'inclusive' : 'exclusive' }
      }
      case ';':
      case ',': {
        if (!this.lastFind) return null
        const rev: Record<FindKind, FindKind> = { f: 'F', F: 'f', t: 'T', T: 't' }
        const kind = m.key === ';' ? this.lastFind.kind : rev[this.lastFind.kind]
        const p = findInLine(text, pos, kind, this.lastFind.ch, n, true)
        if (p === null) return null
        return { pos: p, type: kind === 'f' || kind === 't' ? 'inclusive' : 'exclusive' }
      }
      case 'G': {
        const li = count ? Math.min(count, doc.lineCount) - 1 : doc.lineCount - 1
        return { pos: firstNonBlank(text, doc.lineStartPos(li)), type: 'linewise' }
      }
      case 'gg': {
        const li = count ? Math.min(count, doc.lineCount) - 1 : 0
        return { pos: firstNonBlank(text, doc.lineStartPos(li)), type: 'linewise' }
      }
      case '%': {
        const p = matchPair(text, pos)
        if (p === null) return null
        return { pos: p, type: 'inclusive' }
      }
      case '}':
      case '{':
        return this.paragraph(ctx, m.key === '}', n, !!op)
    }
    return null
  }

  /**
   * `}` / `{`: jump to the next / previous block on the same outline level
   * (skipping children). If there is none, go to the next block on a higher
   * level; at the ends of the buffer, go to the first/last line.
   */
  private paragraph(ctx: Ctx, forward: boolean, n: number, op: boolean): MotionResult | null {
    const doc = ctx.doc
    const text = doc.text
    const pos = ctx.cursor
    const curLine = doc.lineOf(pos)
    let b = doc.blockOf(pos)
    let hitEnd = false
    for (let k = 0; k < n; k++) {
      const lvl = doc.level(b)
      let t = -1
      if (forward) {
        for (let x = b + 1; x < doc.blockCount; x++) if (doc.level(x) <= lvl) { t = x; break }
      } else {
        for (let x = b - 1; x >= 0; x--) if (doc.level(x) <= lvl) { t = x; break }
      }
      if (t === -1) {
        hitEnd = true
        break
      }
      b = t
    }
    let target: number
    if (hitEnd && forward) target = lineLastChar(text, text.length)
    else if (hitEnd && b === doc.blockOf(pos)) target = 0
    else target = doc.blockStart(b)
    if (target === pos && !op) return null
    if (!op) return { pos: target, type: 'exclusive' }
    const tl = doc.lineOf(target)
    const lines: [number, number] = forward
      ? [curLine, hitEnd ? tl : tl - 1]
      : [tl, curLine - 1]
    if (lines[1] < lines[0]) return null
    return { pos: target, type: 'linewise', lines }
  }

  // ------------------------------------------------------------------ registers

  private yankChars(ctx: Ctx, from: number, to: number) {
    const text = ctx.doc.text.slice(from, to)
    ctx.yank = { text, linewise: false, lines: [text], starts: [false] }
  }

  private yankLines(ctx: Ctx, li: number, lj: number) {
    const lines: string[] = []
    const starts: boolean[] = []
    for (let k = li; k <= lj; k++) {
      lines.push(ctx.doc.lineText(k))
      starts.push(ctx.doc.isBlockStart(k))
    }
    ctx.yank = { text: lines.join('\n'), linewise: true, lines, starts }
  }

  private resolveRegister(): Register | null {
    const clip = this.clipboard
    const reg = this.register
    if (reg && (clip === null || clip === '' || clip === registerClipText(reg))) return reg
    if (clip !== null && clip !== '') return { text: clip, linewise: false, lines: [clip], starts: [false] }
    return reg
  }

  // ------------------------------------------------------------------ operators

  /** Charwise range for an operator from a motion result. */
  private motionRange(ctx: Ctx, mr: MotionResult): Range {
    const text = ctx.doc.text
    const from = Math.min(ctx.cursor, mr.pos)
    let to = Math.max(ctx.cursor, mr.pos)
    if (mr.type === 'inclusive') {
      const le = lineEnd(text, to)
      to = to < le ? to + 1 : to
    } else if (to > from && lineStart(text, to) === to && lineStart(text, from) !== lineStart(text, to)) {
      // exclusive motion ending in column 0: exclude the line break (`:h o_v`)
      to = to - 1
    }
    return { from, to }
  }

  private applyCharOp(ctx: Ctx, op: string, r: Range): boolean {
    const doc = ctx.doc
    const slice = doc.text.slice(r.from, r.to)
    switch (op) {
      case 'd':
        this.yankChars(ctx, r.from, r.to)
        doc.replaceRange(r.from, r.to, '')
        ctx.cursor = r.from
        return true
      case 'c':
        this.yankChars(ctx, r.from, r.to)
        doc.replaceRange(r.from, r.to, '')
        ctx.cursor = r.from
        this.enterInsert(ctx)
        return true
      case 'y':
        this.yankChars(ctx, r.from, r.to)
        ctx.cursor = r.from
        return true
      case 'g~':
      case 'gu':
      case 'gU':
        doc.replaceRange(r.from, r.to, caseOp(op, slice))
        ctx.cursor = r.from
        return true
    }
    return false
  }

  /** Linewise operator on lines li..lj. */
  private applyLineOp(ctx: Ctx, op: string, li: number, lj: number, cursorAfterYank?: number): boolean {
    const doc = ctx.doc
    lj = Math.min(lj, doc.lineCount - 1)
    switch (op) {
      case 'd': {
        this.yankLines(ctx, li, lj)
        doc.deleteLines(li, lj)
        const l = Math.min(li, doc.lineCount - 1)
        ctx.cursor = firstNonBlank(doc.text, doc.lineStartPos(l))
        return true
      }
      case 'c': {
        this.yankLines(ctx, li, lj)
        if (lj > li) doc.deleteLines(li + 1, lj)
        const indent = /^[ \t]*/.exec(doc.lineText(li))![0]
        doc.setLine(li, indent)
        ctx.cursor = doc.lineStartPos(li) + indent.length
        this.enterInsert(ctx)
        return true
      }
      case 'y':
        this.yankLines(ctx, li, lj)
        if (cursorAfterYank !== undefined) ctx.cursor = cursorAfterYank
        return true
      case 'g~':
      case 'gu':
      case 'gU':
        for (let l = li; l <= lj; l++) doc.setLine(l, caseOp(op, doc.lineText(l)))
        ctx.cursor = firstNonBlank(doc.text, doc.lineStartPos(li))
        return true
    }
    return false
  }

  private enterInsert(ctx: Ctx) {
    ctx.mode = 'insert'
    ctx.enteredInsert = true
  }

  private join(ctx: Ctx, fromLineStart: number, lines: number, spaces: boolean): boolean {
    const doc = ctx.doc
    let pos = fromLineStart
    let joined = false
    for (let k = 0; k < lines - 1; k++) {
      const text = doc.text
      const e = lineEnd(text, pos)
      if (e >= text.length) break
      let k2 = e + 1
      if (spaces) while (k2 < text.length && isBlank(text[k2])) k2++
      let sep = ''
      if (spaces) {
        const nextEmpty = k2 >= text.length || text[k2] === '\n'
        const curEmptyOrBlankEnd = e === lineStart(text, e) || isBlank(text[e - 1])
        if (!nextEmpty && !curEmptyOrBlankEnd && text[k2] !== ')') sep = ' '
      }
      doc.replaceRange(e, k2, sep)
      ctx.cursor = e
      pos = e
      joined = true
    }
    return joined
  }

  /** New empty line below/above line li: a new block at block edges, else a soft line. */
  private openLine(ctx: Ctx, li: number, above: boolean) {
    const doc = ctx.doc
    const b = doc.blockOfLine(li)
    const { last } = doc.blockLines(b)
    if (above) {
      doc.insertLines(li, [{ text: '', start: doc.isBlockStart(li) }])
      ctx.cursor = doc.lineStartPos(li)
    } else {
      doc.insertLines(li + 1, [{ text: '', start: li === last }])
      ctx.cursor = doc.lineStartPos(li + 1)
    }
    this.enterInsert(ctx)
  }

  // ------------------------------------------------------------------ normal

  private execNormal(ctx: Ctx, cmd: Cmd, replay: boolean): boolean {
    const isChange = (cmd.op && cmd.op !== 'y') || (cmd.action && CHANGE_ACTIONS.has(cmd.action))
    const ok = this.execNormalInner(ctx, cmd)
    if (ok && isChange && !replay) {
      if (ctx.mode === 'insert') this.awaitingInsert = cmd
      else this.lastChange = { cmd, insertText: '' }
    }
    return ok
  }

  private execNormalInner(ctx: Ctx, cmd: Cmd): boolean {
    const doc = ctx.doc
    const text = doc.text
    const pos = ctx.cursor
    const count = cmd.count
    const n = Math.max(1, count)
    const cl = doc.lineOf(pos)

    if (cmd.op) {
      if (cmd.linewise) return this.applyLineOp(ctx, cmd.op, cl, cl + n - 1, pos)
      if (cmd.textobj) {
        const r = textObject(text, pos, cmd.textobj.kind, cmd.textobj.ch, n)
        if (!r || (r.to <= r.from && cmd.op !== 'c')) return false
        // multi-line `di(`: remove the inner lines entirely
        if (r.lineInner && cmd.op === 'd') return this.applyCharOp(ctx, 'd', { from: r.from - 1, to: r.to })
        return this.applyCharOp(ctx, cmd.op, r)
      }
      if (cmd.motion) {
        const mr = this.motion(ctx, cmd.motion, count, cmd.op)
        if (!mr) return false
        if (mr.type === 'linewise') {
          const [a, b] = mr.lines ?? [doc.lineOf(Math.min(pos, mr.pos)), doc.lineOf(Math.max(pos, mr.pos))]
          return this.applyLineOp(ctx, cmd.op, a, b, Math.min(pos, mr.pos))
        }
        const r = this.motionRange(ctx, mr)
        if (r.to <= r.from && cmd.op !== 'c') return false
        return this.applyCharOp(ctx, cmd.op, r)
      }
      return false
    }

    if (cmd.motion) {
      const mr = this.motion(ctx, cmd.motion, count)
      if (!mr) return false
      ctx.cursor = mr.pos
      if (VERTICAL.has(cmd.motion.key)) ctx.keepCurswant = true
      return true
    }

    const le = lineEnd(text, pos)
    const ls = lineStart(text, pos)
    const action = cmd.action!
    if (SCROLL[action]) {
      ctx.scroll = SCROLL[action]
      if (action.length > 2 || action === 'z.' || action === 'z-') ctx.cursor = firstNonBlank(text, pos)
      else ctx.keepCurswant = true
      return true
    }
    switch (action) {
      case '<Esc>':
        return true
      case 'x':
      case '<Del>':
        if (pos >= le) return false
        return this.applyCharOp(ctx, 'd', { from: pos, to: Math.min(le, pos + n) })
      case 'X':
        if (pos <= ls) return false
        return this.applyCharOp(ctx, 'd', { from: Math.max(ls, pos - n), to: pos })
      case 'D':
      case 'C': {
        const e = lineEnd(text, verticalMove(text, pos, n - 1, 0))
        return this.applyCharOp(ctx, action === 'D' ? 'd' : 'c', { from: pos, to: e })
      }
      case 's':
        return this.applyCharOp(ctx, 'c', { from: pos, to: Math.min(le, pos + n) })
      case 'S':
        return this.applyLineOp(ctx, 'c', cl, cl + n - 1)
      case 'Y':
        return this.applyLineOp(ctx, 'y', cl, cl + n - 1, pos)
      case 'p':
      case 'P':
        return this.paste(ctx, action === 'P', n)
      case 'J':
      case 'gJ':
        return this.join(ctx, ls, Math.max(2, n), action === 'J')
      case 'r': {
        if (pos + n > le) return false
        doc.replaceRange(pos, pos + n, cmd.arg!.repeat(n))
        ctx.cursor = pos + n - 1
        return true
      }
      case '~': {
        if (pos >= le) return false
        const e = Math.min(le, pos + n)
        doc.replaceRange(pos, e, caseOp('g~', text.slice(pos, e)))
        ctx.cursor = Math.min(e, lineLastChar(doc.text, pos))
        return true
      }
      case 'i':
        this.enterInsert(ctx)
        return true
      case 'a':
        ctx.cursor = pos < le ? pos + 1 : pos
        this.enterInsert(ctx)
        return true
      case 'I': {
        const f = firstNonBlank(text, pos)
        ctx.cursor = isBlank(text[f]) ? le : f
        this.enterInsert(ctx)
        return true
      }
      case 'gI':
        ctx.cursor = ls
        this.enterInsert(ctx)
        return true
      case 'A':
        ctx.cursor = le
        this.enterInsert(ctx)
        return true
      case 'o':
      case 'O':
        this.openLine(ctx, cl, action === 'O')
        return true
      case 'u':
        ctx.history = { kind: 'undo', count: n }
        return true
      case '<C-r>':
        ctx.history = { kind: 'redo', count: n }
        return true
      case 'v':
      case 'V':
        ctx.mode = action === 'v' ? 'visual' : 'vline'
        ctx.anchor = pos
        ctx.keepCurswant = true
        return true
      case '.':
        return this.repeat(ctx, count)
    }
    return false
  }

  private pasteItems(reg: Register, n: number): LineItem[] {
    const items: LineItem[] = []
    for (let k = 0; k < n; k++) reg.lines.forEach((t, i) => items.push({ text: t, start: reg.starts[i] ?? false }))
    return items
  }

  private paste(ctx: Ctx, before: boolean, n: number): boolean {
    const reg = this.resolveRegister()
    if (!reg) return false
    const doc = ctx.doc
    const pos = ctx.cursor
    if (reg.linewise) {
      const at = before ? doc.lineOf(pos) : doc.lineOf(pos) + 1
      doc.insertLines(at, this.pasteItems(reg, n))
      ctx.cursor = firstNonBlank(doc.text, doc.lineStartPos(at))
      return true
    }
    const s = reg.text.repeat(n)
    if (!s) return false
    const le = lineEnd(doc.text, pos)
    const at = before || pos >= le ? pos : pos + 1
    doc.replaceRange(at, at, s)
    ctx.cursor = s.includes('\n') ? at : at + s.length - 1
    return true
  }

  private repeat(ctx: Ctx, count: number): boolean {
    const last = this.lastChange
    if (!last) return false
    const cmd: Cmd = { ...last.cmd, count: count || last.cmd.count }
    const ok = this.execNormalInner(ctx, cmd)
    if (!ok) return false
    if (count) this.lastChange = { cmd, insertText: last.insertText }
    if (ctx.mode === 'insert') {
      const t = last.insertText
      ctx.doc.replaceRange(ctx.cursor, ctx.cursor, t)
      ctx.cursor += t.length
      ctx.mode = 'normal'
      ctx.enteredInsert = false
      const s = lineStart(ctx.doc.text, ctx.cursor)
      if (ctx.cursor > s) ctx.cursor--
    }
    return true
  }

  // ------------------------------------------------------------------ visual

  private execVisual(ctx: Ctx, cmd: Cmd): boolean {
    const doc = ctx.doc
    const anchor = ctx.anchor ?? ctx.cursor
    const head = ctx.cursor
    const text = doc.text
    const lo = Math.min(anchor, head)
    const hi = Math.max(anchor, head)
    const charRange: Range = { from: lo, to: Math.min(text.length, hi + 1) }
    const li = doc.lineOf(lo)
    const lj = doc.lineOf(hi)
    const line = ctx.mode === 'vline'
    const n = Math.max(1, cmd.count)
    const toNormal = () => {
      ctx.mode = 'normal'
      ctx.anchor = null
    }

    if (cmd.motion) {
      const mr = this.motion(ctx, cmd.motion, cmd.count)
      if (!mr) return false
      ctx.cursor = mr.pos
      ctx.anchor = anchor
      if (VERTICAL.has(cmd.motion.key)) ctx.keepCurswant = true
      return true
    }
    if (cmd.textobj) {
      const r = textObject(text, head, cmd.textobj.kind, cmd.textobj.ch, n)
      if (!r || r.to <= r.from) return false
      if (anchor === head) {
        ctx.anchor = r.from
        ctx.cursor = r.to - 1
      } else {
        ctx.anchor = Math.min(anchor, r.from)
        ctx.cursor = Math.max(head, r.to - 1)
      }
      return true
    }

    const action = cmd.action!
    if (SCROLL[action]) {
      ctx.scroll = SCROLL[action]
      ctx.keepCurswant = true
      return true
    }
    switch (action) {
      case '<Esc>':
        toNormal()
        return true
      case 'v':
      case 'V': {
        const target = action === 'v' ? 'visual' : 'vline'
        if (ctx.mode === target) toNormal()
        else {
          ctx.mode = target
          ctx.anchor = anchor
        }
        ctx.keepCurswant = true
        return true
      }
      case 'o':
      case 'O':
        ctx.anchor = head
        ctx.cursor = anchor
        return true
      case 'd':
      case 'x':
      case '<Del>':
        toNormal()
        if (line) return this.applyLineOp(ctx, 'd', li, lj)
        return this.applyCharOp(ctx, 'd', charRange)
      case 'X':
      case 'D':
        toNormal()
        return this.applyLineOp(ctx, 'd', li, lj)
      case 'c':
      case 's':
        toNormal()
        if (line) return this.applyLineOp(ctx, 'c', li, lj)
        return this.applyCharOp(ctx, 'c', charRange)
      case 'C':
      case 'S':
      case 'R':
        toNormal()
        return this.applyLineOp(ctx, 'c', li, lj)
      case 'y':
        toNormal()
        if (line) return this.applyLineOp(ctx, 'y', li, lj, doc.lineStartPos(li) + Math.min(column(text, head), column(text, anchor)))
        return this.applyCharOp(ctx, 'y', charRange)
      case 'Y':
        toNormal()
        return this.applyLineOp(ctx, 'y', li, lj, doc.lineStartPos(li))
      case '~':
      case 'u':
      case 'U':
      case 'g~':
      case 'gu':
      case 'gU': {
        const op = action.length === 1 ? (action === '~' ? 'g~' : 'g' + action) : action
        toNormal()
        if (line) return this.applyLineOp(ctx, op, li, lj)
        return this.applyCharOp(ctx, op, charRange)
      }
      case 'r': {
        toNormal()
        if (line) {
          for (let l = li; l <= lj; l++) doc.setLine(l, doc.lineText(l).replace(/./g, cmd.arg!))
          ctx.cursor = doc.lineStartPos(li)
          return true
        }
        doc.replaceRange(charRange.from, charRange.to, text.slice(charRange.from, charRange.to).replace(/[^\n]/g, cmd.arg!))
        ctx.cursor = charRange.from
        return true
      }
      case 'J':
      case 'gJ':
        toNormal()
        return this.join(ctx, doc.lineStartPos(li), Math.max(2, lj - li + 1), action === 'J')
      case 'p':
      case 'P': {
        const reg = this.resolveRegister()
        if (!reg) return false
        toNormal()
        if (line) {
          if (action === 'p') this.yankLines(ctx, li, lj)
          const items = reg.linewise ? this.pasteItems(reg, 1) : [{ text: reg.text, start: doc.isBlockStart(li) }]
          doc.insertLines(li, items)
          doc.deleteLines(li + items.length, lj + items.length)
          ctx.cursor = firstNonBlank(doc.text, doc.lineStartPos(li))
          return true
        }
        if (action === 'p') this.yankChars(ctx, charRange.from, charRange.to)
        const s = reg.linewise ? reg.lines.join('\n') : reg.text
        doc.replaceRange(charRange.from, charRange.to, s)
        ctx.cursor = Math.max(charRange.from, charRange.from + s.length - 1)
        return true
      }
      case 'I':
        toNormal()
        ctx.cursor = line ? firstNonBlank(text, doc.lineStartPos(li)) : lo
        this.enterInsert(ctx)
        return true
      case 'A':
        toNormal()
        ctx.cursor = line ? doc.lineEndPos(lj) : Math.min(charRange.to, lineEnd(text, hi))
        this.enterInsert(ctx)
        return true
    }
    return false
  }
}

function caseOp(op: string, s: string): string {
  if (op === 'gu') return s.toLowerCase()
  if (op === 'gU') return s.toUpperCase()
  let out = ''
  for (const c of s) {
    const u = c.toUpperCase()
    out += c === u ? c.toLowerCase() : u
  }
  return out
}
