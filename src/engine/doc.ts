/**
 * The vim buffer, modelled on the page's markdown file: a list of lines,
 * where some lines start a block ("- foo") and the rest are continuation
 * lines of the block above (soft newlines inside a block).
 *
 * The whole buffer is also one string `text` (lines joined by "\n") and
 * positions are offsets into it. Mutations work on lines; afterwards the
 * resulting blocks are diffed against the original ones to produce `ops`
 * the Logseq adapter can replay.
 */
export type Op =
  | { t: 'set'; i: number; text: string }
  | { t: 'del'; i: number; j: number }
  | { t: 'ins'; index: number; texts: string[] }

export interface LineItem {
  text: string
  /** true if this line starts a new block */
  start: boolean
}

interface Line {
  text: string
  start: boolean
  /** block identity (only meaningful on start lines): original index, or negative for new blocks */
  id: number
}

interface BlockInfo {
  id: number
  first: number
  last: number
}

export class Doc {
  lines: Line[] = []
  private readonly origTexts: string[]
  private readonly origLevels: number[]
  private nextId = -1
  private _text: string | null = null
  private _lineStarts: number[] | null = null
  private _blocks: BlockInfo[] | null = null
  private _texts: string[] | null = null

  constructor(texts: string[], levels: number[] = []) {
    if (!texts.length) texts = ['']
    this.origTexts = [...texts]
    this.origLevels = levels
    texts.forEach((t, i) => {
      t.split('\n').forEach((l, k) => this.lines.push({ text: l, start: k === 0, id: i }))
    })
  }

  private dirty() {
    this._text = null
    this._lineStarts = null
    this._blocks = null
    this._texts = null
  }

  // ------------------------------------------------------------------ lines

  get text(): string {
    if (this._text === null) this._text = this.lines.map((l) => l.text).join('\n')
    return this._text
  }

  get length(): number {
    return this.text.length
  }

  get lineCount(): number {
    return this.lines.length
  }

  private lineStarts(): number[] {
    if (this._lineStarts === null) {
      const s: number[] = []
      let p = 0
      for (const l of this.lines) {
        s.push(p)
        p += l.text.length + 1
      }
      this._lineStarts = s
    }
    return this._lineStarts
  }

