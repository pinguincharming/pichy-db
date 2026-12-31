import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MSSQLServerContainer, type StartedMSSQLServerContainer } from '@testcontainers/mssqlserver'
import { MySqlContainer, type StartedMySqlContainer } from '@testcontainers/mysql'
import { createConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { goDuration, mysqlConfig, mysqlTypeName, openMySQL } from '../src/drivers/mysql.ts'
import { goFloat, groupTree, type Session, sqlText, timeText } from '../src/drivers/sqldb.ts'
import { openSQLite, sqlitePath } from '../src/drivers/sqlite.ts'
import { batchWrites, openSQLServer, sqlServerConfig } from '../src/drivers/sqlserver.ts'
import { type Driver, ReadOnlyError, type Result } from '../src/types.ts'

describe('mysqlConfig', () => {
  it('reads the URL', () => {
    const { options, vars } = mysqlConfig('mysql://ann:p%40ss@db.example:3307/shop')
    expect(options).toMatchObject({
      host: 'db.example',
      port: 3307,
      user: 'ann',
      password: 'p@ss',
      database: 'shop',
      multipleStatements: false,
      flags: ['FOUND_ROWS'],
    })
    expect(options.ssl).toBeUndefined()
    expect(vars).toEqual([])
  })

  it('defaults the port and takes mariadb://', () => {
    const { options } = mysqlConfig('mariadb://root@localhost')
    expect(options.port).toBe(3306)
    expect(options.database).toBeUndefined()
    expect(options.password).toBe('')
  })

  it('maps tls, timeout and charset, and keeps unknown parameters as session variables', () => {
    const { options, vars } = mysqlConfig(
      "mysql://u@h/db?tls=skip-verify&timeout=1m30s&charset=utf8mb4&parseTime=true&sql_mode='ANSI'",
    )
    expect(options.ssl).toEqual({ rejectUnauthorized: false })
    expect(options.connectTimeout).toBe(90_000)
    expect(options.charset).toBe('utf8mb4')
    expect(options.allowPublicKeyRetrieval).toBe(true)
    expect(mysqlConfig('mysql://u@h/db?allowPublicKeyRetrieval=false').options.allowPublicKeyRetrieval).toBe(false)
    expect(vars).toEqual([['sql_mode', "'ANSI'"]])
    expect(mysqlConfig('mysql://u@h/db?tls=true').options.ssl).toEqual({ rejectUnauthorized: true })
    expect(mysqlConfig('mysql://u@h/db?ssl-mode=REQUIRED').options.ssl).toEqual({ rejectUnauthorized: false })
    expect(mysqlConfig('mysql://u@h/db?tls=false').options.ssl).toBeUndefined()
    expect(() => mysqlConfig('mysql://u@h/db?tls=custom')).toThrow('unknown config name')
    expect(() => mysqlConfig('mysql://u@h/db?bad%20name=1')).toThrow('bad session variable')
    expect(() => mysqlConfig('postgres://u@h/db')).toThrow('not a MySQL URL')
  })

  it('reads Go durations', () => {
    expect(goDuration('500ms')).toBe(500)
    expect(goDuration('2s')).toBe(2000)
    expect(() => goDuration('10')).toThrow()
  })

  it('names column types like the Go driver', () => {
    expect(mysqlTypeName({ columnType: 3, characterSet: 63, flags: 0 })).toBe('int')
    expect(mysqlTypeName({ columnType: 8, characterSet: 63, flags: 32 })).toBe('unsigned bigint')
    expect(mysqlTypeName({ columnType: 253, characterSet: 255, flags: 0 })).toBe('varchar')
    expect(mysqlTypeName({ columnType: 253, characterSet: 63, flags: 128 })).toBe('varbinary')
    expect(mysqlTypeName({ columnType: 252, characterSet: 63, flags: 128 })).toBe('blob')
    expect(mysqlTypeName({ columnType: 252, characterSet: 255, flags: 0 })).toBe('text')
    expect(mysqlTypeName({ columnType: 254, characterSet: 255, flags: 256 })).toBe('enum')
  })
})

describe('sqlitePath', () => {
  it.each([
    ['sqlite:///home/me/app.db', '/home/me/app.db', ''],
    ['sqlite://relative.db', 'relative.db', ''],
    ['sqlite:path.db?mode=ro', 'path.db', 'mode=ro'],
    ['file:/tmp/my%20db.sqlite?_pragma=journal_mode(WAL)', '/tmp/my db.sqlite', '_pragma=journal_mode(WAL)'],
    ['sqlite://:memory:', ':memory:', ''],
  ])('%s', (url, path, query) => {
    expect(sqlitePath(url)).toEqual({ path, query })
  })
})

describe('sqlServerConfig', () => {
  it('reads the go-mssqldb URL form', () => {
    const c = sqlServerConfig(
      'sqlserver://sa:Pass%3Bword@db.example:1444?database=app&encrypt=true&TrustServerCertificate=true',
    )
    expect(c).toMatchObject({ server: 'db.example', port: 1444, user: 'sa', password: 'Pass;word', database: 'app' })
    expect(c.options).toMatchObject({ encrypt: true, trustServerCertificate: true })
  })

  it('takes an instance from the path and defaults the rest', () => {
    const c = sqlServerConfig('sqlserver://sa:x@db/SQLEXPRESS')
    expect(c.port).toBeUndefined()
    expect(c.options?.instanceName).toBe('SQLEXPRESS')
    expect(c.options?.encrypt).toBe(false)
    const d = sqlServerConfig('sqlserver://sa:x@db?encrypt=disable&connection+timeout=5')
    expect(d.port).toBe(1433)
    expect(d.connectionTimeout).toBe(5000)
    expect(() => sqlServerConfig('mysql://x')).toThrow('not a SQL Server URL')
  })
})

describe('value text', () => {
  it('formats floats like Go', () => {
    expect(goFloat(1.5)).toBe('1.5')
    expect(goFloat(100000)).toBe('100000')
    expect(goFloat(1234567)).toBe('1.234567e+06')
    expect(goFloat(0.0001)).toBe('0.0001')
    expect(goFloat(0.00001)).toBe('1e-05')
    expect(goFloat(-2.5e-10)).toBe('-2.5e-10')
    expect(goFloat(Math.fround(1.1), 32)).toBe('1.1')
    expect(goFloat(Number.NaN)).toBe('NaN')
    expect(goFloat(Number.NEGATIVE_INFINITY)).toBe('-Inf')
  })

  it('formats times, bytes and others', () => {
    const d = new Date(Date.UTC(2024, 0, 2, 3, 4, 5, 120))
    expect(timeText('datetime2', d)).toBe('2024-01-02 03:04:05.12')
    expect(timeText('datetime2', d, 0.0000345)).toBe('2024-01-02 03:04:05.1200345')
    expect(timeText('date', d)).toBe('2024-01-02')
    expect(timeText('time', new Date(Date.UTC(1970, 0, 1, 10, 0, 0)))).toBe('10:00:00')
    expect(sqlText('varchar', Buffer.from('hé'))).toBe('hé')
    expect(sqlText('blob', Buffer.from('hi'))).toBe('0x6869')
    expect(sqlText('', new Uint8Array([0xff, 0x00]))).toBe('0xFF00')
    expect(sqlText('', 12n)).toBe('12')
    expect(sqlText('bit', true)).toBe('true')
    expect(sqlText('', null)).toBeNull()
  })

  it('groups tree rows', () => {
    expect(
      groupTree(
        [
          { group: 'a', name: 't', kind: 'table', object: 'a.t' },
          { group: 'b', name: '', kind: '', object: '' },
        ],
        'schema',
      ),
    ).toEqual([
      { name: 'a', kind: 'schema', children: [{ name: 't', kind: 'table', object: 'a.t' }] },
      { name: 'b', kind: 'schema' },
    ])
  })
})

// Integration tests against real databases. SQL Server's image is x86 only;
// it runs on Apple Silicon through Docker's emulation. Where it cannot start,
// skip it with SKIP_SQLSERVER=1.

const common = `create table slimdb_items (id int primary key, name varchar(50), qty int, note varchar(100));
  create view slimdb_v as select id, name from slimdb_items;
  insert into slimdb_items values (1, 'ann', 3, 'it''s'), (2, 'bob', null, null), (3, 'cy', 7, 'x;y')`

type Case = {
  name: string
  start: () => Promise<{ url: string; stop: () => Promise<void> }>
  open: (url: string, readOnly: boolean) => Promise<Driver>
  object: string
  /** What a grid edit names, when it is not the same as object. */
  editObject?: string
  group: string
  /** A query that would return a huge number of rows, and what it needs set up first. */
  huge: string
  hugeSetup?: string
  /** Session state: statements whose last one must return "1". */
  sessionState: string
  /** A statement that runs for 10 seconds. */
  slow: string
  /** A way to write past the statement check, to test the server-side guard. */
  serverReadOnly?: boolean
  /** A select of typed values, and the text and column types it must give. */
  values: { sql: string; rows: string[]; types: string[] }
  skip?: boolean
}

const mysqlLike = (image: string): Case['start'] => {
  return async () => {
    const c: StartedMySqlContainer = await new MySqlContainer(image).withDatabase('shop').start()
    return { url: c.getConnectionUri(), stop: () => c.stop().then(() => {}) }
  }
}

const mysqlCase = (name: string, image: string, json: string): Case => ({
  name,
  start: mysqlLike(image),
  open: openMySQL,
  object: '`shop`.`slimdb_items`',
  group: 'shop',
  // MySQL builds a join over information_schema in full before the first row, so use a real table.
  hugeSetup: 'create table big_rows as select ordinal_position as n from information_schema.columns',
  huge: 'select a.* from big_rows a, big_rows b, big_rows c',
  sessionState: 'set @x = 1; create temporary table tmp_x (a int); insert into tmp_x values (@x); select a from tmp_x',
  slow: 'select sleep(10)',
  serverReadOnly: true,
  values: {
    sql: `select cast(1.5 as decimal(10,2)) a, cast('2024-01-02 03:04:05.25' as datetime(2)) b, x'00ff' c,
      cast('2024-01-02' as date) d, 1.5e0 e, 18446744073709551615 f, cast(null as char) g, json_object('k', 1) h`,
    rows: ['1.50', '2024-01-02 03:04:05.25', '0x00FF', '2024-01-02', '1.5', '18446744073709551615', '', '{"k": 1}'],
    types: ['decimal', 'datetime', 'varbinary', 'date', 'double', 'unsigned bigint', 'varchar', json],
  },
})

const cases: Case[] = [
  {
    name: 'sqlite',
    start: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'altivola-sqlite-'))
      const file = join(dir, 'test.db')
      writeFileSync(file, '')
      return { url: `sqlite://${file}`, stop: async () => rmSync(dir, { recursive: true, force: true }) }
    },
    open: openSQLite,
    object: '"main"."slimdb_items"',
    group: 'main',
    huge: 'with recursive c(x) as (select 1 union all select x + 1 from c) select x from c',
    sessionState: 'create temp table tmp_x (a int); insert into tmp_x values (1); select a from tmp_x',
    slow: '',
    serverReadOnly: true,
    values: {
      sql: "select 1.5 a, 1e20 b, x'00ff' c, cast('abc' as blob) d, 42 e, null f, 'x' g, 0.1 h",
      rows: ['1.5', '1e+20', '0x00FF', 'abc', '42', '', 'x', '0.1'],
      types: ['', '', '', '', '', '', '', ''],
    },
  },
  mysqlCase('mysql', 'mysql:8.4', 'json'),
  // MariaDB's JSON is an alias of longtext, sent as varchar.
  mysqlCase('mariadb', 'mariadb:11', 'varchar'),
  {
    name: 'sqlserver',
    skip: process.env.SKIP_SQLSERVER === '1',
    start: async () => {
      const c: StartedMSSQLServerContainer = await new MSSQLServerContainer(
        'mcr.microsoft.com/mssql/server:2022-latest',
      )
        .acceptLicense()
        .start()
      const url = `sqlserver://${c.getUsername()}:${encodeURIComponent(c.getPassword())}@${c.getHost()}:${c.getPort()}?database=master`
      return { url, stop: () => c.stop().then(() => {}) }
    },
    open: openSQLServer,
    object: '[dbo].[slimdb_items]',
    editObject: '[master].[dbo].[slimdb_items]',
    group: 'dbo',
    huge: 'select a.* from sys.all_columns a cross join sys.all_columns b cross join sys.all_columns c',
    sessionState: 'create table #tmp_x (a int); insert into #tmp_x values (1); select a from #tmp_x',
    slow: "waitfor delay '00:00:10'",
    values: {
      sql: `select cast(1.5 as decimal(10,2)) a, cast(12.34 as money) b, cast(1.1 as real) c, cast(1234567 as float) d,
        cast('2024-01-02 03:04:05.1234567' as datetime2) e, cast('2024-01-02' as date) f, 0x00ff g, cast(1 as bit) h,
        cast('6F9619FF-8B86-D011-B42D-00C04FC964FF' as uniqueidentifier) i, cast(9007199254740993 as bigint) j,
        cast('10:11:12.5' as time) k, N'hé' l, cast(null as int) m`,
      rows: [
        '1.50',
        '12.3400',
        '1.1',
        '1.234567e+06',
        '2024-01-02 03:04:05.1234567',
        '2024-01-02',
        '0x00FF',
        'true',
        '6F9619FF-8B86-D011-B42D-00C04FC964FF',
        '9007199254740993',
        '10:11:12.5',
        'hé',
        '',
      ],
      types: [
        'decimal',
        'money',
        'real',
        'float',
        'datetime2',
        'date',
        'varbinary',
        'bit',
        'uniqueidentifier',
        'bigint',
        'time',
        'nvarchar',
        'int',
      ],
    },
  },
]

