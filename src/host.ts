/** Access to Logseq's main window/document (the plugin itself runs in an iframe). */

export const hostWin: Window & typeof globalThis = (top ?? parent ?? window) as Window & typeof globalThis
export const hostDoc: Document = hostWin.document

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isEditorTextarea(el: unknown): el is HTMLTextAreaElement {
  const e = el as HTMLElement | null
  return !!e && e.tagName === 'TEXTAREA' && typeof e.id === 'string' && e.id.startsWith('edit-block-')
}

/** The textarea of the block currently being edited, if any. */
export function editingTextarea(): HTMLTextAreaElement | null {
  const el = hostDoc.activeElement
  if (isEditorTextarea(el)) return el
  return null
}

export function blockElOf(el: Element): HTMLElement | null {
  return el.closest('.ls-block[blockid]') as HTMLElement | null
}

export function uuidOfTextarea(ta: HTMLTextAreaElement): string | null {
  const b = blockElOf(ta)
  return b?.getAttribute('blockid') ?? null
}

/**
 * What counts as one buffer ("the current page"). The nearest of these
 * ancestors wins, so embeds, query results and reference groups are their
 * own buffers and are skipped when walking the outer page.
 */
const CONTAINER_SEL = [
  '.embed-block',
  '.embed-page',
  '.custom-query-results',
  '.references-blocks-item',
  '.page-blocks-inner',
  '.sidebar-item',
  '#main-content-container',
].join(',')

export function containerOf(el: Element): Element {
  // Start from the parent so an .embed-block's own host block belongs outside.
  return el.parentElement?.closest(CONTAINER_SEL) ?? hostDoc.body
}

export interface BufferBlocks {
  els: HTMLElement[]
  uuids: string[]
  /** outline level of each block (for paragraph motions) */
  levels: number[]
}

function levelOf(el: HTMLElement): number {
  const l = parseInt(el.getAttribute('level') ?? '', 10)
  if (!Number.isNaN(l)) return l
  let n = 1
  for (let p = el.parentElement?.closest('.ls-block'); p; p = p.parentElement?.closest('.ls-block')) n++
  return n
}

/** Visible blocks of the buffer that contains `blockEl`, in page (DOM) order. */
export function bufferBlocksFor(blockEl: HTMLElement): BufferBlocks {
  const container = containerOf(blockEl)
  const els: HTMLElement[] = []
  const uuids: string[] = []
  const levels: number[] = []
  const seen = new Set<string>()
  container.querySelectorAll<HTMLElement>('.ls-block[blockid]').forEach((el) => {
    const uuid = el.getAttribute('blockid') ?? ''
    if (!UUID_RE.test(uuid) || seen.has(uuid)) return
    if (containerOf(el) !== container) return
    seen.add(uuid)
    els.push(el)
    uuids.push(uuid)
    levels.push(levelOf(el))
  })
  if (!uuids.length) {
    els.push(blockEl)
    uuids.push(blockEl.getAttribute('blockid')!)
    levels.push(levelOf(blockEl))
  }
  return { els, uuids, levels }
}

/** The block's own `.block-content` element (not one of a nested child). */
export function ownBlockContent(blockEl: HTMLElement): HTMLElement | null {
  const all = blockEl.querySelectorAll<HTMLElement>('.block-content')
  for (const c of Array.from(all)) {
    if (c.closest('.ls-block') === blockEl) return c
  }
  return null
}

export function popupOpen(): boolean {
  return !!hostDoc.querySelector('.absolute-modal, #ui__ac')
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Set a textarea's value in a way React (and so Logseq) notices. */
export function setTextareaValue(ta: HTMLTextAreaElement, value: string) {
  const proto = (ta.ownerDocument.defaultView as typeof globalThis).HTMLTextAreaElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(ta, value)
  ta.dispatchEvent(new (ta.ownerDocument.defaultView as typeof globalThis).Event('input', { bubbles: true }))
}