  lineOf(pos: number): number {
    const s = this.lineStarts()
    let lo = 0
    let hi = s.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (s[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  lineStartPos(li: number): number {
    const s = this.lineStarts()
    return s[Math.max(0, Math.min(li, s.length - 1))]
  }

  lineEndPos(li: number): number {
    li = Math.max(0, Math.min(li, this.lines.length - 1))
    return this.lineStarts()[li] + this.lines[li].text.length
  }

  lineText(li: number): string {
    return this.lines[li].text
  }

  isBlockStart(li: number): boolean {
    return this.lines[li].start
  }

  // ------------------------------------------------------------------ blocks

  private blocks(): BlockInfo[] {
    if (this._blocks === null) {
      const b: BlockInfo[] = []
      this.lines.forEach((l, i) => {
        if (l.start || i === 0) b.push({ id: l.id, first: i, last: i })
        else b[b.length - 1].last = i
      })
      this._blocks = b
    }
    return this._blocks
  }

  /** Texts of the current blocks. */
  get texts(): string[] {
    if (this._texts === null) {
      this._texts = this.blocks().map((b) =>
        this.lines
          .slice(b.first, b.last + 1)
          .map((l) => l.text)
          .join('\n'),
      )
    }
    return this._texts
  }

  get blockCount(): number {
    return this.blocks().length
  }

  blockLines(b: number): { first: number; last: number } {
    const info = this.blocks()[b]
    return { first: info.first, last: info.last }
  }

  blockOfLine(li: number): number {
    const bs = this.blocks()
    let lo = 0
    let hi = bs.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (bs[mid].first <= li) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  blockOf(pos: number): number {
    return this.blockOfLine(this.lineOf(pos))
  }

  blockStart(b: number): number {
    return this.lineStartPos(this.blocks()[b].first)
  }

  blockEnd(b: number): number {
    return this.lineEndPos(this.blocks()[b].last)
  }

  posOf(block: number, off: number): number {
    const b = Math.max(0, Math.min(block, this.blockCount - 1))
    const s = this.blockStart(b)
    return s + Math.max(0, Math.min(off, this.blockEnd(b) - s))
  }

  toBlockOff(pos: number): { block: number; off: number } {
    const block = this.blockOf(pos)
    return { block, off: pos - this.blockStart(block) }
  }

  /** Outline level of block b (new blocks inherit the level of the block above). */
  level(b: number): number {
    const bs = this.blocks()
    for (let i = b; i >= 0; i--) {
      if (bs[i].id >= 0) return this.origLevels[bs[i].id] ?? 1
    }
    return 1
  }

  // ------------------------------------------------------------------ mutations

  private normalize() {
    if (!this.lines.length) this.lines.push({ text: '', start: true, id: this.origTexts.length ? 0 : this.nextId-- })
    const first = this.lines[0]
    if (!first.start) {
      first.start = true
      first.id = this.nextId--
    }
    this.dirty()
  }

  /** Replace the global range [from, to) with `s` (newlines in `s` become soft lines). */
  replaceRange(from: number, to: number, s: string) {
    from = Math.max(0, Math.min(from, this.length))
    to = Math.max(from, Math.min(to, this.length))
    const li = this.lineOf(from)
    const lj = this.lineOf(to)
    const a = this.lineStartPos(li)
    const b = this.lineStartPos(lj)
    const merged = this.lines[li].text.slice(0, from - a) + s + this.lines[lj].text.slice(to - b)
    const first = this.lines[li]
    const parts = merged.split('\n')
    const repl: Line[] = parts.map((t, k) => ({ text: t, start: k === 0 ? first.start : false, id: first.id }))
    this.lines.splice(li, lj - li + 1, ...repl)
    this.normalize()
  }

  setLine(li: number, text: string) {
    this.lines[li].text = text
    this.dirty()
  }

  /**
   * Delete whole lines li..lj. A block whose lines are all deleted goes away;
   * if only its first line is deleted, its next line becomes the first.
   */
  deleteLines(li: number, lj: number) {
    li = Math.max(0, li)
    lj = Math.min(this.lines.length - 1, lj)
    if (lj < li) return
    if (li === 0 && lj === this.lines.length - 1) {
      this.lines = [{ text: '', start: true, id: this.blocks()[0].id }]
      this.dirty()
      return
    }
    let promote: number | null = null
    if (lj + 1 < this.lines.length && !this.lines[lj + 1].start) {
      const owner = this.blocks()[this.blockOfLine(lj + 1)]
      if (owner.first >= li) promote = owner.id
    }
    this.lines.splice(li, lj - li + 1)
    if (promote !== null) {
      this.lines[li].start = true
      this.lines[li].id = promote
    }
    this.normalize()
  }

  insertLines(at: number, items: LineItem[]) {
    if (!items.length) return
    const ls: Line[] = items.map((it) => ({ text: it.text, start: it.start, id: it.start ? this.nextId-- : 0 }))
    this.lines.splice(at, 0, ...ls)
    this.normalize()
  }

  // ------------------------------------------------------------------ diff

  /** Block operations that turn the original blocks into the current ones. */
  get ops(): Op[] {
    const final = this.blocks().map((b, k) => ({ id: b.id, text: this.texts[k] }))
    const n = this.origTexts.length
    const present = new Set(final.filter((b) => b.id >= 0).map((b) => b.id))
    const ops: Op[] = []
    // current block order as the adapter sees it, by identity
    const cur: number[] = Array.from({ length: n }, (_, i) => i)
    // 1. insert new blocks (before deleting, so there is always an anchor block)
    let lastPos = -1
    for (let k = 0; k < final.length; ) {
      const id = final[k].id
      if (id >= 0) {
        lastPos = cur.indexOf(id)
        k++
        continue
      }
      const texts: string[] = []
      const ids: number[] = []
      while (k < final.length && final[k].id < 0) {
        texts.push(final[k].text)
        ids.push(final[k].id)
        k++
      }
      const index = lastPos + 1
      ops.push({ t: 'ins', index, texts })
      cur.splice(index, 0, ...ids)
      lastPos = index + ids.length - 1
    }
    // 2. delete removed blocks, last first
    for (let i = cur.length - 1; i >= 0; ) {
      if (cur[i] < 0 || present.has(cur[i])) {
        i--
        continue
      }
      const j = i
      while (i - 1 >= 0 && cur[i - 1] >= 0 && !present.has(cur[i - 1])) i--
      ops.push({ t: 'del', i, j })
      cur.splice(i, j - i + 1)
      i--
    }
    // 3. update changed texts
    final.forEach((b, k) => {
      if (b.id >= 0 && b.text !== this.origTexts[b.id]) ops.push({ t: 'set', i: k, text: b.text })
    })
    return ops
  }
}
