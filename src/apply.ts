import '@logseq/libs'
import type { BlockEntity } from '@logseq/libs/dist/LSPlugin'
import type { Op } from './engine/doc'
import { getBlock, insertBlock, moveBlockBefore, removeBlock, updateBlock } from './api'
import { invalidate, setCached } from './blocks'
import { editingTextarea, setTextareaValue, uuidOfTextarea } from './host'

/** Replays engine ops on the Logseq graph. `uuids` is kept in sync with the model. */
export async function applyOps(ops: Op[], uuids: string[]) {
  for (const op of ops) {
    switch (op.t) {
      case 'set':
        await setBlockText(uuids[op.i], op.text)
        break
      case 'del':
        for (let k = op.j; k >= op.i; k--) await flatDelete(uuids[k])
        uuids.splice(op.i, op.j - op.i + 1)
        break
      case 'ins': {
        const created = await insertFlat(uuids, op.index, op.texts)
        uuids.splice(op.index, 0, ...created)
        break
      }
    }
  }
}

async function setBlockText(uuid: string, text: string) {
  const ta = editingTextarea()
  if (ta && uuidOfTextarea(ta) === uuid) {
    if (ta.value !== text) setTextareaValue(ta, text)
  } else {
    // save-block re-attaches hidden built-in properties (id::, collapsed::)
    await updateBlock(uuid, text)
  }
  setCached(uuid, text)
}

function childUuids(b: BlockEntity): string[] {
  return ((b.children ?? []) as Array<BlockEntity | [string, string]>)
    .map((c) => (Array.isArray(c) ? c[1] : c.uuid))
    .filter(Boolean)
}

/** Delete one block but keep its children: they move up into its place. */
async function flatDelete(uuid: string) {
  const b = await getBlock(uuid, true)
  if (!b) return
  for (const c of childUuids(b)) {
    await moveBlockBefore(c, uuid)
  }
  await removeBlock(uuid)
  invalidate(uuid)
}

async function parentId(uuid: string): Promise<number | undefined> {
  const b = await getBlock(uuid)
  return b?.parent?.id
}

/**
 * Insert blocks so they appear at flat position `index`: right after
 * uuids[index-1] in visible order. If that block's children are visible,
 * "right after" means becoming its first child.
 */
async function insertFlat(uuids: string[], index: number, texts: string[]): Promise<string[]> {
  const created: string[] = []
  if (index === 0) {
    const target = uuids[0]
    for (const t of texts) {
      const nb = await insertBlock(target, t, { sibling: true, before: true })
      if (nb) {
        created.push(nb.uuid)
        setCached(nb.uuid, t)
      }
    }
    return created
  }
  const prev = uuids[index - 1]
  const next = uuids[index]
  let first: BlockEntity | null = null
  if (next) {
    const prevBlock = await getBlock(prev)
    if (prevBlock && (await parentId(next)) === prevBlock.id) {
      first = await insertBlock(next, texts[0], { sibling: true, before: true })
    }
  }
  if (!first) first = await insertBlock(prev, texts[0], { sibling: true })
  if (!first) return created
  created.push(first.uuid)
  let last = first.uuid
  for (const t of texts.slice(1)) {
    const nb = await insertBlock(last, t, { sibling: true })
    if (!nb) break
    created.push(nb.uuid)
    last = nb.uuid
  }
  for (let k = 0; k < created.length; k++) setCached(created[k], texts[k])
  return created
}
