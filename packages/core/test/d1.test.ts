// D1 has no container, so these tests put a real SQLite database behind a
// fake of D1's /raw endpoint: same request and reply shapes, and a batch runs
// in one transaction like D1 does.

import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { d1Target, openD1 } from '../src/drivers/d1.ts'
import { type Changes, type Driver, ReadOnlyError } from '../src/types.ts'

function apply(d: Driver, c: Changes) {
  if (!d.apply) throw new Error('no apply')
  return d.apply('', c)
}

type Stmt = { sql: string; params?: SQLInputValue[] }

function fakeD1(db: DatabaseSync, token = 'tok'): typeof fetch {
  const run = ({ sql, params = [] }: Stmt) => {
    const st = db.prepare(sql)
    st.setReturnArrays(true)
    st.setReadBigInts(true)
    if (st.columns().length) {
      const rows = (st.all(...params) as unknown as unknown[][]).map((r) =>
        r.map((v) => (v instanceof Uint8Array ? [...v] : typeof v === 'bigint' ? Number(v) : v)),
      )
      return { results: { columns: st.columns().map((c) => c.name), rows }, meta: { changes: 0 }, success: true }
    }
    const { changes } = st.run(...params)
    return { results: { columns: [], rows: [] }, meta: { changes: Number(changes) }, success: true }
  }
  return (async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe('https://api.cloudflare.com/client/v4/accounts/acc/d1/database/db1/raw')
    const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status })
    if ((init?.headers as Record<string, string> | undefined)?.authorization !== `Bearer ${token}`) {
      return reply(401, { success: false, result: null, errors: [{ code: 10000, message: 'Authentication error' }] })
    }
    const body = JSON.parse(String(init?.body)) as Stmt | { batch: Stmt[] }
    try {
      if ('batch' in body) {
        db.exec('begin')
        try {
          const out = body.batch.map(run)
          db.exec('commit')
          return reply(200, { success: true, result: out, errors: [] })
        } catch (e) {
          db.exec('rollback')
          throw e
        }
      }
      return reply(200, { success: true, result: [run(body)], errors: [] })
    } catch (e) {
      return reply(400, { success: false, result: [], errors: [{ code: 7500, message: (e as Error).message }] })
    }
  }) as typeof fetch
}

const url = 'd1://tok@acc/db1'

describe('d1Target', () => {
  it('reads the URL', () => {
    expect(d1Target('d1://a%2Fb@acc/db1')).toEqual({ token: 'a/b', account: 'acc', database: 'db1' })
    expect(() => d1Target('d1://acc/db1')).toThrow(/d1:\/\/<api token>/)
  })
})

