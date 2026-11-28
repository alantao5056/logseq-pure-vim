import '@logseq/libs'
import type { BlockEntity, PageEntity } from '@logseq/libs/dist/LSPlugin'
import { hostWin } from './host'

/**
 * Logseq exports its plugin API on the main window as `logseq.api.*`.
 * Calling it directly is synchronous, which avoids a postMessage round trip
 * per call (the main source of latency when moving between blocks).
 * Falls back to the regular async plugin API if it isn't there.
 */
const host: Record<string, (...args: unknown[]) => any> | undefined = (hostWin as any).logseq?.api

/** Options must be host-realm objects or Logseq's `bean/->clj` ignores them. */
function opts(o: Record<string, unknown>): unknown {
  return hostWin.JSON.parse(JSON.stringify(o))
}

function hostCall<T>(name: string, ...args: unknown[]): { ok: true; value: T } | { ok: false } {
  const fn = host?.[name]
  if (typeof fn !== 'function') return { ok: false }
  try {
    return { ok: true, value: fn(...args) as T }
  } catch (e) {
    console.warn(`[pure-vim] logseq.api.${name} failed, using plugin API`, e)
    return { ok: false }
  }
}

export async function getBlock(uuid: string, includeChildren = false): Promise<BlockEntity | null> {
  const r = hostCall<BlockEntity | null>('get_block', uuid, opts({ includeChildren }))
  if (r.ok) return r.value ?? null
  return (await logseq.Editor.getBlock(uuid, { includeChildren })) ?? null
}

export async function getPage(id: number): Promise<PageEntity | null> {
  const r = hostCall<PageEntity | null>('get_page', id)
  if (r.ok) return r.value ?? null
  return (await logseq.Editor.getPage(id)) ?? null
}

export async function getPageBlocksTree(name: string): Promise<BlockEntity[]> {
  const r = hostCall<BlockEntity[] | null>('get_page_blocks_tree', name)
  if (r.ok) return r.value ?? []
  return (await logseq.Editor.getPageBlocksTree(name)) ?? []
}

export async function editBlock(uuid: string, pos: number): Promise<void> {
  const r = hostCall('edit_block', uuid, opts({ pos }))
  if (!r.ok) await logseq.Editor.editBlock(uuid, { pos })
}

export async function updateBlock(uuid: string, content: string): Promise<void> {
  const r = hostCall('update_block', uuid, content, opts({}))
  if (!r.ok) await logseq.Editor.updateBlock(uuid, content)
}

export async function removeBlock(uuid: string): Promise<void> {
  const r = hostCall('remove_block', uuid, opts({}))
  if (!r.ok) await logseq.Editor.removeBlock(uuid)
}

export async function moveBlockBefore(src: string, target: string): Promise<void> {
  const r = hostCall('move_block', src, target, opts({ before: true }))
  if (!r.ok) await logseq.Editor.moveBlock(src, target, { before: true })
}

export async function insertBlock(
  target: string,
  content: string,
  o: { sibling: boolean; before?: boolean },
): Promise<BlockEntity | null> {
  const full = { sibling: o.sibling, before: !!o.before, focus: false }
  const r = hostCall<BlockEntity | null>('insert_block', target, content, opts(full))
  if (r.ok) return r.value ?? null
  return (await logseq.Editor.insertBlock(target, content, full)) ?? null
}

export async function invokeCommand(cmd: string): Promise<void> {
  const r = hostCall('invoke_external_command', cmd)
  if (!r.ok) await (logseq.App as any).invokeExternalCommand(cmd)
}
