// Postgres copy and import with the real pg_dump, pg_restore and psql. They
// come from the database container: small scripts on PATH run them there, so
// the machine needs no client tools.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type CopyOptions, copyDatabase, dumpDatabase, restoreDatabase } from '../src/transfer/index.ts'
import type { Conn } from '../src/types.ts'

let container: StartedPostgreSqlContainer
let dir: string
const oldPath = process.env.PATH

const conn = (db: string, extra = ''): Conn => ({
  id: `${db}${extra}`,
  name: db,
  kind: 'postgres',
  url: `${container.getConnectionUri().replace(/\/[^/]*$/, `/${db}`)}${extra}`,
  readOnly: false,
})

async function sql(db: string, q: string): Promise<string[][]> {
  const c = new pg.Client(conn(db).url)
  await c.connect()
  try {
    const r = await c.query({ text: q, rowMode: 'array' })
    return ((Array.isArray(r) ? r.at(-1) : r).rows as unknown[][]).map((row) => row.map(String))
  } finally {
    await c.end()
  }
}
const count = async (db: string, table: string) => Number((await sql(db, `select count(*) from ${table}`))[0]?.[0])

const lines: string[] = []
const log = (line: string) => void lines.push(line)

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pichy-db-transfer-')))
  container = await new PostgreSqlContainer('postgres:17-alpine').withBindMounts([{ source: dir, target: dir }]).start()
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const outside = `${container.getHost()}:${container.getPort()}`
  for (const tool of ['pg_dump', 'pg_restore', 'psql']) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh
for a do shift; set -- "$@" "$(printf %s "$a" | sed 's#${outside}#localhost:5432#')"; done
exec docker exec -i -e PGPASSWORD ${container.getId()} ${tool} "$@"
`,
    )
    chmodSync(join(bin, tool), 0o755)
  }
  process.env.PATH = `${bin}:${oldPath}`
}, 120_000)

afterAll(async () => {
  process.env.PATH = oldPath
  await container?.stop()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  lines.length = 0
  for (const db of ['src', 'dst']) {
    await sql('test', `drop database if exists ${db} with (force)`)
    await sql('test', `create database ${db}`)
    await sql(
      db,
      `create table orders (id int primary key); insert into orders select generate_series(1, 5);
      create schema audit; create table audit.log (id int primary key); insert into audit.log select generate_series(1, 7);
      create schema "Sales"; create table "Sales".deals (id int primary key); insert into "Sales".deals values (1), (2)`,
    )
  }
})

const data: CopyOptions = { mode: 'data' }
async function dumpTo(db: string, opt: CopyOptions = { mode: 'all' }): Promise<string> {
  const { createWriteStream } = await import('node:fs')
  const { finished } = await import('node:stream/promises')
  const path = join(dir, `${db}-${Math.random().toString(36).slice(2)}.dump`)
  const out = createWriteStream(path)
  await dumpDatabase(conn(db), opt, out, log)
  out.end()
  await finished(out)
  return path
}

describe('postgres transfer', () => {
  it('copies everything', async () => {
    await sql('src', 'insert into orders values (6)')
    expect(await copyDatabase(conn('src'), conn('dst'), { mode: 'all' }, log)).toEqual({ warnings: [] })
    expect(await count('dst', 'orders')).toBe(6)
  }, 30_000)

  it('refuses a target that is the same database under another name', async () => {
    const other = { ...conn('src', '?application_name=other'), readOnly: false }
    for (const mode of ['data', 'all'] as const) {
      await expect(copyDatabase({ ...conn('src'), readOnly: true }, other, { mode }, log)).rejects.toThrow(
        'the same database',
      )
    }
    expect(await count('src', 'orders')).toBe(5)
  }, 30_000)

  it('empties only the chosen schemas before a data import', async () => {
    const path = await dumpTo('src')
    await restoreDatabase(conn('dst'), { mode: 'data', schemas: ['public'] }, path, log)
    expect(await count('dst', 'orders')).toBe(5)
    expect(await count('dst', 'audit.log')).toBe(7)
    expect(await count('dst', '"Sales".deals')).toBe(2)
  }, 30_000)

  it('copies a schema with a capital letter', async () => {
    await sql('src', 'insert into "Sales".deals values (3)')
    await copyDatabase(conn('src'), conn('dst'), { mode: 'data', schemas: ['Sales'] }, log)
    expect(await count('dst', '"Sales".deals')).toBe(3)
  }, 30_000)

  it('leaves the target alone when pg_dump cannot start', async () => {
    await expect(copyDatabase(conn('src'), conn('dst'), { mode: 'data', schemas: ['sal*x'] }, log)).rejects.toThrow(
      'pg_dump failed',
    )
    // This user sees the table names but may not read all of them, so pg_dump stops.
    await sql(
      'src',
      `do $$ begin if not exists (select from pg_roles where rolname = 'half') then create role half login password 'half'; end if; end $$;
      grant select on orders to half`,
    )
    const half = conn('src')
    half.url = half.url.replace(/\/\/[^@]*@/, '//half:half@')
    await expect(copyDatabase(half, conn('dst'), data, log)).rejects.toThrow('pg_dump failed')
    expect(await count('dst', 'orders')).toBe(5)
    expect(await count('dst', 'audit.log')).toBe(7)
  }, 30_000)

  it('reads table names with spaces and does not empty another table', async () => {
    await sql('src', 'create table "order items" (id int primary key); insert into "order items" values (1), (2)')
    await sql(
      'dst',
      'create table "order" (id int); insert into "order" select generate_series(1, 9); create table "order items" (id int primary key); insert into "order items" values (1)',
    )
    const path = await dumpTo('src')
    expect(await restoreDatabase(conn('dst'), data, path, log)).toEqual({ warnings: [] })
    expect(await count('dst', '"order"')).toBe(9)
    expect(await count('dst', '"order items"')).toBe(2)

    // The target has only the table with the shorter name: it is not the one in the dump.
    await sql('dst', 'drop table "order items"')
    await restoreDatabase(conn('dst'), data, path, log).catch(() => {})
    expect(await count('dst', '"order"')).toBe(9)
  }, 30_000)

  it('imports a SQL file but refuses its psql commands', async () => {
    const path = join(dir, 'sample.sql')
    const pwned = join(dir, 'pwned')
    const text = String.raw`\restrict abc