for (const c of cases) {
  describe.skipIf(c.skip)(c.name, () => {
    let d: Driver
    let url: string
    let stop: (() => Promise<void>) | undefined

    async function must(q: string, limit = 0, db = d): Promise<Result[]> {
      const res = await db.query('', q, limit)
      for (const r of res) if (r.error) throw new Error(`${r.statement}: ${r.error}`)
      return res
    }
    const first = async (q: string, limit = 0) => (await must(q, limit))[0] as Result

    beforeAll(async () => {
      const s = await c.start()
      url = s.url
      stop = s.stop
      d = await c.open(url, false)
      await must(common)
      if (c.hugeSetup) await must(c.hugeSetup)
    }, 300_000)

    afterAll(async () => {
      await d?.close()
      await stop?.()
    }, 60_000)

    it('selects with a limit and marks a table result editable', async () => {
      const r = await first('select * from slimdb_items order by id', 2)
      expect(r.rows).toHaveLength(2)
      expect(r.truncated).toBe(true)
      expect(r.message).toBe('2 rows')
      expect(r.columns[0]?.name).toBe('id')
      expect(r.columns[0]?.type).toMatch(/^int/)
      expect(r.rows[0]?.[3]).toBe("it's")
      expect(r.rows[1]?.[2]).toBeNull()
      expect(r.edit).toMatchObject({ object: c.editObject ?? c.object, key: ['id'] })
      expect((await first('select * from slimdb_v')).edit).toBeUndefined()
      const count = await first('select count(*) from slimdb_items')
      expect(count.edit).toBeUndefined()
      expect(count.rows[0]?.[0]).toBe('3')
    })

    it('reads values as text like the Go driver', async () => {
      const r = await first(c.values.sql)
      expect(r.rows[0]?.map((v) => v ?? '')).toEqual(c.values.rows)
      expect(r.columns.map((col) => col.type ?? '')).toEqual(c.values.types)
    })

    it('runs statements in order and stops at an error', async () => {
      const res = await d.query(
        '',
        'update slimdb_items set qty = qty where id = 1; select nope from nowhere; select 1',
        0,
      )
      expect(res).toHaveLength(2)
      expect(res[0]?.affected).toBe(1)
      expect(res[0]?.message).toBe('1 rows affected')
      expect(res[1]?.error).toBeTruthy()
      await expect(d.query('', '  ; -- nothing', 0)).rejects.toThrow('nothing to run')
    })

    it('keeps session state across statements', async () => {
      const res = await must(c.sessionState)
      expect(res.at(-1)?.rows).toEqual([['1']])
    })

    it.skipIf(!['mysql', 'mariadb'].includes(c.name))('runs the comments of a mysqldump that hold code', async () => {
      const res = await must(`/*!40014 SET @OLD_FK=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
        /*!50001 CREATE VIEW dumped_v AS SELECT id FROM slimdb_items */;
        /*!99999 for a server that does not exist yet */; /*M!999999\\- enable the sandbox mode */;
        select @@foreign_key_checks, count(*) from dumped_v;
        /*!50001 DROP VIEW dumped_v */`)
      expect(res[4]?.rows).toEqual([['0', '3']])
      const ro = await c.open(url, true)
      try {
        const [r] = await ro.query('', '/*!50001 DROP VIEW slimdb_v */', 0)
        expect(r?.error).toBe('this connection is read-only')
      } finally {
        await ro.close()
      }
    })

    it('stops reading a huge result at the limit and keeps the session', async () => {
      const start = Date.now()
      const res = await must(`${c.huge}; select 1`, 5)
      expect(Date.now() - start).toBeLessThan(15_000)
      expect(res[0]?.rows).toHaveLength(5)
      expect(res[0]?.truncated).toBe(true)
      expect(res[1]?.rows).toEqual([['1']])
    }, 30_000)

    it.skipIf(!c.slow)(
      'cancels the running statement when the signal aborts',
      async () => {
        const start = Date.now()
        const res = await d.query('', `${c.slow}; select 1`, 0, AbortSignal.timeout(500))
        expect(Date.now() - start).toBeLessThan(5_000)
        expect(res).toHaveLength(1)
        expect(res[0]?.error).toBe('canceled')
        expect((await first('select 1')).rows).toEqual([['1']])
      },
      20_000,
    )

    it.skipIf(!c.slow)(
      'cancels explain analyze on the server',
      async () => {
        const slow = c.name === 'sqlserver' ? c.slow : 'select sleep(10) from slimdb_items'
        const start = Date.now()
        const [r] = await d.explain('', slow, true, AbortSignal.timeout(500))
        expect(r?.error).toBe('canceled')
        expect(Date.now() - start).toBeLessThan(5_000)
      },
      20_000,
    )

    it('lists the tree and describes a table', async () => {
      const nodes = await d.tree()
      const group = nodes.find((n) => n.name === c.group)
      const kids = (group?.children ?? [])
        .filter((k) => k.name.startsWith('slimdb_'))
        .map((k) => `${k.kind}:${k.object}`)
      expect(kids).toHaveLength(2)
      expect(kids[0]).toBe(`table:${c.object}`)
      expect(kids[1]).toMatch(/^view:/)
      const res = await d.describe('', c.object)
      expect(res.map((r) => r.title)).toEqual(['Columns', 'Indexes', 'Foreign keys'])
      const cols = res[0] as Result
      expect(cols.rows).toHaveLength(4)
      expect(cols.rows[0]?.[0]).toBe('id')
      expect(cols.rows[0]?.[4]).toBe('true')
      await expect(d.describe('', 'slimdb_items')).resolves.toHaveLength(3)
      await expect(d.describe('', 'nope')).rejects.toThrow('table nope not found')
    })

    it('explains, with and without analyze', async () => {
      for (const analyze of [false, true]) {
        const [r] = await d.explain('', 'select * from slimdb_items where id = 1', analyze)
        expect(r?.error, `analyze=${analyze}`).toBeUndefined()
        expect(r?.title).toBe('Plan')
        expect(r?.rows.length).toBeGreaterThan(0)
      }
      const [bad] = await d.explain('', 'select nope from nowhere', false)
      expect(bad?.error).toBeTruthy()
      // explain analyze runs the statement but rolls it back.
      await d.explain('', 'delete from slimdb_items where id = 3', true)
      expect((await first('select count(*) from slimdb_items where id = 3')).rows[0]?.[0]).toBe('1')
    })

    it('applies edits in one transaction', async () => {
      const r = await d.apply?.('', {
        object: c.object,
        ops: [
          { op: 'update', key: { id: '1' }, values: { name: 'anne', qty: '3' } },
          { op: 'insert', values: { id: '10', name: 'new', qty: null } },
          { op: 'delete', key: { id: '2' } },
        ],
      })
      expect(r?.affected).toBe(3)
      expect(r?.message).toBe('updated 1, inserted 1, deleted 1')
      const got = (await first('select id, name from slimdb_items order by id')).rows
      expect(got).toEqual([
        ['1', 'anne'],
        ['3', 'cy'],
        ['10', 'new'],
      ])
      // A key that matches nothing undoes the whole batch.
      await expect(
        d.apply?.('', {
          object: c.object,
          ops: [
            { op: 'insert', values: { id: '20' } },
            { op: 'update', key: { id: '999' }, values: { name: 'x' } },
          ],
        }),
      ).rejects.toThrow('change 2 (update) matched 0 rows instead of 1, nothing was saved')
      expect((await first('select count(*) from slimdb_items where id = 20')).rows[0]?.[0]).toBe('0')
      // A failing statement names the change and rolls back too.
      await expect(d.apply?.('', { object: c.object, ops: [{ op: 'insert', values: { id: '1' } }] })).rejects.toThrow(
        /^change 1 \(insert\): /,
      )
      await expect(d.apply?.('', { object: 'slimdb_v', ops: [{ op: 'delete', key: { id: '1' } }] })).rejects.toThrow(
        'slimdb_v is not a table',
      )
      await expect(
        d.apply?.('', { object: 'nope; drop table slimdb_items', ops: [{ op: 'delete', key: { id: '1' } }] }),
      ).rejects.toThrow()
      await expect(d.apply?.('', { object: c.object, ops: [] })).rejects.toThrow('no changes')
    })

    it('refuses writes on a read-only connection', async () => {
      const ro = await c.open(url, true)
      try {
        const sel = await must('select * from slimdb_items', 0, ro)
        expect(sel[0]?.edit).toBeUndefined()
        const res = await ro.query('', 'delete from slimdb_items', 0)
        expect(res[0]?.error).toBe('this connection is read-only')
        await expect(
          ro.apply?.('', { object: c.object, ops: [{ op: 'delete', key: { id: '1' } }] }),
        ).rejects.toBeInstanceOf(ReadOnlyError)
        const [ex] = await ro.explain('', 'delete from slimdb_items', true)
        expect(ex?.error).toBe('this connection is read-only')
        if (c.serverReadOnly) {
          // A write that slips past the statement check still fails on the server.
          const eng = (ro as unknown as { eng: { session(): Promise<Session> } }).eng
          const s = await eng.session()
          try {
            await expect(s.exec('insert into slimdb_items (id) values (99)')).rejects.toThrow()
          } finally {
            await s.release()
          }
        }
      } finally {
        await ro.close()
      }
    })
  })
}

