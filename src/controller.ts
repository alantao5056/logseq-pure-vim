import '@logseq/libs'
import { editBlock, getBlock, invokeCommand } from './api'
import { applyOps } from './apply'
import { setCached, textsFor, watchDb } from './blocks'
import { Doc } from './engine/doc'
import { Engine, Mode, registerClipText, ScrollKind } from './engine/vim'
import {
  blockElOf,
  bufferBlocksFor,
  containerOf,
  editingTextarea,
  hostDoc,
  hostWin,
  isEditorTextarea,
  ownBlockContent,
  popupOpen,
  setTextareaValue,
  sleep,
  uuidOfTextarea,
} from './host'
import { UI } from './ui'

interface Ref {
  uuid: string
  off: number
}

interface Snapshot {
  doc: Doc
  uuids: string[]
  idx: number
  uuid: string
  cursor: number
  anchor: number | null
  ta: HTMLTextAreaElement
}

/** Translate a keydown into an engine token, or null to let Logseq have it. */
function toToken(e: KeyboardEvent): string | null {
  const k = e.key
  if (e.ctrlKey && !e.altKey && !e.metaKey) {
    if (k === 'r' || k === 'R') return '<C-r>'
    if (k === '[') return '<Esc>'
    return null
  }
  if (e.altKey || e.metaKey) return null
  switch (k) {
    case 'Escape':
      return '<Esc>'
    case 'Enter':
      return e.shiftKey ? null : '<CR>'
    case 'Backspace':
      return '<BS>'
    case 'Delete':
      return '<Del>'
    case ' ':
      return '<Space>'
    case 'Home':
      return '<Home>'
    case 'End':
      return '<End>'
    case 'ArrowLeft':
    case 'ArrowRight':
    case 'ArrowUp':
    case 'ArrowDown':
      // Shift+arrows stay with Logseq (block selection)
      return e.shiftKey ? null : `<${k.slice(5)}>`
  }
  if (k.length === 1) return k
  return null
}

/** Repeated presses of these (e.g. holding j) are merged into one counted motion. */
const COALESCE = new Set([
  'j', 'k', 'h', 'l', 'w', 'b', 'e', 'W', 'B', 'E', '{', '}', '<Up>', '<Down>', '<Left>', '<Right>',
])

async function writeClipboard(text: string) {
  try {
    await hostWin.navigator.clipboard.writeText(text)
  } catch (e) {
    console.warn('[pure-vim] clipboard write failed', e)
  }
}

async function readClipboard(): Promise<string | null> {
  try {
    return await hostWin.navigator.clipboard.readText()
  } catch {
    return null
  }
}

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = hostWin.getComputedStyle(p).overflowY
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return (hostDoc.scrollingElement as HTMLElement) ?? hostDoc.documentElement
}

/** Routes that show pages of blocks: a page, a zoomed block, or the journals home. */
function isPageRoute(): boolean {
  const h = hostWin.location.hash
  return h === '' || h === '#/' || h.startsWith('#/page/')
}

export class Controller {
  readonly engine = new Engine()
  private ui: UI
  private queue: string[] = []
  private busy = false
  private anchorRef: Ref | null = null
  private headRef: Ref | null = null
  /** Last cursor we placed; used to get back into editing if Logseq dropped it. */
  private lastRef: Ref | null = null
  private insertSession: { uuid: string; startOff: number; before: string } | null = null
  private consumed = new Set<string>()
  private lastMouseDown = 0
  private lastKeyTime = 0
  private selfSwitch = false
  private container: Element | null = null
  private routeSeq = 0
  private disposers: Array<() => void> = []

