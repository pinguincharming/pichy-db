// Postgres copy, dump and import through pg_dump, pg_restore and psql, which
// must be on PATH.

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough, Readable, type Writable } from 'node:stream'
import pg from 'pg'
import { pgConfig, pgError } from '../drivers/postgres.ts'
import { sameServer } from '../localtarget.ts'
import { checkPsqlCommands, knowsRestrict, restrictCommands } from './psql-commands.ts'
import type { CopyOptions, CopyReport, Log } from './types.ts'

const quoteIdent = (s: string) => `"${s.replaceAll('"', '""')}"`

export function hasTool(name: string): boolean {
  return spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0
}

export function needTool(name: string) {
  if (!hasTool(name)) {
    throw new Error(`${name} not found: install the PostgreSQL client tools`)
  }
}

/**
 * libpq tools take the URL without the password, which goes through
 * PGPASSWORD so it does not show up in the process list.
 */
export function libpqTarget(raw: string): { uri: string; password: string } {
  const u = new URL(raw)
  // A password in the parameters wins, as in pg. The others stay as they are written: libpq reads no + as a space.
  const password = u.searchParams.getAll('password').at(-1) || decodeURIComponent(u.password)
  u.password = ''
  if (u.searchParams.has('password')) {
    const parts = u.search.slice(1).split('&')
    u.search = parts.filter((p) => !new URLSearchParams(p).has('password')).join('&')
  }
  return { uri: u.toString(), password }
}

/** One "error: ..." line per statement the target refused. */
const isPgWarning = (line: string) => line.startsWith('error: ')

type Tool = { name: string; password: string; args: string[]; stdin?: Readable; stdout?: Writable | 'pipe' }

/** Runs a libpq tool, sending its stderr lines to log and the refused statements to warnings. */
function runTool(t: Tool, log: Log, warnings: string[], signal?: AbortSignal) {
  const child = spawn(t.name, t.args, {
    env: { ...process.env, PGPASSWORD: t.password, PGCONNECT_TIMEOUT: '15' },
    stdio: [t.stdin ? 'pipe' : 'ignore', t.stdout ? 'pipe' : 'ignore', 'pipe'],
    signal,
  })
  child.on('error', () => {}) // reported through the exit promise
  if (t.stdin && child.stdin) t.stdin.pipe(child.stdin)
  if (t.stdout && t.stdout !== 'pipe' && child.stdout) child.stdout.pipe(t.stdout, { end: false })
  // pg_restore says this last, when it read the whole dump and only skipped what the target refused.
  let finished = false
  const lines = createInterface({ input: child.stderr as Readable })
  lines.on('line', (raw) => {
    if (raw.includes('errors ignored on restore')) finished = true
    const line = raw.startsWith(`${t.name}: `) ? raw.slice(t.name.length + 2) : raw
    if (isPgWarning(line) || line.includes('ERROR:  ')) warnings.push(line)
    log(`${t.name}: ${line}`)
  })
  const exit = new Promise<number>((resolve, reject) => {
    child.on('close', (code) => {
      if (signal?.aborted) reject(signal.reason ?? new Error('cancelled'))
      else resolve(code ?? 1)
    })
    child.on('error', reject)
  })
  exit.catch(() => {}) // the caller may stop before it waits for the exit
  return { child, exit, finished: () => finished }
}

/**
 * pg_restore and psql exit 1 when they skipped statements the target refused
 * ("errors ignored on restore"); everything else went in.
 */
function checkExit(name: string, code: number, warnings: string[], finished = true) {
  if (code === 0) return
  if (code === 1 && warnings.length && name !== 'pg_dump' && finished) return
  throw new Error(`${name} failed with exit code ${code} (see the log)`)
}

async function connect(url: string): Promise<pg.Client> {
  const c = new pg.Client(pgConfig(url))
  try {
    await c.connect()
  } catch (e) {
    await c.end().catch(() => {})
    throw e
  }
  return c
}

async function connectAs(who: 'source' | 'target', url: string): Promise<pg.Client> {
  try {
    return await connect(url)
  } catch (e) {
    throw new Error(`${who}: ${pgError(e)}`)
  }
}

