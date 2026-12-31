// Editing rows in the results grid.
//
// A driver marks a Result as editable by setting Result.edit, when the rows
// come from one table (or collection) and every row can be found again by its
// key. The UI then sends Changes back, which the driver applies in one
// transaction through Driver.apply.

import { type SqlToken, sqlTokens } from './sqlsplit.ts'
import type { Cell, Changes, Column, EditInfo, EditOp } from './types.ts'

/** What differs between SQL databases when writing edits. */
export type SqlDialect = {
  quote: (ident: string) => string
  /** Placeholder for parameter n, starting at 1, which will hold value. */
  param: (n: number, value?: SqlArg) => string
}

const quoteWith = (open: string, close: string) => (s: string) => open + s.replaceAll(close, close + close) + close

export const dialects = {
  postgres: { quote: quoteWith('"', '"'), param: (n) => `$${n}` },
  mysql: { quote: quoteWith('`', '`'), param: () => '?' },
  sqlite: { quote: quoteWith('"', '"'), param: () => '?' },
  sqlserver: { quote: quoteWith('[', ']'), param: (n) => `@p${n}` },
} satisfies Record<string, SqlDialect>

/** What travels as a parameter: a cell as the grid sent it, or the bytes or number it stands for. */
export type SqlArg = Cell | Uint8Array | bigint
type SqlOp = { op: EditOp['op']; key?: Record<string, SqlArg>; values?: Record<string, SqlArg> }

const sorted = (m: Record<string, unknown> | undefined) => Object.keys(m ?? {}).sort()

/**
 * Turns one op into a statement. object must already be a valid, quoted table
 * reference (callers check it exists); column names are quoted here and values
 * always travel as parameters.
 */
export function buildEdit<T extends SqlArg = Cell>(
  d: SqlDialect,
  object: string,
  op: SqlOp & { key?: Record<string, T>; values?: Record<string, T> },
): { sql: string; args: (T | null)[] } {
  const args: (T | null)[] = []
  const next = (v: T | null) => {
    args.push(v)
    return d.param(args.length, v)
  }
  const where = () => {
    const keys = sorted(op.key)
    if (!keys.length) throw new Error('a row to change needs its key')
    const parts = keys.map((k) => {
      const v = op.key?.[k] ?? null
      return v === null ? `${d.quote(k)} is null` : `${d.quote(k)} = ${next(v)}`
    })
    return ` where ${parts.join(' and ')}`
  }
  switch (op.op) {
    case 'update': {
      const keys = sorted(op.values)
      if (!keys.length) throw new Error('an update needs at least one value')
      const sets = keys.map((k) => `${d.quote(k)} = ${next(op.values?.[k] ?? null)}`)
      return { sql: `update ${object} set ${sets.join(', ')}${where()}`, args }
    }
    case 'delete':
      return { sql: `delete from ${object}${where()}`, args }
    case 'insert': {
      const keys = sorted(op.values)
      if (!keys.length) throw new Error('fill in at least one column of the new row')
      const cols = keys.map((k) => d.quote(k))
      const vals = keys.map((k) => next(op.values?.[k] ?? null))
      return { sql: `insert into ${object} (${cols.join(', ')}) values (${vals.join(', ')})`, args }
    }
  }
  throw new Error(`unknown edit ${JSON.stringify((op as SqlOp).op)}`)
}

/**
 * Makes sure an update or delete hit exactly one row, so a key that is not
 * unique after all never changes more than the user saw.
 */
export function checkAffected(i: number, op: EditOp, n: number) {
  if (op.op === 'insert' || n === 1) return
  throw new Error(`change ${i + 1} (${op.op}) matched ${n} rows instead of 1, nothing was saved`)
}

export function editSummary(c: Changes): string {
  const count = { update: 0, insert: 0, delete: 0 }
  for (const op of c.ops) count[op.op]++
  const words = { update: 'updated', insert: 'inserted', delete: 'deleted' }
  return (['update', 'insert', 'delete'] as const)
    .filter((k) => count[k] > 0)
    .map((k) => `${words[k]} ${count[k]}`)
    .join(', ')
}

// One identifier: plain, "quoted", `backticked` or [bracketed].
const backticked = '`[^`]+`'
const ident = String.raw`(?:[\w$]+|"[^"]+"|${backticked}|\[[^\]]+\])`

