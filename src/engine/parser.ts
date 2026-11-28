/**
 * Turns a sequence of key tokens into a command.
 *
 * Tokens are single characters ("d", "w", "$") or named keys in angle
 * brackets ("<Esc>", "<CR>", "<BS>", "<C-r>", "<Left>", ...).
 */

export interface Motion {
  key: string // canonical motion name, e.g. "w", "gg", "f"
  arg?: string // char for f/t/F/T
}

export interface TextObj {
  kind: 'i' | 'a'
  ch: string
}

export interface Cmd {
  count: number // 0 = no count given
  op?: string // d c y g~ gu gU
  motion?: Motion
  textobj?: TextObj
  linewise?: boolean // dd / cc / yy / g~~ ...
  action?: string // x X D C s S Y p P J gJ r ~ i a I A o O u <C-r> v V . <Esc> ...
  arg?: string // char for r
}

export type ParseResult = { status: 'pending' } | { status: 'invalid' } | { status: 'ok'; cmd: Cmd }

const SIMPLE_MOTIONS = new Set([
  'h', 'j', 'k', 'l', 'w', 'W', 'b', 'B', 'e', 'E', '0', '^', '$', 'G', ';', ',', '|', '+', '-', '_',
  '%', '{', '}', '<CR>', '<BS>', '<Space>', '<Left>', '<Right>', '<Up>', '<Down>', '<Home>', '<End>',
])
const G_MOTIONS = new Set(['g', 'e', 'E', '_', 'j', 'k', '0', '$', '^'])
const FIND = new Set(['f', 'F', 't', 'T'])

const NORMAL_ACTIONS = new Set([
  'x', 'X', 'D', 'C', 's', 'S', 'Y', 'p', 'P', 'J', '~', 'i', 'a', 'I', 'A', 'o', 'O', 'u', '<C-r>',
  'v', 'V', '.', '<Esc>', '<Del>',
])
const VISUAL_ACTIONS = new Set([
  'd', 'x', 'X', 'D', '<Del>', 'c', 's', 'C', 'S', 'R', 'y', 'Y', 'p', 'P', 'J', '~', 'u', 'U', 'o',
  'O', 'v', 'V', 'I', 'A', '<Esc>',
])

const isCountStart = (t: string) => t.length === 1 && t >= '1' && t <= '9'
const isDigit = (t: string) => t.length === 1 && t >= '0' && t <= '9'
const isChar = (t: string | undefined) => t !== undefined && (t.length === 1 || t === '<Space>' || t === '<Tab>')
const charOf = (t: string) => (t === '<Space>' ? ' ' : t === '<Tab>' ? '\t' : t)

function readCount(tokens: string[], i: number): [number, number] {
  if (i >= tokens.length || !isCountStart(tokens[i])) return [0, i]
  let n = 0
  while (i < tokens.length && isDigit(tokens[i])) {
    n = n * 10 + Number(tokens[i])
    i++
  }
  return [n, i]
}

/** Parse a motion starting at tokens[i]. */
function parseMotion(tokens: string[], i: number): { status: 'pending' } | { status: 'invalid' } | { status: 'ok'; motion: Motion; next: number } {
  const t = tokens[i]
  if (t === undefined) return { status: 'pending' }
  if (SIMPLE_MOTIONS.has(t)) return { status: 'ok', motion: { key: t }, next: i + 1 }
  if (t === 'g') {
    const u = tokens[i + 1]
    if (u === undefined) return { status: 'pending' }
    if (G_MOTIONS.has(u)) return { status: 'ok', motion: { key: 'g' + u }, next: i + 2 }
    return { status: 'invalid' }
  }
  if (FIND.has(t)) {
    const u = tokens[i + 1]
    if (u === undefined) return { status: 'pending' }
    if (!isChar(u)) return { status: 'invalid' }
    return { status: 'ok', motion: { key: t, arg: charOf(u) }, next: i + 2 }
  }
  return { status: 'invalid' }
}

function parseOperator(tokens: string[], i: number): { op: string; next: number } | 'pending' | null {
  const t = tokens[i]
  if (t === 'd' || t === 'c' || t === 'y') return { op: t, next: i + 1 }
  if (t === 'g') {
    const u = tokens[i + 1]
    if (u === undefined) return 'pending'
    if (u === '~' || u === 'u' || u === 'U') return { op: 'g' + u, next: i + 2 }
  }
  return null
}