/**
 * Whether both URLs reach the same database, under whatever host name or user. The target holds an advisory
 * lock for a moment and the source looks for it, so nothing is written on either side.
 */
async function sameDatabase(srcURL: string, dstURL: string): Promise<boolean> {
  const src = await connectAs('source', srcURL)
  try {
    const dst = await connectAs('target', dstURL)
    try {
      const key = [randomInt(1, 2 ** 31), randomInt(1, 2 ** 31)]
      await dst.query('begin')
      await dst.query('select pg_advisory_xact_lock($1::int, $2::int)', key)
      const r = await src.query<{ same: boolean }>(
        `select exists (select 1 from pg_locks where locktype = 'advisory' and objsubid = 2
          and classid::bigint = $1 and objid::bigint = $2
          and database = (select oid from pg_database where datname = current_database())) as same`,
        key,
      )
      return r.rows[0]?.same ?? false
    } catch {
      // A server without pg_locks: all that is left is to compare the addresses.
      const name = (url: string) => new URL(url).pathname
      return (
        sameServer({ kind: 'postgres', url: srcURL }, { kind: 'postgres', url: dstURL }) &&
        name(srcURL) === name(dstURL)
      )
    } finally {
      await dst.end().catch(() => {})
    }
  } finally {
    await src.end().catch(() => {})
  }
}

/**
 * Creates the target database when it does not exist yet, so copying into a
 * fresh local server needs no manual step.
 */
export async function ensureDatabase(url: string, log: Log) {
  try {
    await (await connect(url)).end()
    return
  } catch (e) {
    if ((e as { code?: string }).code !== '3D000') throw new Error(`target: ${pgError(e)}`) // invalid_catalog_name
  }
  const u = new URL(url)
  const name = decodeURIComponent(u.pathname.slice(1))
  u.pathname = '/postgres'
  let admin: pg.Client
  try {
    admin = await connect(u.toString())
  } catch (e) {
    throw new Error(
      `target database ${JSON.stringify(name)} does not exist and the server could not be reached to create it: ${pgError(e)}`,
    )
  }
  try {
    await admin.query(`create database ${quoteIdent(name)}`)
    log(`created database ${JSON.stringify(name)} on the target`)
  } catch (e) {
    throw new Error(`create database ${JSON.stringify(name)}: ${pgError(e)}`)
  } finally {
    await admin.end()
  }
}

/** Empties the listed tables that exist in the target. */
async function truncateExisting(url: string, tables: string[], log: Log) {
  if (!tables.length) return
  const c = await connectAs('target', url)
  try {
    const existing: string[] = []
    for (const t of tables) {
      const r = await c.query<{ ok: boolean }>('select to_regclass($1) is not null as ok', [t])
      if (r.rows[0]?.ok) existing.push(t)
    }
    if (!existing.length) return
    try {
      await c.query(`truncate table ${existing.join(', ')}`)
    } catch (e) {
      throw new Error(`empty target tables: ${pgError(e)}`)
    }
    log(`emptied ${existing.length} target tables`)
  } finally {
    await c.end()
  }
}

type Table = { schema: string; name: string; ref: string }

/**
 * The tables of a database, limited to the given schemas, so a data-only copy or import can empty the target's
 * tables first. Tables owned by an extension (e.g. PostGIS's spatial_ref_sys) are left alone.
 */
async function listTables(who: 'source' | 'target', url: string, schemas: string[]): Promise<Table[]> {
  const c = await connectAs(who, url)
  try {
    const r = await c.query<Table>(
      `select n.nspname as schema, c.relname as name, format('%I.%I', n.nspname, c.relname) as ref
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p')
        and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
        and (cardinality($1::text[]) = 0 or n.nspname = any($1::text[]))
        and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass
          and d.objid = c.oid and d.deptype = 'e')`,
      [schemas],
    )
    return r.rows
  } catch (e) {
    throw new Error(`list ${who} tables: ${pgError(e)}`)
  } finally {
    await c.end()
  }
}

const cleanSchemas = (opt: CopyOptions) => (opt.schemas ?? []).map((s) => s.trim()).filter(Boolean)

