import type { Mode } from './engine/vim'
import { editingTextarea, hostDoc, hostWin } from './host'

const BASE_STYLE = `
html[data-lpv-mode="normal"] textarea[id^="edit-block-"],
html[data-lpv-mode="visual"] textarea[id^="edit-block-"],
html[data-lpv-mode="vline"] textarea[id^="edit-block-"] {
  caret-color: transparent !important;
}
html[data-lpv-mode="visual"] textarea[id^="edit-block-"]::selection,
html[data-lpv-mode="vline"] textarea[id^="edit-block-"]::selection {
  background: var(--lpv-visual-bg);
  color: inherit;
}
html[data-lpv-mode] {
  --lpv-visual-bg: color-mix(in srgb, var(--ls-selection-background-color, #4c8bf5) 70%, transparent);
}
#lpv-cursor {
  position: fixed;
  pointer-events: none;
  z-index: 9999;
  background: #fff;
  mix-blend-mode: difference;
  display: none;
}
#lpv-status {
  position: fixed;
  bottom: 10px;
  z-index: 9999;
  display: none;
  gap: 10px;
  align-items: center;
  font-family: var(--ls-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  padding: 3px 10px;
  border-radius: 6px;
  pointer-events: none;
  color: var(--ls-primary-text-color, #ddd);
  background: var(--ls-secondary-background-color, rgba(0,0,0,.6));
  border: 1px solid var(--ls-border-color, rgba(128,128,128,.4));
  box-shadow: 0 2px 8px rgba(0,0,0,.2);
}
#lpv-status .lpv-mode { padding: 0 2px; }
#lpv-status[data-mode="insert"] .lpv-mode { color: var(--ls-success-text-color, #3fb950); }
#lpv-status[data-mode="visual"] .lpv-mode,
#lpv-status[data-mode="vline"] .lpv-mode { color: var(--ls-warning-text-color, #d29922); }
#lpv-status .lpv-pending { opacity: .7; font-weight: 400; }
`

const MODE_LABEL: Record<Mode, string> = {
  normal: '-- NORMAL --',
  insert: '-- INSERT --',
  visual: '-- VISUAL --',
  vline: '-- VISUAL LINE --',
}

const MIRROR_PROPS = [
  'boxSizing', 'width', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'borderStyle', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle',
  'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'fontSizeAdjust', 'lineHeight', 'fontFamily',
  'fontFeatureSettings', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing',
  'tabSize', 'wordBreak', 'overflowWrap',
] as const

export class UI {
  private cursorEl: HTMLDivElement
  private statusEl: HTMLDivElement
  private mirror: HTMLDivElement
  private baseStyle: HTMLStyleElement
  private visualStyle: HTMLStyleElement
  private raf = 0
  private lastKey = ''
  /** Supplies the current state each frame. */
  constructor(private state: () => { mode: Mode; pending: string; head: number | null; active: boolean }) {
    // Own <style> elements: synchronous, and emptying them reliably clears highlights.
    this.baseStyle = hostDoc.createElement('style')
    this.baseStyle.id = 'lpv-base-style'
    this.baseStyle.textContent = BASE_STYLE
    this.visualStyle = hostDoc.createElement('style')
    this.visualStyle.id = 'lpv-visual-style'
    hostDoc.head.append(this.baseStyle, this.visualStyle)
    this.cursorEl = hostDoc.createElement('div')
    this.cursorEl.id = 'lpv-cursor'
    this.statusEl = hostDoc.createElement('div')
    this.statusEl.id = 'lpv-status'
    this.statusEl.innerHTML = '<span class="lpv-mode"></span><span class="lpv-pending"></span>'
    this.mirror = hostDoc.createElement('div')
    this.mirror.setAttribute('aria-hidden', 'true')
    Object.assign(this.mirror.style, {
      position: 'absolute',
      visibility: 'hidden',
      top: '0',
      left: '-9999px',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'break-word',
      height: 'auto',
      overflow: 'hidden',
    })
    hostDoc.body.append(this.cursorEl, this.statusEl, this.mirror)
    const loop = () => {
      this.frame()
      this.raf = hostWin.requestAnimationFrame(loop)
    }
    this.raf = hostWin.requestAnimationFrame(loop)
  }

