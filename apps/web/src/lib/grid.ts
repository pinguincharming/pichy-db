// Grid editing rules, kept apart from the components so they stay small.
//
// A result is editable when the driver says which table and key it comes from
// (r.edit) and the connection is not read-only. Changes wait in Pending until
// Submit sends them in one batch.

import type { Cell, Conn, Result } from './api'
import type { Change, Pending } from './state'

export type RowRef = { row: number } | { ins: number }

export const isIns = (ref: RowRef): ref is { ins: number } => 'ins' in ref

export const emptyPending = (): Pending => ({ upd: {}, del: {}, ins: [] })

export function canEdit(
  r: Result | undefined,
  conn: Conn | undefined,
): r is Result & { edit: NonNullable<Result['edit']> } {
  return !!(r?.edit && conn && !conn.readOnly)
}

export function editableCol(r: Result, conn: Conn, ci: number): boolean {
  const name = r.edit?.columns[ci]
  if (!name) return false
  return !(conn.kind === 'mongo' && name === '_id') // MongoDB never changes an _id
}

export function cellText(v: Cell | undefined): string {
  if (v === null || v === undefined) return ''
  return typeof v === 'string' ? v : JSON.stringify(v)
}

// Strings, punctuation, and everything else (numbers, true, null) of a JSON text.
const jsonTokens = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s"{}[\],:]+/g

/** Indents a JSON object or array. Numbers stay as written: JSON.parse would round large ones and cut 1.10 to 1.1. */
export function prettyJSON(s: string): string {
  if (!/^\s*[{[]/.test(s)) return s
  try {
    JSON.parse(s)
  } catch {
    return s
  }
  const out: string[] = []
  let depth = 0
  let empty = false // right after an opening bracket
  const line = () => out.push(`\n${'  '.repeat(depth)}`)
  for (const [t] of s.matchAll(jsonTokens)) {
    const closes = t === '}' || t === ']'
    if (closes) depth--
    if (closes ? !empty : empty) line()
    out.push(t === ':' ? ': ' : t)
    empty = t === '{' || t === '['
    if (empty) depth++
    if (t === ',') line()
  }
  return out.join('')
}

/** The top-level fields of a document with their values as JSON text, so large numbers keep every digit. */
export function fieldTexts(doc: string): Map<string, string> {
  const fields = new Map<string, string>()
  let depth = 0
  let key: string | undefined
  let start = 0
  for (const m of doc.matchAll(jsonTokens)) {
    const t = m[0]
    if (depth === 1 && key === undefined && t.startsWith('"')) key = JSON.parse(t) as string
    else if (depth === 1 && t === ':') start = m.index + 1
    else if (depth === 1 && (t === ',' || t === '}') && key !== undefined) {
      fields.set(key, doc.slice(start, m.index).trim())
      key = undefined
    }
    if (t === '{' || t === '[') depth++
    if (t === '}' || t === ']') depth--
  }
  return fields
}

export function cellChange(p: Pending | undefined, ref: RowRef, ci: number): Change | undefined {
  if (!p) return undefined
  const row = isIns(ref) ? p.ins[ref.ins] : p.upd[ref.row]
  return row?.[ci]
}

type Original = { text: string; isNull: boolean; kind: 'none' | 'null' | 'string' | 'json' | 'text' }

/** The cell's value as the editor shows it, plus its JSON type for MongoDB (strings are edited without quotes). */
export function originalFor(r: Result, conn: Conn, ref: RowRef, ci: number): Original {
  if (isIns(ref)) return { text: '', isNull: true, kind: 'none' }
  const doc = conn.kind === 'mongo' ? r.docs?.[ref.row] : undefined
  if (doc !== undefined) {
    const v = fieldTexts(doc).get(r.columns[ci]?.name ?? '')
    if (v === undefined) return { text: '', isNull: true, kind: 'none' }
    if (v === 'null') return { text: '', isNull: true, kind: 'null' }
    if (v.startsWith('"')) return { text: JSON.parse(v), isNull: false, kind: 'string' }
    return { text: v, isNull: false, kind: 'json' }
  }
  const v = r.rows[ref.row]?.[ci]
  const isNull = v === null || v === undefined
  return { text: isNull ? '' : cellText(v), isNull, kind: 'text' }
}

/** What was typed, as the server expects it: text for SQL, relaxed Extended JSON for MongoDB. */
function toWire(conn: Conn, text: string, orig: Original): Cell {
  if (conn.kind !== 'mongo') return text
  if (orig.kind === 'string') return JSON.stringify(text)
  try {
    JSON.parse(text)
    return text
  } catch {
    if (orig.kind === 'json') throw new Error('Not valid JSON. Quote text, e.g. "abc".')
    return JSON.stringify(text) // a new field: plain text means a string
  }
}

/** Returns the pending changes with one cell set (or set back to its original value). */
export function withChange(
  p: Pending,
  r: Result,
  conn: Conn,
  ref: RowRef,
  ci: number,
  text: string,
  isNull: boolean,
): Pending {
  const orig = originalFor(r, conn, ref, ci)
  const next: Pending = { upd: { ...p.upd }, del: { ...p.del }, ins: [...p.ins] }
  const change: Change = isNull
    ? { value: null, text: 'NULL', wire: null }
    : { value: text, text, wire: toWire(conn, text, orig) }
  if (isIns(ref)) {
    next.ins[ref.ins] = { ...next.ins[ref.ins], [ci]: change }
    return next
  }
  const row = { ...next.upd[ref.row] }
  if (isNull === orig.isNull && (isNull || text === orig.text)) delete row[ci]
  else row[ci] = change
  if (Object.keys(row).length) next.upd[ref.row] = row
  else delete next.upd[ref.row]
  return next
}

function rowKey(r: Result, conn: Conn, ri: number): Record<string, Cell> {
  const key: Record<string, Cell> = {}
  for (const k of r.edit?.key ?? []) {
    const ci = r.edit?.columns.indexOf(k) ?? -1
    if (conn.kind === 'mongo') {
      key[k] = fieldTexts(r.docs?.[ri] ?? '{}').get(r.columns[ci]?.name ?? '') ?? null
    } else {
      key[k] = r.rows[ri]?.[ci] ?? null
    }
  }
  return key
}

function values(r: Result, changes: Record<number, Change> | undefined): Record<string, Cell> {
  const out: Record<string, Cell> = {}
  for (const [ci, c] of Object.entries(changes ?? {})) {
    const col = r.edit?.columns[Number(ci)]
    if (col) out[col] = c.wire
  }
  return out
}

export type EditOp = { op: 'update' | 'delete' | 'insert'; key?: Record<string, Cell>; values?: Record<string, Cell> }

export function buildOps(r: Result, conn: Conn, p: Pending): EditOp[] {
  const ops: EditOp[] = []
  for (const [ri, changes] of Object.entries(p.upd)) {
    if (!p.del[Number(ri)]) ops.push({ op: 'update', key: rowKey(r, conn, Number(ri)), values: values(r, changes) })
  }
  for (const ri of Object.keys(p.del)) ops.push({ op: 'delete', key: rowKey(r, conn, Number(ri)) })
  for (const row of p.ins) {
    const v = values(r, row)
    if (Object.keys(v).length) ops.push({ op: 'insert', values: v })
  }
  return ops
}

const leadingComments = /^(?:\s+|(?:--|#)[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/

/**
 * The script that reads result i again after an edit: its own statement, and the USE and SET statements
 * before it, since those decide which database or schema it reads. The rest of the script may write.
 */
export function rereadScript(results: Result[], i: number): string | undefined {
  const own = results[i]?.statement
  if (!own) return undefined
  const session = results
    .slice(0, i)
    .map((r) => r.statement ?? '')
    .filter((s) => /^(?:use|set)\b/i.test(s.replace(leadingComments, '')))
  return [...session, own].join('\n;\n')
}

/** Puts a re-read result in place of result i. The other results keep their unsaved edits. */
export function replaceResult(
  tab: { results: Result[]; pending: Record<number, Pending> },
  i: number,
  reread: Result[],
): { results: Result[]; pending: Record<number, Pending> } {
  const { [i]: _saved, ...pending } = tab.pending
  const last = reread[reread.length - 1]
  return { results: tab.results.map((r, at) => (at === i && last ? last : r)), pending }
}

export function asCSV(r: Result): string {
  const esc = (v: Cell | undefined) => {
    const s = cellText(v)
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return [r.columns.map((c) => esc(c.name)).join(','), ...r.rows.map((row) => row.map(esc).join(','))].join('\n')
}

export function asJSON(r: Result): string {
  if (r.docs?.length) return `[\n${r.docs.map((d) => `  ${d}`).join(',\n')}\n]`
  // Columns that share a name, as in a join, become id, id_2 and so on.
  const names: string[] = []
  for (const { name } of r.columns) {
    let unique = name
    for (let n = 2; names.includes(unique) || (n > 2 && r.columns.some((c) => c.name === unique)); n++)
      unique = `${name}_${n}`
    names.push(unique)
  }
  return JSON.stringify(
    r.rows.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i]]))),
    null,
    2,
  )
}

