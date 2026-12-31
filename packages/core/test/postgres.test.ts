import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openPostgres } from '../src/drivers/postgres.ts'
import type { Driver, Result } from '../src/types.ts'

let container: StartedPostgreSqlContainer
let pg: Driver
let url: string

async function must(q: string, limit = 100): Promise<Result[]> {
  const res = await pg.query('', q, limit)
  for (const r of res) if (r.error) throw new Error(`${r.statement}: ${r.error}`)
  return res
}

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:18-alpine').start()
  url = container.getConnectionUri()
  pg = await openPostgres(url, false)
  await must(`
    create schema t;
    create table t.users (id serial primary key, name text not null, age int, tags jsonb);
    create index users_name_idx on t.users (name);
    create view t.adults as select * from t.users where age >= 18;
    create table t.nokey (a int);
    insert into t.users (name, age, tags) values ('ann', 31, '["a"]'), ('bob', null, null), ('cy', 12, '{"k": 1}');`)
}, 120_000)

afterAll(async () => {
  await pg?.close()
  await container?.stop()
})

describe('postgres', () => {
  it('runs several statements in one session', async () => {
    const res = await must("insert into t.users (name) values ('dee'); select name, age from t.users order by id")
    expect(res).toHaveLength(2)
    expect(res[0]?.affected).toBe(1)
    expect(res[0]?.message).toBe('INSERT 0 1')
    const r = res[1]
    expect(r?.rows).toHaveLength(4)
    expect(r?.columns.map((c) => c.type)).toEqual(['text', 'int4'])
    expect(r?.rows[0]).toEqual(['ann', '31'])
    expect(r?.rows[1]?.[1]).toBeNull()
  })

  it('keeps session state across statements', async () => {
    const res = await must(
      "set search_path = t; select count(*) from users; set application_name = 'x'; show application_name",
    )
    expect(res[1]?.rows[0]?.[0]).toBe('4')
    expect(res[3]?.rows[0]?.[0]).toBe('x')
  })

  it('marks truncation at the limit', async () => {
    let r = (await must('select * from generate_series(1, 10)', 3))[0]
    expect(r?.rows).toHaveLength(3)
    expect(r?.truncated).toBe(true)
    r = (await must('select * from generate_series(1, 3)', 3))[0]
    expect(r?.truncated).toBe(false)
  })

  it('falls back from the cursor for a data-modifying WITH', async () => {
    const r = (await must("with x as (insert into t.users (name) values ('eve') returning name) select * from x"))[0]
    expect(r?.rows).toEqual([['eve']])
  })

  it('runs what a cursor cannot hold inside a transaction too', async () => {
    const res = await must(`begin; savepoint mine;
      with x as (insert into t.nokey values (7) returning a) select * from x;
      select a into t.picked from t.nokey; select * from t.picked; release mine; commit; select count(*) from t.picked`)
    expect(res[2]?.rows).toEqual([['7']])
    expect(res[4]?.rows).toEqual([['7']])
    expect(res.at(-1)?.rows).toEqual([['1']])
    const bad = await pg.query('', 'begin; select nope; select 1', 10)
    expect(bad).toHaveLength(2)
    expect(bad[1]?.error).toMatch(/column "nope" does not exist/)
    await must('delete from t.nokey; drop table t.picked')
  })

  it('stops at the first error', async () => {
    const res = await pg.query('', 'select 1; select nope; select 2', 10)
    expect(res).toHaveLength(2)
    expect(res[0]?.error).toBeUndefined()
    expect(res[1]?.error).toMatch(/column "nope" does not exist.*SQLSTATE 42703/)
  })

  it('handles an explicit transaction with a select inside', async () => {
    const res = await must(
      'begin; delete from t.users; select count(*) from t.users; rollback; select count(*) from t.users',
    )
    expect(res[2]?.rows[0]?.[0]).toBe('0')
    expect(res[4]?.rows[0]?.[0]).not.toBe('0')
  })

  it('rolls back a transaction left open at the end of a run', async () => {
    await must('begin; delete from t.users')
    const r = (await must('select count(*) from t.users'))[0]
    expect(r?.rows[0]?.[0]).not.toBe('0')
  })

  it('lists tables and views', async () => {
    const nodes = await pg.tree()
    const schema = nodes.find((n) => n.name === 't')
    expect(schema?.children?.map((c) => `${c.kind}:${c.object}`)).toEqual([
      'view:t.adults',
      'table:t.nokey',
      'table:t.users',
    ])
  })

  it('describes a table', async () => {
    const res = await pg.describe('', 't.users')
    expect(res.map((r) => r.title)).toEqual(['Columns', 'Indexes', 'Constraints'])
    expect(res[0]?.rows[0]?.[0]).toBe('id')
    expect(res[0]?.rows[0]?.[4]).toBe('t')
    expect(res[0]?.rows[1]?.[2]).toBe('f')
    expect(res[1]?.rows).toHaveLength(2)
    await expect(pg.describe('', 't.nope')).rejects.toThrow(/not found/)
  })

  it('makes single-table results editable and applies edits', async () => {
    const r = (await must('select u.name as who, id, age, age + 1 as next from t.users u order by id'))[0]
    expect(r?.edit).toEqual({ object: 't.users', key: ['id'], columns: ['name', 'id', 'age', ''] })
    expect((await must('select name from t.users'))[0]?.edit).toBeUndefined() // no key
    expect((await must('select * from t.nokey'))[0]?.edit).toBeUndefined()
    expect((await must('select * from t.adults'))[0]?.edit).toBeUndefined()

    const done = await pg.apply?.('', {
      object: 't.users',
      ops: [
        { op: 'update', key: { id: '1' }, values: { age: '32', tags: '{"x": true}' } },
        { op: 'insert', values: { name: 'fay', age: '40' } },
        { op: 'delete', key: { id: '2' } },
      ],
    })
    expect(done?.message).toBe('updated 1, inserted 1, deleted 1')
    const rows = (await must("select age, tags::text from t.users where id = 1 or name = 'fay' order by id"))[0]?.rows
    expect(rows).toEqual([
      ['32', '{"x": true}'],
      ['40', null],
    ])

    await expect(
      pg.apply?.('', {
        object: 't.users',
        ops: [
          { op: 'update', key: { id: '1' }, values: { age: '99' } },
          { op: 'delete', key: { id: '12345' } },
        ],
      }),
    ).rejects.toThrow(/matched 0 rows instead of 1/)
    expect((await must('select age from t.users where id = 1'))[0]?.rows[0]?.[0]).toBe('32')
  })

  it('explain analyze rolls back', async () => {
    const res = await pg.explain('', 'delete from t.users', true)
    expect(res[0]?.error).toBeUndefined()
    expect(res[0]?.rows.length).toBeGreaterThan(0)
    expect((await must('select count(*) from t.users'))[0]?.rows[0]?.[0]).not.toBe('0')
  })

  it('cancels a running statement', async () => {
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 300)
    const start = Date.now()
    const res = await pg.query('', 'select pg_sleep(10)', 10, ctrl.signal)
    expect(res[0]?.error).toMatch(/cancel/)
    expect(Date.now() - start).toBeLessThan(5000)
  })

  it('refuses writes on a read-only connection', async () => {
    const ro = await openPostgres(url, true)
    try {
      const res = await ro.query('', 'select count(*) from t.users; delete from t.users', 10)
      expect(res[0]?.error).toBeUndefined()
      expect(res[1]?.error).toMatch(/read-only/)
    } finally {
      await ro.close()
    }
  })

  it('does not let a self join change another row', async () => {
    await must(`create table t.staff (id int primary key, name text, manager_id int);
      insert into t.staff values (1, 'Boss', null), (2, 'Ann', 1);
      create table t.staff_b (id int primary key, name text); insert into t.staff_b values (1, 'other')`)
    const edit = async (q: string) => (await must(q))[0]?.edit
    expect(
      await edit('select e.id, m.name as manager from t.staff e join t.staff m on m.id = e.manager_id'),
    ).toBeUndefined()
    expect(
      await edit('select id, name from t.staff union all select id, name from t.staff_b order by 1'),
    ).toBeUndefined()
    expect(await edit('select s.id, s.name from t.staff s join t.staff_b b on b.id = s.id')).toMatchObject({
      object: 't.staff',
      columns: ['id', 'name'],
    })
    // Submit runs the statement again, so one that writes must not be editable.
    expect(await edit("insert into t.staff values (3, 'Cy', 1) returning id, name")).toBeUndefined()
  })

  it('starts every run with a fresh session', async () => {
    await must('create schema staging; create table staging.users (id int); insert into staging.users values (1)')
    const pid = (await must('set search_path = staging; create temp table mine (a int); select pg_backend_pid()'))[2]
    await new Promise((r) => setTimeout(r, 200)) // the reset runs after the answer is out
    const again = await must("select pg_backend_pid(), current_setting('search_path'), to_regclass('mine')")
    expect(again[0]?.rows[0]).toEqual([pid?.rows[0]?.[0], '"$user", public', null])
    // Runs one right after the other are safe too.
    await must('set search_path = staging')
    expect((await pg.query('', 'delete from users', 10))[0]?.error).toMatch(/"users" does not exist/)
    expect((await must('select count(*) from staging.users'))[0]?.rows).toEqual([['1']])
  })

  it('keeps read-only on whatever the script sets', async () => {
    const open = async (extra: string) => openPostgres(`${url}${extra}`, true)
    const ro = await open('')
    const withOptions = await open('?options=-c%20search_path%3Dt&application_name=x')
    try {
      for (const q of [
        'set default_transaction_read_only = off; delete from t.users',
        'set default_transaction_read_only = off; commit; delete from t.users',
        'commit; begin read write; delete from t.users',
        'begin; set transaction read write; delete from t.users',
        'start transaction read write; begin read write; delete from t.users',
        'set transaction read write; delete from t.users',
        "select set_config('transaction_read_only', 'off', false); delete from t.users",
        'reset all; end; delete from t.users',
        'with x as (delete from t.users returning id) select * from x',
        'select * into t.copy from t.users',
        "do $$ begin perform set_config('default_transaction_read_only', 'off', false); delete from t.users; end $$",
        'commit and chain; set transaction read write; delete from t.users; commit',
        'rollback and chain; set transaction read write; delete from t.users; commit',
        'begin; end and chain; set transaction read write; delete from t.users; commit',
        'select 1; abort and chain; begin read write; delete from t.users; commit',
        'savepoint a; set transaction read write; delete from t.users; commit',
        "set standard_conforming_strings = off; select '\\''; commit; begin read write; delete from t.users; commit; --'",
        "set standard_conforming_strings = off; values ('\\''); commit; begin read write; delete from t.users; commit; --'",
        "set standard_conforming_strings = off; set application_name = '\\''; commit; begin read write; delete from t.users; commit; --'",
        'prepare d as delete from t.users; execute d',
        'explain analyze delete from t.users',
        'set session characteristics as transaction read write; commit; delete from t.users',
        'delete from t.users',
      ]) {
        for (const db of [ro, withOptions]) {
          expect((await db.query('', q, 10)).at(-1)?.error, q).toMatch(
            /read-only|read-write mode must be set|multiple commands/,
          )
          expect((await must('select count(*) > 0 from t.users'))[0]?.rows[0]?.[0], q).toBe('t')
        }
      }
      expect((await must('select count(*) from t.users'))[0]?.rows[0]?.[0]).not.toBe('0')
      expect((await withOptions.query('', 'select count(*) from users; show application_name', 10))[1]?.rows).toEqual([
        ['x'],
      ])
      // Ordinary reads, with everything people put around them.
      for (const q of [
        "set search_path = t; set local work_mem = '8MB'; select count(*) from users",
        'begin; select 1; commit; select 2',
        'begin isolation level repeatable read; select 1; rollback; select 2',
        '/* delete */ with "update" as (select id as "delete" from t.users) select "delete" from "update"',
        'explain select * from t.users',
        'show server_version; values (1); table t.users',
      ]) {
        for (const r of await ro.query('', q, 10)) {
          expect(r.error, `${q}: ${r.statement}`).toBeUndefined()
          expect(r.message ?? '').not.toContain('rolled back')
        }
      }
      expect((await ro.explain('', 'delete from t.users', true))[0]?.error).toMatch(/read-only/)
      await expect(ro.apply?.('', { object: 't.users', ops: [{ op: 'delete', key: { id: '1' } }] })).rejects.toThrow()
    } finally {
      await ro.close()
      await withOptions.close()
    }
  })

  it('names functions that the row limit cut off', async () => {
    await must(`create table t.ord (id int primary key, archived bool); insert into t.ord select generate_series(1, 50);
      create function t.archive(i int) returns int language sql as 'update t.ord set archived = true where id = i returning id'`)
    const cut = (await must('select t.archive(id) from t.ord', 5))[0]
    expect(cut?.truncated).toBe(true)
    expect(cut?.warning).toBe('archive() ran only for the rows read here')
    expect((await must('select upper(id::text), now() from t.ord', 5))[0]?.warning).toBeUndefined()
    expect((await must('select t.archive(id) from t.ord'))[0]?.warning).toBeUndefined()
  })

  it('cancels explain analyze on the server', async () => {
    const res = await pg.explain('', 'select pg_sleep(20)', true, AbortSignal.timeout(300))
    expect(res[0]?.error).toMatch(/cancel/)
    const busy = await must(
      "select count(*) from pg_stat_activity where query like 'explain%pg_sleep%' and state = 'active' and pid <> pg_backend_pid()",
    )
    expect(busy[0]?.rows).toEqual([['0']])
  }, 10_000)
})