  constructor() {
    this.ui = new UI(() => ({
      mode: this.engine.mode,
      pending: this.engine.pendingText,
      head: this.isVisual() && this.headRef ? this.headRef.off : null,
      active: true,
    }))
    this.listen(hostWin, 'keydown', (e) => this.onKeyDown(e as KeyboardEvent), true)
    this.listen(hostWin, 'keyup', (e) => this.onKeyUp(e as KeyboardEvent), true)
    this.listen(hostDoc, 'beforeinput', (e) => this.onBeforeInput(e as InputEvent), true)
    this.listen(hostDoc, 'focusin', (e) => this.onFocusIn(e as FocusEvent), true)
    this.listen(hostDoc, 'mousedown', (e) => this.onMouseDown(e as MouseEvent), true)
    this.listen(hostDoc, 'mouseup', (e) => this.onMouseUp(e as MouseEvent), true)
    this.listen(hostWin, 'hashchange', () => void this.onRoute(), false)
    this.disposers.push(watchDb())
    if (!editingTextarea()) void this.onRoute()
  }

  destroy() {
    for (const d of this.disposers) d()
    this.disposers = []
    this.ui.destroy()
  }

  private listen(target: EventTarget, type: string, fn: (e: Event) => void, capture: boolean) {
    target.addEventListener(type, fn, capture)
    this.disposers.push(() => target.removeEventListener(type, fn, capture))
  }

  private isVisual() {
    return this.engine.mode === 'visual' || this.engine.mode === 'vline'
  }

  // ------------------------------------------------------------------ events

  private swallow(e: KeyboardEvent) {
    e.preventDefault()
    e.stopImmediatePropagation()
    this.consumed.add(e.code || e.key)
  }

  private onKeyDown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return
    const ta = editingTextarea()
    if (!ta && !this.busy) return
    this.lastKeyTime = Date.now()
    if (e.key === 'Tab') return // indent / outdent stay with Logseq
    const tok = toToken(e)
    const mode = this.engine.mode