export const numericTypes = new Set([
  'int2',
  'int4',
  'int8',
  'float4',
  'float8',
  'numeric',
  'oid',
  'money',
  'int',
  'integer',
  'tinyint',
  'smallint',
  'mediumint',
  'bigint',
  'decimal',
  'float',
  'double',
  'real',
  'unsigned int',
  'unsigned bigint',
  'unsigned tinyint',
  'unsigned smallint',
  'unsigned mediumint',
  'smallmoney',
])

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

// Only compare real measurements. SQLite expressions can return numeric strings
// without a declared type. Reject padded codes, non-finite values and mixed data.
export function barScale(r: Result, ci: number) {
  const col = r.columns[ci]
  if (
    !col ||
    r.rows.length < 2 ||
    /(^|[_. ])(id|uuid|key|code|zip|phone|year|postcode|oid)$/i.test(col.name) ||
    /(?:Id|ID)$/.test(col.name) ||
    r.edit?.key.includes(r.edit.columns[ci] ?? '') ||
    (col.type && !numericTypes.has(col.type.toLowerCase().split('(')[0] ?? ''))
  )
    return null
  let min = Infinity,
    max = -Infinity
  for (const row of r.rows) {
    const value = row[ci]
    if (value == null) continue
    if (
      typeof value !== 'number' &&
      (typeof value !== 'string' || value.length > 100 || !/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))
    )
      return null
    const n = Number(value)
    if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return null
    min = Math.min(n, min)
    max = Math.max(n, max)
  }
  if (min >= max) return null
  const low = Math.min(0, min),
    high = Math.max(0, max)
  const zero = (Math.abs(low) / (high - low)) * 100
  return {
    low,
    high,
    zero,
    segment(n: number) {
      const end = ((n - low) / (high - low)) * 100
      return { left: Math.min(zero, end), width: Math.abs(end - zero) }
    },
  }
}

// Group the integer part without rounding decimal strings returned by SQL.
export function displayNumber(text: string) {
  const [integer, fraction] = text.split('.')
  if (!integer || !/^[+-]?\d+(?:\.\d+)?$/.test(text)) return text
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}