describe('mysql only', () => {
  let container: StartedMySqlContainer
  let url: string
  let d: Driver

  async function must(q: string, db = d, limit = 0): Promise<Result[]> {
    const res = await db.query('', q, limit)
    for (const r of res) if (r.error) throw new Error(`${r.statement}: ${r.error}`)
    return res
  }

  beforeAll(async () => {
    container = await new MySqlContainer('mysql:8.4').withDatabase('shop').start()
    url = container.getConnectionUri(true)
    d = await openMySQL(url, false)
    await must(
      "create table users (id int primary key, name varchar(50)); insert into users values (1, 'a'), (2, 'b'), (3, 'c')",
    )
  }, 120_000)

  afterAll(async () => {
    await d?.close()
    await container?.stop()
  }, 60_000)

  it('shows BIT as a number and edits binary values as bytes', async () => {
    await must(`create table bin (id binary(16) primary key, data blob, f bit(1), b bit(8), big bit(64));
      insert into bin values (uuid_to_bin('11111111-2222-3333-4444-555555555555'), 0xDEADBEEF, 1, 65, 18446744073709551615)`)
    const read = async () => (await must('select * from bin'))[0]
    const r = await read()
    const id = '0x11111111222233334444555555555555'
    expect(r?.rows).toEqual([[id, '0xDEADBEEF', '1', '65', '18446744073709551615']])
    const save = (values: Record<string, string>) =>
      d.apply?.('', { object: r?.edit?.object ?? '', ops: [{ op: 'update', key: { id }, values }] })
    await save({ data: '0xDEADBEEE', f: '0', b: '7' })
    expect((await read())?.rows).toEqual([[id, '0xDEADBEEE', '0', '7', '18446744073709551615']])
    expect((await must('select length(data) from bin'))[0]?.rows).toEqual([['4']])
    await expect(save({ data: 'hello' })).rejects.toThrow('as hex')
    expect((await read())?.rows[0]?.[1]).toBe('0xDEADBEEE')
  })

  it('saves text as typed on a server without backslash escapes', async () => {
    await must('create table paths (id varchar(50) primary key, p text); insert into paths values (1, null)')
    const plain = await openMySQL(`${url}?sql_mode='NO_BACKSLASH_ESCAPES'`, false)
    try {
      for (const [i, p] of ['C:\\temp', "it's \\' fine", "x' where 1 = 1 -- "].entries()) {
        const op = { op: 'update' as const, key: { id: '1' }, values: { p } }
        await plain.apply?.('', { object: 'paths', ops: [op] })
        expect((await must('select p from paths', plain))[0]?.rows, `value ${i}`).toEqual([[p]])
      }
    } finally {
      await plain.close()
    }
  })

  it('undoes a transaction left open and starts every run with a fresh session', async () => {
    const left = await must('start transaction; delete from users where id = 3')
    expect(left[1]?.message).toBe('1 rows affected (open transaction rolled back at the end of the run)')
    await d.apply?.('', { object: 'users', ops: [{ op: 'update', key: { id: '1' }, values: { name: 'edited' } }] })
    expect((await must('select count(*) from users'))[0]?.rows).toEqual([['3']])
    expect((await must('start transaction; delete from users where id = 3; rollback'))[2]?.message).toBe(
      '0 rows affected',
    )

    await must('create database staging; create table staging.users (id int); insert into staging.users values (1)')
    const state = 'select database(), @x, @@sql_mode, @@character_set_client, connection_id()'
    const fresh = (await must(state))[0]?.rows[0] ?? []
    await must("use staging; set @x = 1, sql_mode = ''; set names latin1; create temporary table mine (a int)")
    const ids = new Set<unknown>()
    for (let i = 0; i < 8; i++) {
      const row = (await must(state))[0]?.rows[0] ?? []
      expect(row.slice(0, 4)).toEqual(fresh.slice(0, 4))
      ids.add(row[4])
    }
    expect(ids.size).toBeLessThanOrEqual(4) // connections are used again
    await must('use staging')
    await must('delete from users where id = 2')
    expect((await must('select count(*) from staging.users'))[0]?.rows).toEqual([['1']])
    await must("insert into users values (2, 'b')")

    // Without a database in the URL there is none after a USE either.
    const bare = await openMySQL(`${url.replace(/\/shop$/, '')}?sql_mode='ANSI'`, false)
    try {
      for (let i = 0; i < 5; i++) {
        expect((await must("select database(), @@sql_mode like '%ANSI%'; use staging", bare))[0]?.rows).toEqual([
          [null, '1'],
        ])
      }
    } finally {
      await bare.close()
    }
  })

  it('shows the rows of a select after a # comment', async () => {
    expect((await must('# all users\nselect id from users'))[0]?.rows).toHaveLength(3)
  })

  it('finishes a procedure that returns more rows than the limit', async () => {
    await must('create table closed (x int)')
    const raw = await createConnection(url)
    await raw.query(
      "create procedure close_month() begin select a.table_name, repeat('x', 2000) from information_schema.columns a; insert into closed values (1); end",
    )
    await raw.end()
    const r = (await must('call close_month()', d, 100))[0]
    expect(r?.rows).toHaveLength(100)
    expect(r?.truncated).toBe(true)
    expect((await must('select count(*) from closed'))[0]?.rows).toEqual([['1']])
  })

  it('keeps read-only on when a comment hides code', async () => {
    const ro = await openMySQL(url, true)
    try {
      for (const q of [
        '/*!80000 set session transaction_read_only = 0, @x = */ (select 1)',
        '/*!80000 delete from users where id in */ (select 1)',
      ]) {
        expect((await ro.query('', q, 0))[0]?.error, q).toBe('this connection is read-only')
      }
      await must('select /*!40001 SQL_NO_CACHE */ id as `update` from users # delete', ro)
      await must('with x as (select 1 as a) select * from x', ro)
      // Still on after the session was reset.
      for (let i = 0; i < 6; i++) {
        expect((await must('select @@transaction_read_only', ro))[0]?.rows).toEqual([['1']])
      }
      expect((await must('select count(*) from users'))[0]?.rows).toEqual([['3']])
    } finally {
      await ro.close()
    }
  })
})