    if (mode === 'insert' && !this.busy) {
      if (tok === '<Esc>') {
        if (popupOpen()) return // let Logseq close its autocomplete popup first
        this.swallow(e)
        this.enqueue(tok)
      }
      return
    }
    if (tok === null) return // Ctrl/Alt/Meta shortcuts and other keys go to Logseq
    if (tok === '<Esc>' && mode === 'normal' && !this.busy && popupOpen()) return
    this.swallow(e)
    this.enqueue(tok)
  }

  private onKeyUp(e: KeyboardEvent) {
    const code = e.code || e.key
    if (this.consumed.has(code)) {
      this.consumed.delete(code)
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  }

  /** In normal/visual mode the textarea must never receive typed text. */
  private onBeforeInput(e: InputEvent) {
    if (this.engine.mode === 'insert') return
    if (!isEditorTextarea(e.target)) return
    if (e.inputType === 'insertFromPaste' || e.inputType === 'historyUndo' || e.inputType === 'historyRedo') return
    e.preventDefault()
  }

  private onFocusIn(e: FocusEvent) {
    if (!isEditorTextarea(e.target)) return
    if (this.selfSwitch) return
    const now = Date.now()
    const clicked = now - this.lastMouseDown < 800
    const typed = now - this.lastKeyTime < 800
    if (this.engine.mode === 'insert' && (clicked || typed)) {
      // Clicking another block (or Enter / Tab / Backspace-merge) keeps insert mode.
      this.insertSession = null
      return
    }
    if (clicked || !typed) {
      this.toNormal()
      const ta = e.target as HTMLTextAreaElement
      setTimeout(() => this.clampCaret(ta), 30)
    }
  }

  private onMouseDown(e: MouseEvent) {
    if (!e.isTrusted) return
    this.lastMouseDown = Date.now()
    if (this.isVisual()) {
      // clicking ends the selection and continues in insert mode
      this.clearVisual()
      this.engine.setMode('insert')
      this.insertSession = null
    }
  }

  private onMouseUp(e: MouseEvent) {
    if (!e.isTrusted || this.engine.mode !== 'normal') return
    setTimeout(() => {
      const ta = editingTextarea()
      if (!ta || this.engine.mode !== 'normal') return
      const uuid = uuidOfTextarea(ta)
      if (!uuid) return
      if (ta.selectionStart !== ta.selectionEnd) {
        // mouse drag selection => visual mode
        this.engine.setMode('visual')
        this.anchorRef = { uuid, off: ta.selectionStart }
        this.headRef = { uuid, off: Math.max(ta.selectionStart, ta.selectionEnd - 1) }
        this.ui.setBlockHighlight([])
      } else {
        this.clampCaret(ta)
      }
    }, 0)
  }

  /** Opening a page: normal mode, cursor on the first character of the first block. */
  private async onRoute() {
    const seq = ++this.routeSeq
    this.queue.length = 0
    this.toNormal()
    if (!isPageRoute()) return
    const old = hostDoc.querySelector('#main-content-container .ls-block[blockid]')
    const deadline = Date.now() + 3000
    let first: HTMLElement | null = null
    while (Date.now() < deadline) {
      await sleep(30)
      if (seq !== this.routeSeq) return
      const el = hostDoc.querySelector<HTMLElement>('#main-content-container .page-blocks-inner .ls-block[blockid]')
      // wait for the new page to replace the old one
      if (el && (el !== old || !old?.isConnected || Date.now() > deadline - 2500)) {
        first = el
        break
      }
    }
    if (!first || seq !== this.routeSeq) return
    if (editingTextarea()) return // the user already started editing something
    const uuid = first.getAttribute('blockid')!
    this.container = containerOf(first)
    const ta = await this.switchTo(uuid, 0)
    if (ta && seq === this.routeSeq) {
      this.toNormal()
      ta.setSelectionRange(0, 0)
      this.lastRef = { uuid, off: 0 }
    }
  }

  private clearVisual() {
    this.anchorRef = this.headRef = null
    this.ui.setBlockHighlight([])
    const ta = editingTextarea()
    if (ta && ta.selectionStart !== ta.selectionEnd) ta.setSelectionRange(ta.selectionEnd, ta.selectionEnd)
  }

  private toNormal() {
    if (this.engine.mode === 'insert') this.engine.escapeInsert(new Doc(['']), 0, null)
    this.engine.setMode('normal')
    this.insertSession = null
    this.anchorRef = this.headRef = null
    this.ui.setBlockHighlight([])
    const ta = editingTextarea()
    if (ta && ta.selectionStart !== ta.selectionEnd) ta.setSelectionRange(ta.selectionStart, ta.selectionStart)
  }

  /** Normal mode can't sit on the newline / past the end of a non-empty line. */
  private clampCaret(ta: HTMLTextAreaElement) {
    if (this.engine.mode !== 'normal' || editingTextarea() !== ta) return
    const p = ta.selectionStart
    if (p !== ta.selectionEnd) return
    const v = ta.value
    if (p > 0 && (p === v.length || v[p] === '\n') && v[p - 1] !== '\n') ta.setSelectionRange(p - 1, p - 1)
  }

  // ------------------------------------------------------------------ queue

  private enqueue(tok: string) {
    this.queue.push(tok)
    void this.drain()
  }

  private async drain() {
    if (this.busy) return
    this.busy = true
    try {
      while (this.queue.length) {
        const tok = this.queue.shift()!
        const tokens = [tok]
        if (COALESCE.has(tok) && !this.engine.pending.length && this.engine.mode !== 'insert') {
          let n = 1
          while (this.queue[0] === tok) {
            this.queue.shift()
            n++
          }
          if (n > 1) tokens.unshift(...String(n).split(''))
        }
        try {
          await this.handle(tokens)
        } catch (err) {
          console.error('[pure-vim]', err)
          this.engine.reset()
          this.queue.length = 0
        }
      }
    } finally {
      this.busy = false
    }
  }

  private async handle(tokens: string[]) {
    if (this.engine.mode === 'insert') {
      for (const t of tokens) await this.handleInsertKey(t)
      return
    }
    const snap = await this.snapshot()
    if (!snap) {
      this.engine.reset()
      return
    }
    const last = tokens[tokens.length - 1]
    if (last === 'p' || last === 'P' || last === '.') this.engine.clipboard = await readClipboard()
    let r = this.engine.feed(tokens[0], snap.doc, snap.cursor, snap.anchor)
    for (const t of tokens.slice(1)) r = this.engine.feed(t, snap.doc, snap.cursor, snap.anchor)
    if (r.status === 'pending') return
    if (r.yank) void writeClipboard(registerClipText(r.yank))
    if (r.history) return this.history(r.history.kind, r.history.count)
    const ops = snap.doc.ops
    if (r.status === 'invalid' && !ops.length) return

    const uuids = [...snap.uuids]
    if (ops.length) await applyOps(ops, uuids)
    const { block, off } = snap.doc.toBlockOff(r.cursor)
    const uuid = uuids[Math.min(block, uuids.length - 1)]
    const ta = await this.placeCursor(uuid, off)

    if (r.mode === 'insert') {
      this.insertSession = { uuid, startOff: ta ? ta.selectionStart : off, before: ta ? ta.value : snap.doc.texts[block] }
    }
    if ((r.mode === 'visual' || r.mode === 'vline') && r.anchor !== null) {
      const a = snap.doc.toBlockOff(r.anchor)
      this.anchorRef = { uuid: uuids[a.block], off: a.off }
      this.headRef = { uuid, off }
      this.renderVisual(snap.doc, uuids, r.anchor, r.cursor, r.mode)
    } else if (this.anchorRef) {
      this.anchorRef = this.headRef = null
      this.ui.setBlockHighlight([])
    }
    if (r.scroll) this.scrollCursor(r.scroll)
  }

  private async handleInsertKey(tok: string) {
    if (tok === '<Esc>') return this.escapeInsert()
    // Keys typed while we were still switching into insert mode.
    const ta = editingTextarea()
    if (!ta) return
    const v = ta.value
    const s = ta.selectionStart
    const e = ta.selectionEnd
    const ch = tok === '<Space>' ? ' ' : tok.length === 1 ? tok : null
    if (ch !== null) {
      setTextareaValue(ta, v.slice(0, s) + ch + v.slice(e))
      ta.setSelectionRange(s + 1, s + 1)
    } else if (tok === '<BS>' && s > 0) {
      setTextareaValue(ta, v.slice(0, s - 1) + v.slice(e))
      ta.setSelectionRange(s - 1, s - 1)
    }
  }

  private async escapeInsert() {
    const snap = await this.snapshot()
    if (!snap) {
      this.engine.setMode('normal')
      return
    }
    let inserted: string | null = null
    const s = this.insertSession
    if (s && s.uuid === snap.uuid) {
      const after = snap.ta.value
      const before = s.before
      const st = s.startOff
      const cur = snap.ta.selectionStart
      if (
        cur >= st &&
        after.length - before.length === cur - st &&
        after.slice(0, st) === before.slice(0, st) &&
        after.slice(cur) === before.slice(st)
      ) {
        inserted = after.slice(st, cur)
      }
    }
    this.insertSession = null
    const pos = this.engine.escapeInsert(snap.doc, snap.cursor, inserted)
    const { block, off } = snap.doc.toBlockOff(pos)
    await this.placeCursor(snap.uuids[block], off)
  }

  private async history(kind: 'undo' | 'redo', count: number) {
    const cmd = kind === 'undo' ? 'logseq.editor/undo' : 'logseq.editor/redo'
    for (let k = 0; k < count; k++) {
      await invokeCommand(cmd)
      await sleep(20)
    }
    await sleep(40)
    let ta = editingTextarea()
    if (!ta && this.lastRef) {
      const exists = await getBlock(this.lastRef.uuid)
      if (exists) ta = await this.switchTo(this.lastRef.uuid, this.lastRef.off)
    }
    this.engine.setMode('normal')
    if (ta) this.clampCaret(ta)
  }

  // ------------------------------------------------------------------ buffer

  private async snapshot(): Promise<Snapshot | null> {
    let ta = editingTextarea()
    if (!ta && this.lastRef) ta = await this.switchTo(this.lastRef.uuid, this.lastRef.off)
    if (!ta) return null
    const uuid = uuidOfTextarea(ta)
    const blockEl = blockElOf(ta)
    if (!uuid || !blockEl) return null
    this.container = containerOf(blockEl)
    const { uuids, levels } = bufferBlocksFor(blockEl)
    setCached(uuid, ta.value)
    const texts = await textsFor(uuids)
    // the editing block may have been re-rendered while we awaited
    const live = editingTextarea() ?? ta
    const idx = uuids.indexOf(uuid)
    texts[idx] = live.value
    const doc = new Doc(texts, levels)
    let off = live.selectionStart
    const visual = this.isVisual()
    if (visual && this.headRef && this.headRef.uuid === uuid) off = this.headRef.off
    const cursor = doc.posOf(idx, off)
    let anchor: number | null = null
    if (visual && this.anchorRef) {
      const ai = uuids.indexOf(this.anchorRef.uuid)
      anchor = ai >= 0 ? doc.posOf(ai, this.anchorRef.off) : cursor
    }
    return { doc, uuids, idx, uuid, cursor, anchor, ta: live }
  }

  /** The element for `uuid`, preferring the copy inside the current buffer. */
  private findBlockEl(uuid: string): HTMLElement | null {
    const all = Array.from(hostDoc.querySelectorAll<HTMLElement>(`.ls-block[blockid="${uuid}"]`))
    if (!all.length) return null
    if (this.container?.isConnected) {
      const mine = all.find((c) => containerOf(c) === this.container)
      if (mine) return mine
    }
    return all[0]
  }

  /** Resolves as soon as the textarea of `uuid` gets focus (no polling). */
  private waitForEditing(uuid: string, ms: number): Promise<HTMLTextAreaElement | null> {
    const check = () => {
      const ta = editingTextarea()
      return ta && uuidOfTextarea(ta) === uuid ? ta : null
    }
    const now = check()
    if (now) return Promise.resolve(now)
    return new Promise((resolve) => {
      const done = (v: HTMLTextAreaElement | null) => {
        hostDoc.removeEventListener('focusin', onFocus, true)
        hostWin.clearTimeout(timer)
        resolve(v)
      }
      const onFocus = () => {
        const ta = check()
        if (ta) done(ta)
      }
      hostDoc.addEventListener('focusin', onFocus, true)
      const timer = hostWin.setTimeout(() => done(check()), ms)
    })
  }

  /** Start editing `uuid`, preferring the copy inside the current buffer. */
  private async switchTo(uuid: string, off: number): Promise<HTMLTextAreaElement | null> {
    this.selfSwitch = true
    try {
      const el = this.findBlockEl(uuid)
      const firstInDom = hostDoc.querySelector(`.ls-block[blockid="${uuid}"]`)
      if (!el || el === firstInDom) {
        // Logseq edits the first rendered copy: the direct API call is the fastest path.
        const wait = this.waitForEditing(uuid, 1000)
        await editBlock(uuid, off)
        const ta = await wait
        if (ta) return ta
      } else {
        // The block is shown more than once: simulate a click on our copy.
        const content = ownBlockContent(el)
        if (content) {
          const wait = this.waitForEditing(uuid, 600)
          const init = { bubbles: true, cancelable: true, view: hostWin, button: 0 }
          content.dispatchEvent(new hostWin.MouseEvent('mousedown', { ...init, buttons: 1 }))
          content.dispatchEvent(new hostWin.MouseEvent('mouseup', { ...init, buttons: 0 }))
          const ta = await wait
          if (ta) return ta
        }
      }
      const wait = this.waitForEditing(uuid, 1500)
      await editBlock(uuid, off)
      return await wait
    } finally {
      this.selfSwitch = false
    }
  }

  private async placeCursor(uuid: string, off: number): Promise<HTMLTextAreaElement | null> {
    let ta = editingTextarea()
    if (!ta || uuidOfTextarea(ta) !== uuid) {
      if (ta) {
        const prev = uuidOfTextarea(ta)
        if (prev) setCached(prev, ta.value)
      }
      ta = await this.switchTo(uuid, off)
      if (!ta) return null
    }
    const o = Math.max(0, Math.min(off, ta.value.length))
    if (ta.selectionStart !== o || ta.selectionEnd !== o) ta.setSelectionRange(o, o)
    this.lastRef = { uuid, off: o }
    this.keepVisible(ta, o)
    return ta
  }

  /** Keep the cursor line on screen (Logseq only scrolls when a block mounts). */
  private keepVisible(ta: HTMLTextAreaElement, pos: number) {
    const c = this.ui.caretRect(ta, pos)
    const sc = scrollParent(ta)
    const r = sc === hostDoc.scrollingElement ? { top: 0, bottom: hostWin.innerHeight } : sc.getBoundingClientRect()
    const top = Math.max(r.top, hostDoc.getElementById('head')?.getBoundingClientRect().bottom ?? r.top)
    const margin = c.height
    if (c.top < top + margin) sc.scrollTop -= top + margin - c.top
    else if (c.top + c.height > r.bottom - margin) sc.scrollTop += c.top + c.height - (r.bottom - margin)
  }

  private scrollCursor(kind: ScrollKind) {
    const ta = editingTextarea()
    if (!ta) return
    const c = this.ui.caretRect(ta, this.headRef?.off ?? ta.selectionStart)
    const sc = scrollParent(ta)
    const r = sc === hostDoc.scrollingElement ? { top: 0, bottom: hostWin.innerHeight } : sc.getBoundingClientRect()
    const top = Math.max(r.top, hostDoc.getElementById('head')?.getBoundingClientRect().bottom ?? r.top)
    let delta = 0
    if (kind === 'center') delta = c.top + c.height / 2 - (top + r.bottom) / 2
    else if (kind === 'top') delta = c.top - top
    else delta = c.top + c.height - r.bottom
    sc.scrollTop += delta
  }

  private renderVisual(doc: Doc, uuids: string[], anchor: number, head: number, mode: Mode) {
    const lo = Math.min(anchor, head)
    const hi = Math.max(anchor, head)
    let from = lo
    let to = Math.min(doc.length, hi + 1)
    if (mode === 'vline') {
      from = doc.lineStartPos(doc.lineOf(lo))
      to = doc.lineEndPos(doc.lineOf(hi))
    }
    const bLo = doc.blockOf(from)
    const bHi = doc.blockOf(Math.max(from, to - 1))
    const hb = doc.blockOf(head)
    const hs = doc.blockStart(hb)
    const he = doc.blockEnd(hb)
    // Blocks that aren't being edited can only be highlighted as a whole.
    const hl: string[] = []
    for (let b = bLo; b <= bHi; b++) if (b !== hb) hl.push(uuids[b])
    const ta = editingTextarea()
    const s = Math.max(from, hs) - hs
    const e = Math.min(to, he) - hs
    const whole = mode === 'vline' && s === 0 && e === he - hs
    if (whole) hl.push(uuids[hb])
    this.ui.setBlockHighlight(hl)
    if (!ta) return
    if (whole) ta.setSelectionRange(head - hs, head - hs)
    else ta.setSelectionRange(Math.max(0, s), Math.max(s, e), 'forward')
  }
}
