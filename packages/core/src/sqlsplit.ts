// Splitting scripts into statements, and other small SQL text helpers.

/** Which database's syntax the text is in. Nothing set means Postgres. */
export type SplitOptions = {
  /** Backtick identifiers, backslash escapes in strings, # comments. */
  mysql?: boolean
  /** T-SQL [identifiers]. */
  brackets?: boolean
  /** [identifiers] and `identifiers`. */
  sqlite?: boolean
}

const isSpace = (c: string | undefined) => c !== undefined && /\s/u.test(c)
const isIdent = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c)
const isPostgres = (o: SplitOptions) => !o.mysql && !o.brackets && !o.sqlite

/** The comment, string or quoted name that starts at i, with the index of its last character. */
function spanAt(s: string[], i: number, o: SplitOptions): { kind: 'comment' | 'string' | 'name'; end: number } | null {
  const c = s[i]
  if ((c === '-' && s[i + 1] === '-') || (o.mysql && c === '#')) {
    let end = i
    while (end < s.length && s[end] !== '\n') end++
    return { kind: 'comment', end }
  }
  if (c === '/' && s[i + 1] === '*') {
    return { kind: 'comment', end: skipBlockComment(s, i, isPostgres(o) || !!o.brackets) }
  }
  if (c === "'") {
    const escapes = !!o.mysql || (isPostgres(o) && (s[i - 1] === 'E' || s[i - 1] === 'e') && !isIdent(s[i - 2]))
    return { kind: 'string', end: skipQuoted(s, i, "'", escapes) }
  }
  if (c === '"') return { kind: o.mysql ? 'string' : 'name', end: skipQuoted(s, i, '"', !!o.mysql) }
  if ((o.mysql || o.sqlite) && c === '`') return { kind: 'name', end: skipQuoted(s, i, '`', false) }
  if (o.brackets && c === '[') return { kind: 'name', end: skipQuoted(s, i, ']', false) }
  if (o.sqlite && c === '[') {
    const end = s.indexOf(']', i)
    return { kind: 'name', end: end < 0 ? s.length : end }
  }
  if (isPostgres(o) && c === '$' && !isIdent(s[i - 1])) {
    const tag = dollarTag(s, i)
    if (tag) return { kind: 'string', end: skipDollarBody(s, i, tag) }
  }
  return null
}

/**
 * Splits a script on top-level semicolons. Semicolons inside quotes, quoted
 * identifiers, dollar-quoted bodies and comments are skipped. Statements that
 * hold only comments or whitespace are dropped, but not the /*! comments that
 * MySQL runs as code: a mysqldump file is full of them.
 */
export function splitSQL(script: string, o: SplitOptions = {}): string[] {
  const s = [...script]
  const out: string[] = []
  let start = 0
  let hasCode = false

  const flush = (end: number) => {
    if (hasCode) out.push(s.slice(start, end).join('').trim())
    start = end + 1
    hasCode = false
  }

  for (let i = 0; i < s.length; i++) {
    const span = spanAt(s, i, o)
    if (span) {
      if (span.kind !== 'comment' || (o.mysql && isHiddenCode(s, i))) hasCode = true
      i = span.end
    } else if (s[i] === ';') {
      // SQL Server takes everything after "create procedure" as its body, up to the end of the batch.
      // A variable lives until the end of its batch too, so the rest has to go with its "declare".
      if (o.brackets && keepsRest(s.slice(start, i).join(''))) break
      flush(i)
    } else if (!isSpace(s[i])) {
      hasCode = true
    }
  }
  if (start < s.length) flush(s.length)
  return out
}

/** Whether a T-SQL statement declares a variable, or creates or alters something with a body of several statements. */
function keepsRest(stmt: string): boolean {
  const words = [...sqlTokens(stmt, { brackets: true })].map((t) => (t.kind === 'word' ? t.text : ''))
  const start = words.slice(0, 4).join(' ')
  return (
    words.includes('declare') || /^(?:create|alter|create or alter) (?:proc|procedure|function|trigger)\b/.test(start)
  )
}

export type SqlToken = { kind: 'word' | 'name' | 'string' | 'number' | 'mark'; text: string }

/**
 * Cuts a statement into tokens and leaves out comments. Words come in lower case, quoted names and strings as
 * written, so a column called "update" is not taken for the keyword.
 */
export function* sqlTokens(stmt: string, o: SplitOptions = {}): Generator<SqlToken> {
  const s = [...stmt]
  // Outside Postgres @x is a variable and #x a temp table, so they belong to the word.
  const isWord = (c: string | undefined) => isIdent(c) || c === '$' || (!isPostgres(o) && (c === '@' || c === '#'))
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    const span = spanAt(s, i, o)
    if (span) {
      if (span.kind !== 'comment') yield { kind: span.kind, text: s.slice(i, span.end + 1).join('') }
      i = span.end
    } else if (/\d/.test(c) || (o.brackets && c === '$' && /[\d.]/.test(s[i + 1] ?? ''))) {
      // T-SQL reads "1update" as 1 and update, so a number ends where it stops being one. It takes "0e" and "$1" too.
      const number = /^(?:0x[\da-f]*|\$[\d.]+|\d+(?:\.\d*)?(?:e[+-]?\d*)?)/i
      const text = number.exec(s.slice(i, i + 100).join(''))?.[0] ?? c
      yield { kind: 'number', text }
      i += text.length - 1
    } else if (isWord(c)) {
      let end = i
      while (isWord(s[end + 1])) end++
      yield {
        kind: 'word',
        text: s
          .slice(i, end + 1)
          .join('')
          .toLowerCase(),
      }
      i = end
    } else if (!isSpace(c)) {
      yield { kind: 'mark', text: c }
    }
  }
}