create table plain (id int, t text);
copy plain from stdin;
1\tit's \\ fine
\.
\unrestrict abc
`
    writeFileSync(path, text.replace('\\t', '\t'))
    expect(await restoreDatabase(conn('dst'), { mode: 'all' }, path, log)).toEqual({ warnings: [] })
    expect(await sql('dst', 'select id, t from plain')).toEqual([['1', "it's \\ fine"]])

    writeFileSync(path, `create table never (i int);\n\\! touch ${pwned}\n`)
    await expect(restoreDatabase(conn('dst'), { mode: 'all' }, path, log)).rejects.toThrow('line 2')
    expect((await sql('dst', "select to_regclass('never') is null"))[0]).toEqual(['true'])

    // Spelled so that the check does not see it: psql itself refuses it.
    writeFileSync(
      path,
      `select set_config('standard_conforming' || '_strings', 'off', false);\nselect '\\'' \\! touch ${pwned}\n -- '`,
    )
    await restoreDatabase(conn('dst'), { mode: 'all' }, path, log).catch(() => {})
    expect(existsSync(pwned)).toBe(false)

    // A harmless command in the file must not switch that off.
    const run = `\\! touch ${pwned}`
    for (const trick of [
      `-- standard_conforming_strings\n\\echo hi\nselect '\\'; ${run}\n--'`,
      `\\echo hi\nselect set_config('standard_conforming' || '_strings', 'off', false);\nselect '\\'' ${run}\n -- '`,
      `\\echo hi\ncopy nope from stdin;\n'\n\\.\nselect ' ${run}\n';`,
      `\\set x 1\nselect 1$a$ ' $a$ ${run}\n -- '`,
    ]) {
      writeFileSync(path, trick)
      await restoreDatabase(conn('dst'), { mode: 'all' }, path, log).catch(() => {})
      expect(existsSync(pwned), trick).toBe(false)
    }
  }, 60_000)

  it('runs the harmless psql commands of a SQL file', async () => {
    const path = join(dir, 'commands.sql')
    const text = String.raw`\restrict abc
\unrestrict abc
\connect src
\restrict abc
set client_encoding = latin1;
create table moved (id int, t text);
copy moved from stdin;
1|café \\ it's
\.
\unrestrict abc
\connect -reuse-previous=on "dbname='dst'"
create table back (id int); \echo done
insert into back values (1);`
    writeFileSync(path, Buffer.from(text.replace('|', '\t'), 'latin1'))
    expect(await restoreDatabase(conn('dst'), { mode: 'all' }, path, log)).toEqual({ warnings: [] })
    expect(await sql('src', 'select id, t from moved')).toEqual([['1', "café \\ it's"]])
    expect(await count('dst', 'back')).toBe(1)
    expect(lines.filter((l) => l.includes('error'))).toEqual([])
  }, 30_000)

  it('stops when pg_restore gives up early', async () => {
    await sql('src', "create table big as select g, repeat('x', 500) as t from generate_series(1, 200000) g")
    const start = Date.now()
    await expect(
      copyDatabase(conn('src'), conn('dst', '?pgbouncer=true'), { mode: 'all' }, log, AbortSignal.timeout(25_000)),
    ).rejects.toThrow(/pg_restore stopped.*pgbouncer/s)
    expect(Date.now() - start).toBeLessThan(20_000)
  }, 40_000)
})