function dumpArgs(src: string, opt: CopyOptions): string[] {
  const args = ['--format=custom', '--verbose', '--no-owner', '--no-privileges', `--dbname=${src}`]
  if (opt.mode === 'schema') args.push('--schema-only')
  if (opt.mode === 'data') args.push('--data-only')
  // pg_dump reads a plain name as a pattern in lower case. Names with wildcards or quotes are patterns already.
  for (const s of cleanSchemas(opt)) args.push(`--schema=${/[*?"]/.test(s) ? s : quoteIdent(s)}`)
  return args
}

function restoreArgs(dst: string, opt: CopyOptions, withSchemaFlags: boolean): string[] {
  const args = ['--verbose', '--no-owner', '--no-privileges', `--dbname=${dst}`]
  if (opt.mode === 'all') args.push('--clean', '--if-exists')
  if (opt.mode === 'schema') args.push(...(withSchemaFlags ? ['--schema-only'] : []), '--clean', '--if-exists')
  // Rows arrive table by table, so foreign keys would fail on order.
  if (opt.mode === 'data') args.push(...(withSchemaFlags ? ['--data-only'] : []), '--disable-triggers')
  return args
}

export async function copyPostgres(
  srcURL: string,
  dstURL: string,
  opt: CopyOptions,
  log: Log,
  signal?: AbortSignal,
): Promise<CopyReport> {
  needTool('pg_dump')
  needTool('pg_restore')
  const src = libpqTarget(srcURL)
  const dst = libpqTarget(dstURL)
  await ensureDatabase(dstURL, log)
  if (await sameDatabase(srcURL, dstURL)) {
    throw new Error('source and target are the same database, nothing was changed')
  }
  const tables = opt.mode === 'data' ? await listTables('source', srcURL, cleanSchemas(opt)) : []

  const warnings: string[] = []
  log('starting pg_dump and pg_restore')
  const dump = runTool(
    { name: 'pg_dump', password: src.password, args: dumpArgs(src.uri, opt), stdout: 'pipe' },
    log,
    [],
    signal,
  )
  const out = dump.child.stdout as Readable
  // Node throws away what nobody read when a process exits, so the dump waits in a stream of its own.
  const dumped = out.pipe(new PassThrough())
  if (opt.mode === 'data') {
    // The first bytes come when pg_dump has checked the versions and holds its snapshot and locks. Emptying the
    // target only then means a dump that cannot start changes nothing.
    await once(dumped, 'readable')
    if (!dumped.readableLength) checkExit('pg_dump', await dump.exit, [])
    try {
      signal?.throwIfAborted()
      await truncateExisting(
        dstURL,
        tables.map((t) => t.ref),
        log,
      )
    } catch (e) {
      out.destroy()
      dump.child.kill()
      throw e
    }
  }
  const restore = runTool(
    { name: 'pg_restore', password: dst.password, args: restoreArgs(dst.uri, opt, false), stdin: dumped },
    log,
    warnings,
    signal,
  )
  // Without a reader pg_dump would wait for ever, with a transaction open on the source.
  const stopDump = () => {
    out.destroy()
    setTimeout(() => dump.child.kill(), 5_000).unref()
  }
  let dumpDone = false
  void dump.exit
    .finally(() => {
      dumpDone = true
    })
    .catch(() => {})
  let cut = false
  const restored = restore.exit.finally(() => {
    cut = !dumpDone
    if (cut) stopDump()
  })
  const [dumpCode, restoreCode] = await Promise.all([dump.exit, restored])
  if (cut && dumpCode !== 0) {
    throw new Error(`pg_restore stopped before it read everything: ${warnings.at(-1) ?? 'see the log'}`)
  }
  checkExit('pg_dump', dumpCode, [])
  checkExit('pg_restore', restoreCode, warnings, restore.finished())
  return { warnings }
}

/** Writes a pg_dump custom-format dump of the database to out. */
export async function dumpPostgres(url: string, opt: CopyOptions, out: Writable, log: Log, signal?: AbortSignal) {
  needTool('pg_dump')
  const src = libpqTarget(url)
  const t = runTool(
    { name: 'pg_dump', password: src.password, args: dumpArgs(src.uri, opt), stdout: out },
    log,
    [],
    signal,
  )
  checkExit('pg_dump', await t.exit, [])
}