/** Returns the index of the closing '/'. Block comments nest in Postgres and SQL Server, not in MySQL and SQLite. */
function skipBlockComment(s: string[], i: number, nested: boolean): number {
  let depth = 0
  for (; i < s.length; i++) {
    if (s[i] === '/' && s[i + 1] === '*' && (nested || depth === 0)) {
      depth++
      i++
    } else if (s[i] === '*' && s[i + 1] === '/') {
      depth--
      i++
      if (depth === 0) return i
    }
  }
  return s.length
}

/** Returns the index of the closing quote. A doubled quote is an escaped quote; with backslash escapes so is \'. */
function skipQuoted(s: string[], i: number, q: string, backslash: boolean): number {
  for (i++; i < s.length; i++) {
    if (backslash && s[i] === '\\') i++
    else if (s[i] === q && s[i + 1] === q) i++
    else if (s[i] === q) return i
  }
  return s.length
}

/** Reads a $tag$ opener at i. $1 style parameters are not openers. */
function dollarTag(s: string[], i: number): string | null {
  let j = i + 1
  while (j < s.length && isIdent(s[j])) j++
  if (j >= s.length || s[j] !== '$') return null
  const tag = s.slice(i, j + 1).join('')
  if (tag.length > 2 && /\d/.test(tag[1] ?? '')) return null
  return tag
}

function skipDollarBody(s: string[], i: number, tag: string): number {
  const n = [...tag].length
  for (let j = i + n; j + n <= s.length; j++) {
    if (s.slice(j, j + n).join('') === tag) return j + n - 1
  }
  return s.length
}

/** The first word of a statement in lower case, after leading comments and opening parentheses. */
export function firstKeyword(stmt: string, o: SplitOptions = {}): string {
  for (const t of sqlTokens(stmt, o)) {
    if (t.kind === 'mark' && t.text === '(') continue
    return t.kind === 'word' ? t.text : ''
  }
  return ''
}

/** Whether the comment at i is one that MySQL (/*!) or MariaDB (/*M!) runs as code. */
const isHiddenCode = (s: string[], i: number) => /^\/\*M?!/i.test(s.slice(i, i + 4).join(''))

/**
 * Whether a MySQL statement starts with a comment that MySQL runs as code, such as
 * /*!80000 delete from t where id in *\/ (select 1). Its first word is then not what the server sees.
 */
export function startsWithHiddenCode(stmt: string): boolean {
  const s = [...stmt]
  for (let i = 0; i < s.length; i++) {
    if (isSpace(s[i]) || s[i] === '(') continue
    const span = spanAt(s, i, { mysql: true })
    if (span?.kind !== 'comment') return false
    if (isHiddenCode(s, i)) return true
    i = span.end
  }
  return false
}

/** The verb of a WITH statement, after its list of queries, or the first word of any other statement. */
export function mainVerb(stmt: string, o: SplitOptions = {}): string {
  const first = firstKeyword(stmt, o)
  if (first !== 'with') return first
  let depth = 0
  let name = false // the next word names a query
  for (const t of sqlTokens(stmt, o)) {
    if (t.text === '(' && t.kind === 'mark') depth++
    else if (t.text === ')' && t.kind === 'mark') depth--
    else if (depth) continue
    else if (t.kind === 'word' && (t.text === 'with' || t.text === 'recursive') && !name) name = true
    else if (t.kind === 'word' && t.text === 'recursive') continue
    else if (t.text === ',' && t.kind === 'mark') name = true
    else if (name) name = false
    else if (t.kind === 'word' && !['as', 'not', 'materialized'].includes(t.text)) return t.text
  }
  return ''
}

/** Splits a T-SQL script on GO lines (as SSMS does) and on semicolons. */
export function splitTSQL(script: string): string[] {
  return script.split(/^[ \t]*go[ \t]*$/im).flatMap((batch) => splitSQL(batch, { brackets: true }))
}

/**
 * Splits a possibly quoted, dotted name such as `shop`.`users`,
 * [dbo].[Orders] or main."my table" into its parts.
 */
export function splitQualified(name: string): string[] {
  const r = [...name.trim()]
  const parts: string[] = []
  const closers: Record<string, string> = { '"': '"', '`': '`', '[': ']' }
  let i = 0
  while (i < r.length) {
    while (r[i] === ' ' || r[i] === '\t') i++
    let part = ''
    const close = closers[r[i] ?? '']
    if (close) {
      i++
      for (;;) {
        if (i >= r.length) throw new Error(`unterminated quote in ${JSON.stringify(name)}`)
        if (r[i] === close) {
          if (r[i + 1] === close) {
            part += close
            i += 2
            continue
          }
          i++
          break
        }
        part += r[i]
        i++
      }
    } else {
      while (i < r.length && r[i] !== '.' && r[i] !== ' ') part += r[i++]
    }
    while (r[i] === ' ') i++
    if (!part) throw new Error(`bad name ${JSON.stringify(name)}`)
    parts.push(part)
    if (i < r.length) {
      if (r[i] !== '.') throw new Error(`bad name ${JSON.stringify(name)}`)
      i++
      if (i >= r.length) throw new Error(`bad name ${JSON.stringify(name)}`)
    }
  }
  if (!parts.length) throw new Error('name a table')
  return parts
}