  destroy() {
    hostWin.cancelAnimationFrame(this.raf)
    this.cursorEl.remove()
    this.statusEl.remove()
    this.mirror.remove()
    hostDoc.documentElement.removeAttribute('data-lpv-mode')
    this.baseStyle.remove()
    this.visualStyle.remove()
  }

  /** Highlight whole blocks (visual mode) by uuid. */
  setBlockHighlight(uuids: string[]) {
    const style = uuids.length
      ? uuids
          .map((u) => `.ls-block[blockid="${u}"] > .block-main-container`)
          .join(',\n') + ' { background: var(--lpv-visual-bg); border-radius: 4px; }'
      : ''
    if (this.visualStyle.textContent !== style) this.visualStyle.textContent = style
  }

  private frame() {
    const { mode, pending, head, active } = this.state()
    const ta = editingTextarea()
    const show = active && !!ta
    const root = hostDoc.documentElement
    if (show) {
      if (root.getAttribute('data-lpv-mode') !== mode) root.setAttribute('data-lpv-mode', mode)
    } else if (root.hasAttribute('data-lpv-mode')) {
      root.removeAttribute('data-lpv-mode')
    }

    // status line
    if (show) {
      const main = hostDoc.getElementById('main-content-container')
      const r = main?.getBoundingClientRect()
      this.statusEl.style.left = `${Math.max(8, (r?.left ?? 0) + 12)}px`
      this.statusEl.style.display = 'flex'
      this.statusEl.dataset.mode = mode
      ;(this.statusEl.firstChild as HTMLElement).textContent = MODE_LABEL[mode]
      ;(this.statusEl.lastChild as HTMLElement).textContent = pending
    } else {
      this.statusEl.style.display = 'none'
    }

    // block cursor
    if (!show || mode === 'insert' || !ta) {
      this.cursorEl.style.display = 'none'
      this.lastKey = ''
      return
    }
    const pos = head ?? ta.selectionStart
    const rect = ta.getBoundingClientRect()
    const key = `${pos}|${rect.left}|${rect.top}|${rect.width}|${ta.scrollTop}|${ta.value}`
    if (key === this.lastKey) return
    this.lastKey = key
    const c = this.caretRect(ta, pos)
    Object.assign(this.cursorEl.style, {
      display: 'block',
      left: `${c.left}px`,
      top: `${c.top}px`,
      width: `${c.width}px`,
      height: `${c.height}px`,
    })
  }

  /** Viewport rectangle of the character at `pos` in the textarea. */
  caretRect(ta: HTMLTextAreaElement, pos: number) {
    const rect = ta.getBoundingClientRect()
    const cs = hostWin.getComputedStyle(ta)
    const m = this.mirror
    for (const p of MIRROR_PROPS) (m.style as any)[p] = cs[p]
    m.style.width = `${rect.width}px`
    m.style.boxSizing = 'border-box'
    const value = ta.value
    m.textContent = value.slice(0, pos)
    const span = hostDoc.createElement('span')
    const ch = value[pos]
    const visible = ch !== undefined && ch !== '\n'
    span.textContent = visible ? ch : '​'
    m.appendChild(span)
    let width = span.offsetWidth
    if (!visible || width < 2) {
      const probe = hostDoc.createElement('span')
      probe.textContent = 'x'
      m.appendChild(probe)
      width = probe.offsetWidth || 8
      probe.remove()
    }
    const fontSize = parseFloat(cs.fontSize) || 16
    let lh = parseFloat(cs.lineHeight)
    if (Number.isNaN(lh)) lh = fontSize * 1.5
    // offsetTop/Left are relative to the mirror's padding edge
    const top = rect.top + (parseFloat(cs.borderTopWidth) || 0) + span.offsetTop - ta.scrollTop
    const left = rect.left + (parseFloat(cs.borderLeftWidth) || 0) + span.offsetLeft - ta.scrollLeft
    return { left, top, width, height: Math.min(lh, span.offsetHeight || lh) }
  }
}