// "select <list> from <table> [alias] [where|order|limit ...]", the shape a
// grid can write back to. Joins, grouping and set operations are ruled out separately.
const simpleSelectRE = new RegExp(
  String.raw`^\s*select\s+(?:top\s*\(?\s*\d+\s*\)?\s+)?([\s\S]+?)\s+from\s+(${ident}(?:\s*\.\s*${ident})*)(?:\s+(?:as\s+)?([\w$]+))?\s*(?:(?:where|order|limit|offset|fetch)\b[\s\S]*)?;?\s*$`,
  'i',
)
const selectItemRE = new RegExp(String.raw`^(?:[\w$]+\s*\.\s*)?(?:\*|[\w$]+|"[^"]+"|${backticked}|\[[^\]]+\])$`)
const notSimpleRE = /\b(join|union|intersect|except|group\s+by|having|distinct|window|over)\b/i

/**
 * The table a plain single-table SELECT reads, as written in the statement.
 * Drivers without per-column table information use it to decide whether a
 * result is editable.
 */
export function singleTableSelect(stmt: string): string | null {
  const m = simpleSelectRE.exec(stmt)
  if (!m || notSimpleRE.test(stmt)) return null
  const alias = (m[3] ?? '').toLowerCase()
  if (['where', 'order', 'limit', 'offset', 'fetch'].includes(alias)) return null
  // The select list may only name columns: *, t.*, col, t.col.
  for (const item of (m[1] ?? '').split(',')) {
    if (!selectItemRE.test(item.trim())) return null
  }
  return (m[2] ?? '').trim()
}

const unquoted = (t: SqlToken) => (t.kind === 'name' ? t.text.slice(1, -1).replaceAll('""', '"') : t.text)
const fromEnds = 'where group having window order limit offset fetch for union intersect except'.split(' ')

/**
 * Whether a Postgres select reads every table at most once. Postgres tells which table and column a value comes
 * from, but not which copy of the table: in a self join the manager's name would be saved on the employee's row.
 * Only what the rows come from counts, not subqueries in the select list or in conditions.
 */
export function readsTablesOnce(stmt: string): boolean {
  const tokens = [...sqlTokens(stmt)]
  const seen = new Set<string>()
  /** One entry per open parenthesis. table: a table name comes next. aside: a subquery the rows do not come from. */
  const levels = [{ select: false, from: false, table: false, aside: false }]
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as SqlToken
    const level = levels[levels.length - 1]
    if (!level) return false
    if (t.kind === 'mark' && t.text === '(') {
      const aside = level.aside || (level.select && !level.table)
      levels.push({ select: false, from: level.table, table: level.table, aside })
      level.table = false
    } else if (t.kind === 'mark' && t.text === ')') {
      levels.pop()
    } else if (t.kind === 'word' && t.text === 'select') {
      Object.assign(level, { select: true, from: false, table: false })
    } else if (level.table && t.kind === 'word' && ['values', 'with'].includes(t.text)) {
      Object.assign(level, { from: false, table: false })
    } else if (t.kind === 'word' && t.text === 'table' && !level.select) {
      level.table = true
    } else if (level.table && (t.kind === 'word' || t.kind === 'name')) {
      if (t.kind === 'word' && ['only', 'lateral'].includes(t.text)) continue
      while (tokens[i + 1]?.text === '.' && tokens[i + 2]) i += 2
      level.table = false
      const name = unquoted(tokens[i] as SqlToken)
      if (level.aside || tokens[i + 1]?.text === '(') continue // a function is not a table
      if (seen.has(name)) return false
      seen.add(name)
    } else if (t.kind === 'word' && t.text === 'from' && level.select) {
      if (tokens[i - 1]?.text !== 'distinct') Object.assign(level, { from: true, table: true })
    } else if (level.from && (t.text === 'join' || (t.kind === 'mark' && t.text === ','))) {
      level.table = true
    } else if (level.from && t.kind === 'word' && fromEnds.includes(t.text)) {
      level.from = false
    }
  }
  return true
}

/**
 * EditInfo for a result read from one table, given the table's columns and
 * primary key. Null when a key column is missing from the result, since such
 * rows cannot be found again.
 */
export function editInfoFor(
  object: string,
  database: string,
  result: Column[],
  tableCols: string[],
  pk: string[],
): EditInfo | undefined {
  if (!pk.length) return undefined
  const find = (name: string) => tableCols.find((c) => c.toLowerCase() === name.toLowerCase()) ?? ''
  const seen = new Set<string>()
  const columns = result.map((c) => {
    let col = find(c.name)
    if (col && seen.has(col)) col = '' // the same column twice: only the first copy is editable
    seen.add(col)
    return col
  })
  if (!pk.every((k) => columns.includes(k))) return undefined
  return { object, ...(database ? { database } : {}), key: pk, columns }
}