describe('D1 driver', () => {
  let db: DatabaseSync
  let d: Driver

  beforeEach(async () => {
    db = new DatabaseSync(':memory:')
    db.exec(`create table _cf_KV (k text);
      create table ideas (id integer primary key, idea text not null, score real, raw blob);
      insert into ideas values (1, 'kasir', 1.5, x'00ff'), (2, 'nikah', null, null);`)
    d = await openD1(url, false, fakeD1(db))
  })

  it('fails to open with a bad token', async () => {
    await expect(openD1('d1://nope@acc/db1', false, fakeD1(db))).rejects.toThrow(/Authentication error.*API token/)
  })

  it('lists tables without the ones D1 keeps', async () => {
    expect(await d.tree()).toEqual([
      { name: 'main', kind: 'schema', children: [{ name: 'ideas', kind: 'table', object: '"ideas"' }] },
    ])
  })

  it('runs queries as text and marks them editable', async () => {
    const [r] = await d.query('', 'select * from ideas order by id', 1)
    expect(r?.columns.map((c) => c.name)).toEqual(['id', 'idea', 'score', 'raw'])
    expect(r?.rows).toEqual([['1', 'kasir', '1.5', '0x00FF']])
    expect(r?.truncated).toBe(true)
    expect(r?.edit).toMatchObject({ object: '"ideas"', key: ['id'] })
    const [w] = await d.query('', "update ideas set idea = 'x' where id > 0", 0)
    expect(w?.affected).toBe(2)
  })

  it('describes a table', async () => {
    const [cols] = await d.describe('', 'IDEAS')
    expect(cols?.rows[0]).toEqual(['id', 'INTEGER', 'true', null, 'true'])
  })

  it('applies grid edits in one batch', async () => {
    await apply(d, {
      object: '"ideas"',
      ops: [
        { op: 'update', key: { id: '1' }, values: { idea: 'kasir kopi' } },
        { op: 'insert', values: { id: '3', idea: 'agent' } },
      ],
    })
    expect(
      db
        .prepare('select idea from ideas order by id')
        .all()
        .map((r) => r.idea),
    ).toEqual(['kasir kopi', 'nikah', 'agent'])
  })

  it('saves hex in a blob column as bytes', async () => {
    db.exec("create table files (id blob primary key, data blob, t text); insert into files values (x'0102', null, '')")
    await apply(d, {
      object: '"files"',
      ops: [
        { op: 'update', key: { id: '0x0102' }, values: { data: '0xDEADBEEF', t: '0xAB' } },
        { op: 'insert', values: { id: '0xFF', data: 'plain text' } },
      ],
    })
    const rows = db.prepare('select hex(id) i, hex(data) h, typeof(data) y, t from files order by 1').all()
    expect(rows.map((x) => ({ ...x }))).toEqual([
      { i: '0102', h: 'DEADBEEF', y: 'blob', t: '0xAB' },
      { i: 'FF', h: Buffer.from('plain text').toString('hex').toUpperCase(), y: 'text', t: null },
    ])
  })

  it('saves nothing when an edit matches no row', async () => {
    const edits = {
      object: '"ideas"',
      ops: [
        { op: 'update' as const, key: { id: '1' }, values: { idea: 'changed' } },
        { op: 'delete' as const, key: { id: '99' } },
      ],
    }
    await expect(apply(d, edits)).rejects.toThrow(/nothing was saved/)
    expect(db.prepare('select idea from ideas where id = 1').get()?.idea).toBe('kasir')
  })

  it('does not edit rows by a number that arrived rounded', async () => {
    db.exec(
      'create table big (id integer primary key, n integer); insert into big values (9007199254740993, 1), (5, 2)',
    )
    const [r] = await d.query('', 'select * from big order by id desc', 0)
    expect(r?.rows).toEqual([
      ['≈9007199254740992', '1'],
      ['5', '2'],
    ])
    expect(r?.edit).toBeUndefined()
    expect(r?.warning).toContain('(id)')
    db.exec('update big set id = 6, n = 9007199254740993 where n = 1')
    const [n] = await d.query('', 'select * from big', 0)
    expect(n?.edit).toMatchObject({ key: ['id'], columns: ['id', ''] })
  })

  it('blocks writes when read-only', async () => {
    const ro = await openD1(url, true, fakeD1(db))
    for (const q of [
      'delete from ideas',
      'with x as (select 1) delete from ideas',
      '/* /* */ delete from ideas -- */',
    ]) {
      const res = await ro.query('', q, 0)
      expect(res.at(-1)?.error, q).toBe(new ReadOnlyError().message)
    }
    expect(db.prepare('select count(*) n from ideas').get()?.n).toBe(2)
    for (const q of [
      'with [delete] as (select id from ideas) select * from [delete]',
      'select idea as "update", `raw` from ideas -- delete',
      'pragma table_info(ideas)',
    ]) {
      const [r] = await ro.query('', q, 0)
      expect(r?.error, q).toBeUndefined()
    }
    await expect(apply(ro, { object: '"ideas"', ops: [{ op: 'delete', key: { id: '1' } }] })).rejects.toThrow(
      ReadOnlyError,
    )
  })
})