it('batchWrites', () => {
  expect(batchWrites('select 1 from t inner merge join s on 1 = 1 option (merge union, hash join)')).toBe(false)
  expect(batchWrites('select * into #a from t')).toBe(false)
  expect(batchWrites('select * into a from t')).toBe(true)
  expect(batchWrites('merge t using s on t.a = s.a when matched then delete;')).toBe(true)
  expect(batchWrites('select a from t disable trigger x on t')).toBe(true)
  expect(batchWrites("select '; delete from t', [drop] from t /* create */")).toBe(false)
  // T-SQL reads each of these numbers to its end, and then the word.
  for (const n of ['0e', '1.e', '.5e+', '$1', '$1.5', '$.', '0x', '1e5']) {
    expect(batchWrites(`select ${n}insert into t values (1)`), n).toBe(true)
  }
  expect(batchWrites('select $action, a$delete, $1e from t')).toBe(false)
  expect(batchWrites("select * from openquery(srv, 'delete from t')")).toBe(true)
  expect(batchWrites("select * from openquery(srv, 'select * from openquery(b, ''drop table t'')')")).toBe(true)
  expect(batchWrites("select * from openquery(srv, 'select [update] from t')")).toBe(false)
})

describe.skipIf(process.env.SKIP_SQLSERVER === '1')('sqlserver only', () => {
  let container: StartedMSSQLServerContainer
  let d: Driver
  const url = (db: string) =>
    `sqlserver://${container.getUsername()}:${encodeURIComponent(container.getPassword())}@${container.getHost()}:${container.getPort()}?database=${db}`

  async function must(q: string, db = d, limit = 0): Promise<Result[]> {
    const res = await db.query('', q, limit)
    for (const r of res) if (r.error) throw new Error(`${r.statement}: ${r.error}`)
    return res
  }

  beforeAll(async () => {
    container = await new MSSQLServerContainer('mcr.microsoft.com/mssql/server:2022-latest').acceptLicense().start()
    const master = await openSQLServer(url('master'), false)
    await must('create database prod; create database staging', master)
    await master.close()
    d = await openSQLServer(url('prod'), false)
  }, 300_000)

  afterAll(async () => {
    await d?.close()
    await container?.stop()
  }, 60_000)

  it('marks decimals that arrive rounded and does not edit by them', async () => {
    await must(`create table amounts (id int primary key, amount decimal(38,10), m money, bin varbinary(8));
      insert into amounts values (1, 12345678901234567.8912345678, 922337203685477.5807, 0xDEAD), (2, 12345.5, 0.1, null);
      create table by_amount (amount decimal(38, 4) primary key, v int); insert into by_amount values (9007199254740993, 1)`)
    const r = (await must('select * from amounts order by id'))[0]
    expect(r?.rows).toEqual([
      ['1', '≈12345678901234568', '≈922337203685477.6', '0xDEAD'],
      ['2', '12345.5000000000', '0.1000', null],
    ])
    expect(r?.warning).toBe('numbers with ≈ are rounded (amount, m), cast them to text to see every digit')
    expect(r?.edit?.columns).toEqual(['id', '', '', 'bin'])
    expect((await must('select * from amounts where id = 2'))[0]).toMatchObject({
      edit: { columns: ['id', 'amount', 'm', 'bin'] },
    })
    expect((await must('select * from by_amount'))[0]?.edit).toBeUndefined()
    await d.apply?.('', { object: 'amounts', ops: [{ op: 'update', key: { id: '1' }, values: { bin: '0xBEEF' } }] })
    expect((await must('select bin, cast(amount as varchar(50)) from amounts where id = 1'))[0]?.rows).toEqual([
      ['0xBEEF', '12345678901234567.8912345678'],
    ])
  })

  it('shows a decimal with the digits it has', async () => {
    const values = ['0.1', '123456.78', '-0.3', '0.000000000000000001', '-0.0000012', '7', '0', '99999.99999']
    const casts = [18, 22].flatMap((scale) => values.map((v) => `cast(${v} as decimal(38, ${scale}))`))
    await must(`create table exact (id decimal(38,18) primary key, v int); insert into exact values (0.1, 1)`)
    const text = casts.map((c, i) => `${c} c${i}, cast(${c} as varchar(60)) t${i}`)
    const row = (await must(`select ${text.join(', ')}`))[0]?.rows[0] ?? []
    for (let i = 0; i < row.length; i += 2) expect(row[i], casts[i / 2]).toBe(row[i + 1])
    // The key finds its row again.
    const key = (await must('select * from exact'))[0]?.rows[0]?.[0] ?? null
    await d.apply?.('', { object: 'exact', ops: [{ op: 'update', key: { id: key }, values: { v: '2' } }] })
    expect((await must('select v from exact'))[0]?.rows).toEqual([['2']])
  })

  it('finishes a procedure or script that returns more rows than the limit', async () => {
    await must('create table closed (x int)')
    await must(`create procedure close_month as
      select a.object_id, replicate('x', 2000) r from sys.all_objects a cross join (select top 5 1 n from sys.all_objects) b
      insert into closed values (1)`)
    for (const [i, q] of [
      'exec close_month',
      "select a.object_id, replicate('x', 2000) r from sys.all_objects a\ninsert into closed values (2)",
    ].entries()) {
      const r = (await must(q, d, 100))[0]
      expect(r?.rows).toHaveLength(100)
      expect(r?.truncated).toBe(true)
      expect((await must('select count(*) from closed'))[0]?.rows).toEqual([[String(i + 1)]])
    }
  })

  it('stays read-only in a script without semicolons', async () => {
    await must(`create table people (id int primary key, name varchar(50), [update] int);
      insert into people values (1, 'ann', 1), (2, 'bob', 2)`)
    const ro = await openSQLServer(url('prod'), true)
    try {
      for (const q of [
        'delete from people',
        "select * from people where id = 1\nupdate people set name = 'CHANGED'",
        'with x as (select * from people) delete from x',
        'select * into people_copy from people',
        'select 1delete from people',
        'select 1 begin tran commit',
        'select 0ecommit select 0edelete from people',
        'select $1commit select $1delete from people',
        "select 1 exec('delete from people')",
      ]) {
        expect((await ro.query('', q, 0)).at(-1)?.error, q).toBe('this connection is read-only')
      }
      for (const q of [
        'select [update], "update", name as [delete] from people -- drop table people',
        "/* insert */ select 'delete from people' as insert_note, updated = 1, @@trancount from people",
        'with [merge] as (select * from people) select * from [merge] where name in (select name from people)',
        'select p.name from people p inner merge join people q on q.id = p.id option (merge join)',
        'select * from people for json path',
        'select * into #copy from people\nselect count(*) from #copy',
        'use staging\nselect db_name()',
      ])
        await must(q, ro)
      // Several statements still share one session.
      expect((await must('select * into #t from people; select count(*) from #t', ro)).at(-1)?.rows).toEqual([['2']])
      const [plan] = await ro.explain('', 'select 1\ndelete from people', true)
      expect(plan?.error).toBe('this connection is read-only')

      // What the statement check does not see is undone by the server.
      const eng = (ro as unknown as { eng: { session(): Promise<Session> } }).eng
      const s = await eng.session()
      await s.exec('delete from people')
      await s.release()
      expect((await must('select count(*) from people'))[0]?.rows).toEqual([['2']])
    } finally {
      await ro.close()
    }
  })

  it('runs a script with variables as one batch', async () => {
    await must('create table vars (id int primary key, n int); insert into vars values (1, 1), (2, 2), (3, 3)')
    const res = await must(`select count(*) from vars;
      declare @id int = 2;
      delete from vars where id = @id;
      update vars set n = 0;`)
    expect(res).toHaveLength(2)
    expect(res[0]?.rows).toEqual([['3']])
    expect(res[1]?.message).toBe('ran as one batch')
    expect((await must('select id, n from vars'))[0]?.rows).toEqual([
      ['1', '0'],
      ['3', '0'],
    ])
    const read = (await must('declare @id int = 1; select id, n from vars where id = @id; select 5 as five'))[0]
    expect(read?.rows).toEqual([['1', '0']])
    expect(read?.warning).toBe('this gave 2 results, only the first is shown')
    const cut = (await must('declare @n int = 1; select a.* from sys.all_columns a, sys.all_columns b', d, 5))[0]
    expect(cut).toMatchObject({ truncated: true })
    expect(cut?.rows).toHaveLength(5)
  })

  it('creates a procedure with its whole body and runs none of it', async () => {
    await must('create table logs (id int); insert into logs values (1), (2), (3)')
    await must(`create procedure purge as
      delete from logs where id < 2;
      delete from logs;`)
    expect((await must('select count(*) from logs'))[0]?.rows).toEqual([['3']])
    await must('exec purge')
    expect((await must('select count(*) from logs'))[0]?.rows).toEqual([['0']])
  })

  it('edits the database the rows came from', async () => {
    for (const db of ['prod', 'staging']) {
      await must(`use ${db}; create table users (id int primary key, name varchar(50) default 'x');
        insert into users values (1, '${db}'), (2, '${db}')`)
    }
    const all = 'select name from prod.dbo.users where id = 1 union all select name from staging.dbo.users where id = 1'
    for (const script of ['use staging; select * from users', 'select * from staging.dbo.users']) {
      const r = (await must(script)).at(-1)
      expect(r?.edit).toEqual({ object: '[staging].[dbo].[users]', key: ['id'], columns: ['id', 'name'] })
      await d.apply?.('', {
        object: r?.edit?.object ?? '',
        ops: [{ op: 'update', key: { id: '1' }, values: { name: script } }],
      })
      expect((await must(all))[0]?.rows).toEqual([['prod'], [script]])
    }
    const cols = (await d.describe('', 'staging.dbo.users'))[0]
    expect(cols?.rows.map((r) => [r[0], r[1], r[3], r[4]])).toEqual([
      ['id', 'int', null, 'true'],
      ['name', 'varchar(50)', "('x')", 'false'],
    ])
    await expect(d.describe('', 'other.staging.dbo.users')).rejects.toThrow('on another server')
  })
})