/**
 * The tables whose rows a custom-format dump holds, from its table of contents, as "schema name owner", e.g.
 * "4279; 0 20820 TABLE DATA ev ev_site postgres" gives "ev ev_site postgres".
 */
function dumpEntries(path: string): string[] {
  const r = spawnSync('pg_restore', ['--list', path], { encoding: 'utf8', maxBuffer: 256 << 20 })
  if (r.status !== 0) throw new Error(`read the dump's contents: ${r.stderr || 'pg_restore failed'}`)
  const mark = ' TABLE DATA '
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => !line.startsWith(';') && line.includes(mark))
    .map((line) => line.slice(line.indexOf(mark) + mark.length))
}

/**
 * Finds the target's tables behind the dump entries. Names are not quoted there, so "public order items ann" can be
 * "order items" of ann or "order" of "items ann". Only an owner of one word is a sure match; the rest is left alone.
 */
export function matchEntries(entries: string[], tables: Table[], unsure: (entry: string) => void): string[] {
  const refs: string[] = []
  for (const entry of entries) {
    const found = tables.filter((t) => entry.startsWith(`${t.schema} ${t.name} `))
    const sure = found.filter((t) => !entry.slice(`${t.schema} ${t.name} `.length).includes(' '))
    if (sure[0] && sure.length === 1) refs.push(sure[0].ref)
    else if (found.length) unsure(entry)
  }
  return refs
}

/**
 * Loads a dump file, replacing what it contains like a copy does. Takes
 * pg_dump custom-format files and plain SQL files.
 */
export async function restorePostgres(
  url: string,
  opt: CopyOptions,
  path: string,
  head: Buffer,
  log: Log,
  signal?: AbortSignal,
): Promise<CopyReport> {
  await ensureDatabase(url, log)
  const dst = libpqTarget(url)
  const warnings: string[] = []
  if (head.subarray(0, 5).toString('latin1') !== 'PGDMP') {
    if (head[0] === 0x1f && head[1] === 0x8b) {
      throw new Error('this looks like a MongoDB dump or a gzipped file; unzip a .sql.gz first')
    }
    if (opt.mode !== 'all') log('plain SQL file: the mode does not apply, the file runs as it is')
    needTool('psql')
    const commands = await checkPsqlCommands(path)
    commands.delete('restrict')
    commands.delete('unrestrict')
    // Newer versions of psql can refuse the commands themselves, which holds whatever the file tries.
    const restrict = knowsRestrict(spawnSync('psql', ['--version'], { encoding: 'utf8' }).stdout ?? '')
    if (!restrict)
      log('this psql is older than August 2025 and cannot refuse commands itself: only import files you trust')
    const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=0', `--dbname=${dst.uri}`]
    const psql: Tool = { name: 'psql', password: dst.password, args }
    if (restrict && commands.size) psql.stdin = Readable.from(restrictCommands(path))
    else {
      if (restrict) args.push('-c', `\\restrict ${randomBytes(16).toString('hex')}`)
      args.push('-f', path)
    }
    log('running the SQL file with psql')
    const t = runTool(psql, log, warnings, signal)
    checkExit('psql', await t.exit, warnings)
    return { warnings }
  }
  needTool('pg_restore')
  const args = restoreArgs(dst.uri, opt, true)
  if (opt.mode === 'data') {
    const entries = dumpEntries(path)
    const tables = await listTables('target', url, cleanSchemas(opt))
    const refs = matchEntries(entries, tables, (entry) => {
      const line = `not emptied first, the table name in the dump is not clear: ${entry}`
      warnings.push(line)
      log(line)
    })
    await truncateExisting(url, refs, log)
  }
  for (const s of cleanSchemas(opt)) args.push(`--schema=${s}`)
  args.push(path)
  log('restoring with pg_restore')
  const t = runTool({ name: 'pg_restore', password: dst.password, args }, log, warnings, signal)
  checkExit('pg_restore', await t.exit, warnings, t.finished())
  return { warnings }
}