const Z_KEYS: Record<string, string> = { z: 'zz', t: 'zt', b: 'zb', '.': 'z.', '-': 'z-', '<CR>': 'z<CR>' }

/** zz zt zb z. z- z<CR> */
function parseZ(tokens: string[], i: number, count: number): ParseResult | null {
  const u = tokens[i + 1]
  if (u === undefined) return { status: 'pending' }
  const action = Z_KEYS[u]
  if (!action) return { status: 'invalid' }
  return { status: 'ok', cmd: { count, action } }
}

export function parseNormal(tokens: string[]): ParseResult {
  if (!tokens.length) return { status: 'pending' }
  if (tokens[tokens.length - 1] === '<Esc>' && tokens.length > 1) return { status: 'invalid' }
  const [count, i] = readCount(tokens, 0)
  const t = tokens[i]
  if (t === undefined) return { status: 'pending' }

  const op = parseOperator(tokens, i)
  if (op === 'pending') return { status: 'pending' }
  if (op) {
    const [count2, j] = readCount(tokens, op.next)
    const total = count || count2 ? (count || 1) * (count2 || 1) : 0
    const u = tokens[j]
    if (u === undefined) return { status: 'pending' }
    // doubled operator: dd cc yy g~~ g~g~ guu gugu gUU gUgU
    const opChar = op.op[op.op.length - 1]
    if (u === opChar || (op.op.length === 2 && u === 'g' && tokens[j + 1] === opChar)) {
      return { status: 'ok', cmd: { count: total, op: op.op, linewise: true } }
    }
    if (op.op.length === 2 && u === 'g' && tokens[j + 1] === undefined) return { status: 'pending' }
    if (u === 'i' || u === 'a') {
      const ch = tokens[j + 1]
      if (ch === undefined) return { status: 'pending' }
      return { status: 'ok', cmd: { count: total, op: op.op, textobj: { kind: u, ch } } }
    }
    const m = parseMotion(tokens, j)
    if (m.status !== 'ok') return m
    return { status: 'ok', cmd: { count: total, op: op.op, motion: m.motion } }
  }

  if (t === 'r') {
    const u = tokens[i + 1]
    if (u === undefined) return { status: 'pending' }
    if (!isChar(u)) return { status: 'invalid' }
    return { status: 'ok', cmd: { count, action: 'r', arg: charOf(u) } }
  }
  if (t === 'g') {
    const u = tokens[i + 1]
    if (u === undefined) return { status: 'pending' }
    if (u === 'J') return { status: 'ok', cmd: { count, action: 'gJ' } }
    if (u === 'I') return { status: 'ok', cmd: { count, action: 'gI' } }
  }
  if (t === 'z') {
    const z = parseZ(tokens, i, count)
    if (z) return z
  }
  if (NORMAL_ACTIONS.has(t)) return { status: 'ok', cmd: { count, action: t } }

  const m = parseMotion(tokens, i)
  if (m.status !== 'ok') return m
  return { status: 'ok', cmd: { count, motion: m.motion } }
}

export function parseVisual(tokens: string[]): ParseResult {
  if (!tokens.length) return { status: 'pending' }
  const [count, i] = readCount(tokens, 0)
  const t = tokens[i]
  if (t === undefined) return { status: 'pending' }
  if (t === 'r') {
    const u = tokens[i + 1]
    if (u === undefined) return { status: 'pending' }
    if (!isChar(u)) return { status: 'invalid' }
    return { status: 'ok', cmd: { count, action: 'r', arg: charOf(u) } }
  }
  if (t === 'i' || t === 'a') {
    const ch = tokens[i + 1]
    if (ch === undefined) return { status: 'pending' }
    return { status: 'ok', cmd: { count, textobj: { kind: t, ch } } }
  }
  if (t === 'g') {
    const u = tokens[i + 1]
    if (u === undefined) return { status: 'pending' }
    if (u === 'J') return { status: 'ok', cmd: { count, action: 'gJ' } }
    if (u === '~' || u === 'u' || u === 'U') return { status: 'ok', cmd: { count, action: 'g' + u } }
  }
  if (t === 'z') {
    const z = parseZ(tokens, i, count)
    if (z) return z
  }
  if (VISUAL_ACTIONS.has(t)) return { status: 'ok', cmd: { count, action: t } }
  const m = parseMotion(tokens, i)
  if (m.status !== 'ok') return m
  return { status: 'ok', cmd: { count, motion: m.motion } }
}
