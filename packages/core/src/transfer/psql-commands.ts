// psql runs lines such as "\! command" as programs on this computer. An
// imported .sql file should only hold SQL, so this looks for psql commands the
// way psql finds them: a backslash outside of strings, quoted names, comments
// and COPY data.

import { createReadStream } from 'node:fs'

/** Commands that only change a setting or print text, with what may follow them. */
const plain = /^[^`\\]*$/
const harmless: Record<string, RegExp> = {
  restrict: plain,
  unrestrict: plain,
  set: plain,
  unset: plain,
  echo: plain,
  encoding: plain,
  timing: plain,
  pset: plain,
}
// Only a database name, as pg_dump writes it. A host would get the target's password.
harmless.connect = /^\s+(?:-reuse-previous=on\s+"dbname='[^'"`\\]*'"|"[^"`\\=:]*"|[\w.$-]+)\s*$/
harmless.c = harmless.connect

/** Lines end at \n only, as for psql. Node's readline also cuts at other characters. */
async function* linesOf(path: string): AsyncGenerator<string> {
  let rest = ''
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop() ?? ''
    yield* lines
  }
  if (rest) yield rest
}

const copyIn = /^\s*copy\b[\s\S]*\bfrom\s+stdin\b/i

/**
 * Throws for a file with a psql command that could run programs or read other files, and names its line.
 * Returns the names of the harmless commands it found.
 */
export async function checkPsqlCommands(path: string): Promise<Set<string>> {
  const found = new Set<string>()
  let lineNumber = 0
  /** The quote we are in: ' " or a $tag$. */
  let quote = ''
  let escapes = false
  let alwaysEscapes = false
  /** The last string had backslash escapes: a string that continues it has them too. */
  let continues = false
  let comment = 0
  let copying = false
  /** The statement so far, with strings and comments left out, to tell when COPY data starts. */
  let code = ''
  let startCopy = false

  const refuse = (what: string): never => {
    throw new Error(
      `line ${lineNumber} of the file runs the psql command ${what}, which can run programs or read files on this computer. Remove that line, or run the file with psql yourself.`,
    )
  }

  for await (const line of linesOf(path)) {
    lineNumber++
    if (copying) {
      if (line === '\\.' || line === '\\.\r') copying = false
      // When COPY fails, psql reads the data as SQL. pg_dump writes only the escapes below.
      const odd = /\\\S*/.exec(line.includes('\\') ? line.replace(/\\[bfnrtvN\\.0-7x]/g, '') : '')
      if (odd) refuse(odd[0])
      continue
    }
    // Old dumps turn this off, and then every string has backslash escapes.
    if (
      /standard_conforming_strings/i.test(line) &&
      !/^\s*set\s+standard_conforming_strings\s*(?:=|to)\s*on\s*;\s*$/i.test(line)
    ) {
      alwaysEscapes = true
    }
    for (let i = 0; i < line.length; i++) {
      const c = line[i] as string
      if (comment) {
        if (line.startsWith('*/', i)) {
          comment--
          i++
        } else if (line.startsWith('/*', i)) {
          comment++
          i++
        }
      } else if (quote) {
        if (escapes && c === '\\') i++
        else if (quote.length === 1 ? c === quote : line.startsWith(quote, i)) {
          continues = escapes
          i += quote.length - 1
          quote = ''
        }
      } else if (line.startsWith('--', i)) {
        while (i < line.length && line[i] !== '\r') i++
      } else if (line.startsWith('/*', i)) {
        comment = 1
        i++
      } else if (c === "'") {
        quote = c
        escapes = alwaysEscapes || continues || /(?:^|[^\w$\u0080-\uffff])e$/i.test(line.slice(Math.max(0, i - 2), i))
      } else if (c === '"') {
        quote = c
        escapes = false
      } else if (c === '$' && !/[\w$\u0080-\uffff]/.test(line[i - 1] ?? '')) {
        const tag = /^\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/i.exec(line.slice(i, i + 200))?.[0]
        if (tag) {
          quote = tag
          escapes = false
          i += tag.length - 1
        }
      } else if (c === '\\') {
        const [, name = '', rest = ''] = /^\\([^\s\\]*)([\s\S]*)$/.exec(line.slice(i)) ?? []
        if (!harmless[name]?.test(rest)) refuse(`\\${name}`)
        found.add(name)
        break
      } else {
        if (c === ';') {
          startCopy = copyIn.test(code)
          code = ''
        } else if (code.length < 200_000) {
          code += c
        }
        if (!/\s/.test(c)) continues = false
      }
    }
    code += '\n'
    if (startCopy) copying = true
    startCopy = false
  }
  return found
}

/**
 * Whether this psql knows \restrict, which makes it refuse every other command. Fixed releases of August 2025
 * brought it to all supported versions.
 */
export function knowsRestrict(version: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(version)
  if (!m) return false
  const since: Record<number, number> = { 13: 22, 14: 19, 15: 14, 16: 10, 17: 6 }
  const major = Number(m[1])
  return major >= 18 || Number(m[2]) >= (since[major] ?? Number.POSITIVE_INFINITY)
}
