import sql from 'mssql'
import { dialects, type SqlArg } from '../edit.ts'
import { firstKeyword, splitQualified, splitTSQL, sqlTokens } from '../sqlsplit.ts'
import { type Cell, type Column, type Driver, emptyResult, errorMessage, type Result, type TreeNode } from '../types.ts'
import {
  column,
  columnTypes,
  goFloat,
  groupTree,
  type Queryer,
  queryResult,
  queryStrings,
  type Rows,
  type Session,
  SqlDB,
  type SqlEngine,
  sqlText,
  strictBinaryArg,
  type TableRef,
  type TreeRow,
  type Tx,
} from './sqldb.ts'

const truthy = (v: string) => ['true', 'yes', '1', 't', 'mandatory'].includes(v.toLowerCase())

/** Reads a whole number of seconds from a URL parameter, in milliseconds. */
function seconds(name: string, v: string): number {
  const n = Number(v)
  if (!/^\d+$/.test(v.trim()) || !Number.isFinite(n)) throw new Error(`invalid ${name} '${v}'`)
  return n * 1000
}

/**
 * Turns the go-mssqldb URL form, sqlserver://user:pass@host:1433/instance?database=app,
 * into an mssql config. Parameter names are case-insensitive, as they were in Go.
 */
export function sqlServerConfig(raw: string): sql.config {
  const u = new URL(raw)
  if (u.protocol !== 'sqlserver:') throw new Error(`not a SQL Server URL: ${u.protocol}//...`)
  const options: NonNullable<sql.config['options']> = {
    // Like go-mssqldb, encrypt is off unless asked for.
    encrypt: false,
    trustServerCertificate: false,
    useUTC: true,
    appName: 'pichy-db',
  }
  const cfg: sql.config = {
    server: u.hostname.replace(/^\[(.*)\]$/, '$1') || 'localhost',
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    options,
    arrayRowMode: true,
    connectionTimeout: 15_000,
    requestTimeout: 0,
    pool: { max: 4, min: 0, idleTimeoutMillis: 60_000 },
  }
  const instance = decodeURIComponent(u.pathname.replace(/^\//, ''))
  if (u.port) cfg.port = Number(u.port)
  else if (instance) options.instanceName = instance
  else cfg.port = 1433
  for (const [key, value] of u.searchParams) {
    switch (key.toLowerCase()) {
      case 'database':
      case 'initial catalog':
        cfg.database = value
        break
      case 'user id':
        cfg.user = value
        break
      case 'password':
        cfg.password = value
        break
      case 'encrypt': {
        const v = value.toLowerCase()
        if (v === 'strict') options.encrypt = 'strict' as unknown as boolean
        else if (v === 'disable') options.encrypt = false
        else options.encrypt = truthy(v)
        break
      }
      case 'trustservercertificate':
        options.trustServerCertificate = truthy(value)
        break
      case 'app name':
        options.appName = value
        break
      case 'connection timeout':
      case 'dial timeout':
        cfg.connectionTimeout = seconds(key, value) || 15_000
        break
    }
  }
  return cfg
}

/**
 * Connects to SQL Server. It has no session switch for read-only, so every read-only run happens in a transaction
 * that is rolled back, and statements with a word that writes are refused. Use a login with read access for a hard
 * guarantee.
 */
export async function openSQLServer(url: string, readOnly: boolean): Promise<Driver> {
  const pool = new sql.ConnectionPool(sqlServerConfig(url))
  pool.on('error', () => {}) // a dropped idle connection is replaced on next use
  try {
    await pool.connect()
  } catch (e) {
    await pool.close().catch(() => {})
    throw e
  }
  return new SqlDB(new SQLServerEngine(pool, readOnly), readOnly)
}

/** What mssql tells about a result column. */
type ColumnMeta = {
  name: string
  type?: { declaration?: string }
  scale?: number
}

const typeName = (c: ColumnMeta) => {
  const t = c.type?.declaration ?? ''
  return t === 'variant' ? 'sql_variant' : t
}

/**
 * The driver gives decimals as JavaScript numbers, which are exact to 15 digits. A longer one comes out rounded, and
 * toFixed would fill it up with digits that are not in the database: 0.1 with 18 decimals is 0.100000000000000006.
 */
function decimalText(v: number, scale: number): string {
  const text = String(v)
  if (Math.abs(v) >= 1e21) return `≈${v.toPrecision(15)}`
  const [mantissa = '', exponent] = text.split('e-')
  const digits = mantissa.replace(/\D/g, '').replace(/^0+/, '')
  if (digits.length > 15 || Math.abs(v) > Number.MAX_SAFE_INTEGER) return `≈${text}`
  // Below 0.000001 the text has an exponent.
  const plain = exponent ? `${v < 0 ? '-' : ''}0.${'0'.repeat(Number(exponent) - 1)}${digits}` : text
  const [whole, fraction = ''] = plain.split('.')
  return scale ? `${whole}.${fraction.padEnd(scale, '0')}` : `${whole}`
}
const decimals = ['decimal', 'numeric', 'money', 'smallmoney']

/** Which columns hold a decimal that came out rounded. */
const roundedIn = (meta: ColumnMeta[], rows: Cell[][]): number[] =>
  meta.flatMap((c, i) =>
    decimals.includes(typeName(c)) && rows.some((row) => String(row[i] ?? '').startsWith('≈')) ? [i] : [],
  )

/** A value as text, like the Go driver's: Go float format, times without a zone. */
function cellText(c: ColumnMeta, v: unknown): Cell {
  const t = typeName(c)
  if (typeof v === 'number') {
    if (t === 'float') return goFloat(v, 64)
    if (t === 'real') return goFloat(v, 32)
    if (decimals.includes(t)) return decimalText(v, t.endsWith('money') ? 4 : (c.scale ?? 0))
  }
  return sqlText(t, v)
}

/** A row as an array; FOR JSON / FOR XML results come back as an object with one key. */
const rowValues = (row: unknown): unknown[] =>
  Array.isArray(row) ? row : Object.values((row ?? {}) as Record<string, unknown>)

const toRows = (meta: ColumnMeta[], rows: unknown[]): Cell[][] =>
  rows.map((row) => rowValues(row).map((v, i) => cellText(meta[i] ?? { name: '' }, v)))

const columnsOf = (meta: ColumnMeta[], typed = true): Column[] =>
  meta.map((c) => column(c.name, typed ? typeName(c) : ''))

type Recordset = unknown[] & { columns?: ColumnMeta[] }

const metaOf = (rs: Recordset | undefined): ColumnMeta[] => rs?.columns ?? []

type Parent = sql.ConnectionPool | sql.Transaction

function request(parent: Parent, args: SqlArg[] = []): sql.Request {
  const r = new sql.Request(parent as sql.ConnectionPool)
  r.arrayRowMode = true
  args.forEach((a, i) => {
    r.input(`p${i + 1}`, a)
  })
  return r
}

/** A Queryer over any mssql parent: the pool, a transaction or a pinned connection. */
function queryer(parent: Parent): Queryer {
  return {
    all: async (q, args = []) => {
      const res = await request(parent, args).query(q)
      const rs = res.recordsets as unknown as Recordset[]
      const first = rs[0]
      const meta = metaOf(first)
      return { columns: columnsOf(meta), rows: toRows(meta, first ?? []) }
    },
  }
}

/**
 * Runs catalog queries inside database db, whatever database the session is in.
 * sys views and functions such as object_id() read the database sp_executesql is called from.
 */
function inDatabase(q: Queryer, db: string): Queryer {
  return {
    all: (query, args = []) => {
      const names = args.map((_, i) => `@p${i + 1}`)
      const params = names.length
        ? `, N'${names.map((n) => `${n} nvarchar(max)`).join(', ')}', ${names.join(', ')}`
        : ''
      return q.all(
        `exec ${dialects.sqlserver.quote(db)}.sys.sp_executesql N'${query.replaceAll("'", "''")}'${params}`,
        args,
      )
    },
  }
}

const sum = (ns: number[] | undefined) => (ns ?? []).reduce((a, b) => a + b, 0)

/**
 * Words that change something or run other code. All are reserved in T-SQL, so a column with such a name has to be
 * written in [brackets] or quotes and does not count. T-SQL needs no semicolons, so they can stand anywhere.
 */
const writeWords = new Set(
  `insert update delete merge into exec execute create alter drop truncate grant revoke deny backup restore dbcc
  kill shutdown reconfigure writetext updatetext trigger commit rollback save`.split(/\s+/),
)

/** Whether a batch holds more than reads. "merge join" is a hint, and "into #t" only fills a temp table. */
export function batchWrites(stmt: string): boolean {
  const tokens = [...sqlTokens(stmt, { brackets: true })]
  // These run a string on another server, where nothing is rolled back.
  const remote = tokens.some((t) => t.kind === 'word' && ['openquery', 'openrowset'].includes(t.text))
  return tokens.some((t, i) => {
    if (remote && /^['"]/.test(t.text)) return batchWrites(t.text.slice(1, -1).replaceAll("''", "'"))
    if (t.kind !== 'word' || !writeWords.has(t.text)) return false
    const next = tokens[i + 1]
    if (t.text === 'merge') return next?.text !== 'join' && next?.text !== 'union'
    if (t.text === 'into') return !(next?.kind === 'word' && next.text.startsWith('#'))
    return true
  })
}

/** Errors of a linked server that cannot take part in a transaction (no MSDTC). */
const noDistributedTx = new Set([7390, 7391, 7395, 8501, 8522])
const errorNumber = (e: unknown) => (e as { number?: number } | undefined)?.number ?? 0

/** A tedious connection, as far as this file uses it. */
type TdsConnection = { reset(cb: (err?: Error) => void): void; close(): void }

class SQLServerEngine implements SqlEngine {
  readonly dialect = dialects.sqlserver
  readonly syntax = { brackets: true }
  readonly pool: Queryer

  constructor(
    private p: sql.ConnectionPool,
    private readOnly = false,
  ) {
    this.pool = queryer(p)
  }

  split(script: string): string[] {
    return splitTSQL(script)
  }

  arg(type: string, text: string): SqlArg {
    return strictBinaryArg(type, text)
  }

  writes(stmt: string): boolean {
    return batchWrites(stmt)
  }

  close(): Promise<void> {
    return this.p.close()
  }

  /**
   * Takes one connection out of the pool and returns an mssql parent that
   * runs every request on it, the way a Transaction does, but without a
   * transaction around them.
   */
  private async pin(): Promise<{ parent: Parent; done: () => Promise<void> }> {
    const pool = this.p as unknown as {
      acquire(requester: unknown): Promise<TdsConnection>
      release(c: TdsConnection): void
      config: unknown
    }
    const conn = await pool.acquire(this)
    const parent = {
      config: pool.config,
      connected: true,
      acquire: (_r: unknown, cb: (err: Error | null, c?: TdsConnection, cfg?: unknown) => void) =>
        setImmediate(cb, null, conn, pool.config),
      release: () => {},
    }
    const done = () =>
      new Promise<void>((resolve) => {
        // Like database/sql, reset the session (USE, SET, temp tables) before the next user gets it.
        conn.reset((err) => {
          if (err) conn.close()
          pool.release(conn)
          resolve()
        })
      })
    return { parent: parent as unknown as Parent, done }
  }

  async session(): Promise<Session> {
    const { parent, done } = await this.pin()
    const plain = (stmt: string) => request(parent).batch(stmt)
    // What the statement check missed is undone at the end of the run.
    let undo = this.readOnly
    if (undo) await plain('begin transaction')
    const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
      try {
        return await run()
      } catch (e) {
        if (!undo || !noDistributedTx.has(errorNumber(e))) throw e
        // Without MSDTC a linked server can only be read outside of a transaction. The statement check still holds.
        undo = false
        await plain('if @@trancount > 0 rollback transaction')
        return run()
      }
    }
    const cancelOn = (r: sql.Request, signal?: AbortSignal) => {
      const cancel = () => r.cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      return () => signal?.removeEventListener('abort', cancel)
    }
    return {
      ...queryer(parent),
      exec: (stmt, signal) =>
        guarded(async () => {
          const r = request(parent)
          const off = cancelOn(r, signal)
          try {
            return sum((await r.batch(stmt)).rowsAffected)
          } finally {
            off()
          }
        }),
      rows: (stmt, limit, signal) => {
        // Stopping a procedure or a script that writes would leave it half done.
        const toTheEnd = batchWrites(stmt) || firstKeyword(stmt, this.syntax).startsWith('sp_')
        const read = () =>
          new Promise<Rows & { truncated: boolean }>((resolve, reject) => {
            const r = request(parent)
            r.stream = true
            const off = cancelOn(r, signal)
            let sets = 0
            let meta: ColumnMeta[] = []
            const rows: Cell[][] = []
            let truncated = false
            let failed: unknown
            r.on('recordset', (cols: ColumnMeta[]) => {
              if (sets++ === 0) meta = cols
            })
            r.on('row', (row: unknown) => {
              // Only the first result set is read, as in Go.
              if (sets !== 1 || truncated) return
              if (limit > 0 && rows.length >= limit) {
                // Reading a big table to the end can take minutes: cancel the statement instead.
                truncated = true
                if (!toTheEnd) r.cancel()
                return
              }
              rows.push(toRows(meta, [row])[0] ?? [])
            })
            r.on('error', (e: unknown) => {
              failed ??= e
            })
            r.on('done', () => {
              off()
              const canceledByUs = truncated && (failed as { code?: string } | undefined)?.code === 'ECANCEL'
              if (failed && !canceledByUs) reject(failed)
              else resolve({ columns: columnsOf(meta), rows, truncated, rounded: roundedIn(meta, rows) })
            })
            r.batch(stmt)
          })
        return guarded(read)
      },
      release: async () => {
        if (undo) await plain('if @@trancount > 0 rollback transaction').catch(() => {})
        await done()
      },
    }
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = new sql.Transaction(this.p)
    await tx.begin()
    try {
      const out = await fn({
        ...queryer(tx),
        exec: async (q, args) => sum((await request(tx, args).query(q)).rowsAffected),
      })
      await tx.commit()
      return out
    } catch (e) {
      await tx.rollback().catch(() => {})
      throw e
    }
  }

  async tree(): Promise<TreeNode[]> {
    const { rows } = await this.pool.all(`
      select s.name, coalesce(o.name, ''), coalesce(rtrim(o.type), ''),
        coalesce(quotename(s.name) + '.' + quotename(o.name), '')
      from sys.schemas s
      left join sys.objects o on o.schema_id = s.schema_id and o.type in ('U', 'V') and o.is_ms_shipped = 0
      where s.name not in ('sys', 'INFORMATION_SCHEMA', 'guest')
        and s.name not like 'db[_]%'
        and (o.object_id is not null or s.name = 'dbo')
      order by s.name, o.name`)
    const out: TreeRow[] = rows.map(([schema, name, typ, object]) => ({
      group: String(schema),
      name: String(name),
      kind: typ === 'V' ? 'view' : 'table',
      object: String(object),
    }))
    return groupTree(out, 'schema')
  }

  /**
   * Lets SQL Server itself parse the name with OBJECT_ID, so every form it accepts (db.dbo.t, dbo.t, [dbo].[t], t)
   * works. The reference names the database: a grid edit runs on another connection, which is in the default
   * database again, not in the one the user picked with USE.
   */
  async resolve(session: Queryer, ref: string): Promise<TableRef> {
    const parts = splitQualified(ref)
    if (parts.length > 3) throw new Error(`table ${ref} is on another server`)
    const db = parts.length === 3 ? parts[0] : (await queryStrings(session, 'select db_name()'))[0]
    const q = inDatabase(session, db ?? '')
    const { rows } = await q.all(
      `select schema_name(o.schema_id), o.name, rtrim(o.type),
        quotename(db_name()) + '.' + quotename(schema_name(o.schema_id)) + '.' + quotename(o.name)
      from sys.objects o where o.object_id = object_id(@p1) and o.type in ('U', 'V')`,
      [ref],
    )
    const row = rows[0]
    if (!row) throw new Error(`table ${ref} not found`)
    const object = String(row[3])
    return {
      schema: String(row[0]),
      name: String(row[1]),
      isTable: row[2] === 'U',
      object,
      cols: await queryStrings(q, 'select name from sys.columns where object_id = object_id(@p1) order by column_id', [
        object,
      ]),
      types: await columnTypes(
        q,
        'select name, type_name(system_type_id) from sys.columns where object_id = object_id(@p1)',
        [object],
      ),
      pk: await queryStrings(
        q,
        `select c.name from sys.indexes i
        join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
        join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
        where i.object_id = object_id(@p1) and i.is_primary_key = 1 order by ic.key_ordinal`,
        [object],
      ),
    }
  }

  async describe(session: Queryer, t: TableRef): Promise<Result[]> {
    const q = inDatabase(session, splitQualified(t.object)[0] ?? '')
    const sections: [string, string][] = [
      [
        'Columns',
        `select c.name,
          ty.name + case
            when ty.name in ('varchar', 'char', 'varbinary', 'binary')
              then '(' + case when c.max_length = -1 then 'max' else cast(c.max_length as varchar) end + ')'
            when ty.name in ('nvarchar', 'nchar')
              then '(' + case when c.max_length = -1 then 'max' else cast(c.max_length / 2 as varchar) end + ')'
            when ty.name in ('decimal', 'numeric')
              then '(' + cast(c.precision as varchar) + ',' + cast(c.scale as varchar) + ')'
            else '' end as type,
          case when c.is_nullable = 1 then 'true' else 'false' end as nullable,
          object_definition(c.default_object_id) as [default],
          case when exists (select 1 from sys.indexes i
            join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
            where i.object_id = c.object_id and i.is_primary_key = 1 and ic.column_id = c.column_id)
            then 'true' else 'false' end as primary_key,
          case when c.is_identity = 1 then 'identity' end as extra
        from sys.columns c join sys.types ty on ty.user_type_id = c.user_type_id
        where c.object_id = object_id(@p1) order by c.column_id`,
      ],
      [
        'Indexes',
        `select i.name, i.type_desc as type, case when i.is_unique = 1 then 'true' else 'false' end as [unique],
          (select string_agg(c.name, ', ') within group (order by ic.key_ordinal)
            from sys.index_columns ic join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
            where ic.object_id = i.object_id and ic.index_id = i.index_id and ic.is_included_column = 0) as columns
        from sys.indexes i where i.object_id = object_id(@p1) and i.type > 0 order by i.name`,
      ],
      [
        'Foreign keys',
        `select fk.name,
          (select string_agg(c.name, ', ') from sys.foreign_key_columns fc
            join sys.columns c on c.object_id = fc.parent_object_id and c.column_id = fc.parent_column_id
            where fc.constraint_object_id = fk.object_id) as columns,
          quotename(schema_name(r.schema_id)) + '.' + quotename(r.name) as [references]
        from sys.foreign_keys fk join sys.objects r on r.object_id = fk.referenced_object_id
        where fk.parent_object_id = object_id(@p1) order by fk.name`,
      ],
    ]
    const out: Result[] = []
    for (const [title, query] of sections) out.push(await queryResult(q, title, query, [t.object]))
    return out
  }

  /**
   * Turns on SHOWPLAN_TEXT, which returns the estimated plan without running
   * the statement. With analyze the statement runs under STATISTICS PROFILE
   * in a transaction that is rolled back.
   */
  async explain(stmt: string, analyze: boolean, signal?: AbortSignal): Promise<Result> {
    const { parent, done } = await this.pin()
    const batch = async (q: string, signal?: AbortSignal) => {
      const r = request(parent)
      const cancel = () => r.cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        return await r.batch(q)
      } finally {
        signal?.removeEventListener('abort', cancel)
      }
    }
    // The plan is the last result set: SHOWPLAN_TEXT first echoes the
    // statement, STATISTICS PROFILE follows the statement's own rows.
    const lastSet = (res: sql.IResult<unknown>): Result => {
      const sets = res.recordsets as unknown as Recordset[]
      const last = sets.filter((s) => metaOf(s).length > 0).at(-1)
      const meta = metaOf(last)
      return emptyResult({ columns: columnsOf(meta, false), rows: toRows(meta, last ?? []) })
    }
    try {
      if (!analyze) {
        await batch('set showplan_text on')
        try {
          return lastSet(await batch(stmt, signal))
        } finally {
          await batch('set showplan_text off').catch(() => {})
        }
      }
      await batch('begin transaction')
      try {
        await batch('set statistics profile on')
        const r = lastSet(await batch(stmt, signal))
        await batch('set statistics profile off').catch(() => {})
        return r
      } finally {
        await batch('if @@trancount > 0 rollback transaction').catch(() => {})
      }
    } catch (e) {
      return emptyResult({ error: errorMessage(e) })
    } finally {
      await done()
    }
  }
}
