import '@logseq/libs'
import type { BlockEntity } from '@logseq/libs/dist/LSPlugin'
import { getBlock, getPage, getPageBlocksTree } from './api'

/**
 * Cache of the text each block shows while being edited (what its textarea
 * would contain). Logseq hides some built-in properties and the LOGBOOK
 * drawer from the editor, so we strip those from the raw DB content.
 */

const HIDDEN = new Set([
  'id', 'custom-id', 'custom_id', 'background-color', 'background_color', 'heading', 'collapsed',
  'created-at', 'updated-at', 'last-modified-at', 'created_at', 'last_modified_at',
  'query-table', 'query-properties', 'query-sort-by', 'query-sort-desc', 'ls-type',
  'hl-type', 'hl-page', 'hl-stamp', 'hl-color', 'logseq.macro-name', 'logseq.macro-arguments',
  'logseq.order-list-type', 'logseq.tldraw.page', 'logseq.tldraw.shape',
  'todo', 'doing', 'now', 'later', 'done',
])

const PROP_RE = /^\s*([A-Za-z0-9_.\-]+)::(?:\s.*)?$/

export function displayContent(content: string): string {
  const trimmed = content.trim()
  if (trimmed.startsWith('```') && trimmed.endsWith('```')) return content
  const out: string[] = []
  let inLogbook = false
  for (const line of content.split('\n')) {
    const t = line.trim()
    if (inLogbook) {
      if (t === ':END:') inLogbook = false
      continue
    }
    if (t === ':LOGBOOK:') {
      inLogbook = true
      continue
    }
    const m = PROP_RE.exec(line)
    if (m && HIDDEN.has(m[1].toLowerCase())) continue
    out.push(line)
  }
  return out.join('\n').replace(/\s+$/, '')
}

const cache = new Map<string, string>()

export function setCached(uuid: string, text: string) {
  cache.set(uuid, text)
}

export function getCached(uuid: string): string | undefined {
  return cache.get(uuid)
}

export function invalidate(uuid: string) {
  cache.delete(uuid)
}

export function clearCache() {
  cache.clear()
}

function cacheEntity(b: BlockEntity) {
  if (b && b.uuid && typeof b.content === 'string') cache.set(b.uuid, displayContent(b.content))
  for (const c of (b?.children ?? []) as BlockEntity[]) {
    if (c && typeof c === 'object' && !Array.isArray(c)) cacheEntity(c)
  }
}

/** Keep the cache fresh from DB transactions. */
export function watchDb(): () => void {
  return logseq.DB.onChanged(({ blocks }) => {
    for (const b of blocks ?? []) {
      if (b && b.uuid) {
        if (typeof b.content === 'string') cache.set(b.uuid, displayContent(b.content))
        else cache.delete(b.uuid)
      }
    }
  })
}

async function preloadPageOf(uuid: string) {
  try {
    const b = await getBlock(uuid)
    const pageId = b?.page?.id
    if (!pageId) return
    const page = await getPage(pageId)
    const name = page?.originalName ?? page?.name
    if (!name) return
    const tree = await getPageBlocksTree(name)
    for (const t of tree ?? []) cacheEntity(t)
  } catch (e) {
    console.warn('[pure-vim] preload failed', e)
  }
}

/** Display texts for `uuids`, fetching whatever isn't cached yet. */
export async function textsFor(uuids: string[]): Promise<string[]> {
  let missing = uuids.filter((u) => !cache.has(u))
  if (missing.length > 8) {
    await preloadPageOf(missing[0])
    missing = uuids.filter((u) => !cache.has(u))
  }
  if (missing.length) {
    await Promise.all(
      missing.map(async (u) => {
        try {
          const b = await getBlock(u)
          cache.set(u, b && typeof b.content === 'string' ? displayContent(b.content) : '')
        } catch {
          cache.set(u, '')
        }
      }),
    )
  }
  return uuids.map((u) => cache.get(u) ?? '')
}