describe('sqlite opening', () => {
  it('needs an existing file', async () => {
    await expect(openSQLite('sqlite:///no/such/file.db', false)).rejects.toThrow(
      'sqlite file /no/such/file.db: stat /no/such/file.db: no such file or directory (create it first, e.g. with sqlite3 /no/such/file.db "vacuum")',
    )
    await expect(openSQLite('sqlite://', false)).rejects.toThrow('sqlite URL needs a file path')
  })

  it('opens :memory: with foreign keys on and reads values as text', async () => {
    const d = await openSQLite('sqlite://:memory:', false)
    try {
      const res = await d.query(
        '',
        `create table p (id integer primary key);
        create table c (id integer primary key, p int references p(id), b blob, r real);
        insert into c values (1, 5, x'00ff', 1.5)`,
        0,
      )
      expect(res.at(-1)?.error).toMatch(/FOREIGN KEY/)
      await d.query(
        '',
        "create table bl (id blob primary key, data blob, t text); insert into bl values (x'0102', x'DEADBEEF', '0xAB')",
        0,
      )
      const [b] = await d.query('', 'select * from bl', 0)
      expect(b?.rows).toEqual([['0x0102', '0xDEADBEEF', '0xAB']])
      const key = { id: '0x0102' }
      await d.apply?.('', { object: 'bl', ops: [{ op: 'update', key, values: { data: '0xDEADBEEE', t: '0xAC' } }] })
      const [got] = await d.query('', 'select hex(data), t from bl', 0)
      expect(got?.rows).toEqual([['DEADBEEE', '0xAC']])
      const [r] = await d.query('', "select 9007199254740993 as big, x'00ff' as b, 1234567.0 as f, 'x' as s", 0)
      expect(r?.rows).toEqual([['9007199254740993', '0x00FF', '1.234567e+06', 'x']])
    } finally {
      await d.close()
    }
  })
})
