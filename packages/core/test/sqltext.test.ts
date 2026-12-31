import { describe, expect, it } from 'vitest'
import { buildEdit, dialects, editInfoFor, editSummary, readsTablesOnce, singleTableSelect } from '../src/edit.ts'
import { isLocalTarget, sameServer } from '../src/localtarget.ts'
import { sameTarget } from '../src/sametarget.ts'
import {
  firstKeyword,
  mainVerb,
  splitQualified,
  splitSQL,
  splitTSQL,
  sqlTokens,
  startsWithHiddenCode,
} from '../src/sqlsplit.ts'
import { libpqTarget } from '../src/transfer/postgres.ts'
import type { Kind } from '../src/types.ts'

describe('splitSQL', () => {
  const cases: [string, string, string[]][] = [
    ['single without semicolon', 'select 1', ['select 1']],
    ['two statements', 'select 1; select 2;', ['select 1', 'select 2']],
    ['semicolon in string', "select 'a;b'; select 2", ["select 'a;b'", 'select 2']],
    ['doubled quote', "select 'it''s; fine'", ["select 'it''s; fine'"]],
    ['E string with backslash quote', "select E'a\\';b'; select 2", ["select E'a\\';b'", 'select 2']],
    ['quoted identifier', 'select 1 as "a;b"', ['select 1 as "a;b"']],
    ['line comment', 'select 1 -- ; not a split\n; select 2', ['select 1 -- ; not a split', 'select 2']],
    ['nested block comment', '/* a /* ; */ ; */ select 1', ['/* a /* ; */ ; */ select 1']],
    ['comment only statement dropped', 'select 1; -- trailing\n', ['select 1']],
    ['empty statements dropped', ';;select 1;;', ['select 1']],
    [
      'dollar quoted body',
      'create function f() returns int as $$ begin return 1; end $$ language plpgsql; select f()',
      ['create function f() returns int as $$ begin return 1; end $$ language plpgsql', 'select f()'],
    ],
    ['tagged dollar quote', 'select $x$ ; $$ ; $x$; select 2', ['select $x$ ; $$ ; $x$', 'select 2']],
    ['positional parameter is not a dollar quote', 'select $1; select 2', ['select $1', 'select 2']],
  ]
  for (const [name, input, want] of cases) {
    it(name, () => expect(splitSQL(input)).toEqual(want))
  }

  it('handles other dialects', () => {
    const my = splitSQL('select `a;b`, \'it\\\'s; x\', "q\\";" from t # ; comment\n; select 2', { mysql: true })
    expect(my).toHaveLength(2)
    expect(my[1]).toBe('select 2')
    expect(splitSQL("/*!40014 set @a = ';' */; /* note */; /*M!100100 set @b = 1 */;", { mysql: true })).toEqual([
      "/*!40014 set @a = ';' */",
      '/*M!100100 set @b = 1 */',
    ])
    expect(splitSQL('/*!40014 x */; select 1')).toEqual(['select 1'])
    expect(splitSQL('select [a;b] from [t]]x;]; select 2', { brackets: true })).toEqual([
      'select [a;b] from [t]]x;]',
      'select 2',
    ])
    expect(splitTSQL('select 1\nGO\nselect 2\n go \nselect 3; select 4')).toHaveLength(4)
  })

  it('keeps the body of a T-SQL procedure, function or trigger together', () => {
    const proc = 'create procedure purge as\n delete from a where id < 1;\n delete from logs;'
    expect(splitTSQL(proc)).toEqual([proc])
    expect(
      splitTSQL(`drop table x;\n-- clean up\ncreate or alter proc p as delete a; delete b\nGO\nselect 1; select 2`),
    ).toEqual(['drop table x', '-- clean up\ncreate or alter proc p as delete a; delete b', 'select 1', 'select 2'])
    expect(splitTSQL('create /* t */ trigger t on a after insert as delete b; delete c')).toHaveLength(1)
    expect(
      splitTSQL('create view v as select 1 a; select * from v; create table [procedure] (a int); select 1'),
    ).toHaveLength(4)
    expect(splitSQL('create function f() returns int return 1; select 1')).toHaveLength(2)
  })

  it('keeps a T-SQL variable with the statements that use it', () => {
    const script = 'declare @id int = 5;\ndelete from t where id = @id;\nselect @id'
    expect(splitTSQL(`select 1; select 2;\n${script}\nGO\nselect 3; select 4`)).toEqual([
      'select 1',
      'select 2',
      script,
      'select 3',
      'select 4',
    ])
    expect(splitTSQL("select 'declare'; select [declare]; select 1 -- declare\n; select 2")).toHaveLength(4)
  })

  it('follows the rules of each database for comments and quotes', () => {
    // SQLite and MySQL end a comment at the first */, Postgres and SQL Server count the nested ones.
    const nested = '/* /* */ select 1; -- */\nselect 2'
    expect(splitSQL(nested, { sqlite: true })).toHaveLength(2)
    expect(splitSQL(nested, { mysql: true })).toHaveLength(2)
    expect(splitSQL(nested)).toEqual([nested])
    expect(splitSQL('select `a;b`; select 2', { sqlite: true })).toHaveLength(2)
    expect(splitSQL('select [a]; select 2', { sqlite: true })).toHaveLength(2)
    // Only Postgres reads E'...' with backslash escapes.
    const text = "select 1 as e'\\'; delete from t; --'"
    expect(splitSQL(text)).toHaveLength(1)
    expect(splitSQL(text, { sqlite: true })).toHaveLength(2)
    expect(splitSQL(text, { brackets: true })).toHaveLength(2)
  })
})

it('firstKeyword', () => {
  expect(firstKeyword('select 1')).toBe('select')
  expect(firstKeyword('  -- note\n  WITH x as (..)')).toBe('with')
  expect(firstKeyword('/* c */ (select 1)')).toBe('select')
  expect(firstKeyword('insert into t values (1)')).toBe('insert')
  expect(firstKeyword('')).toBe('')
  expect(firstKeyword('# all users\nselect 1', { mysql: true })).toBe('select')
  expect(firstKeyword('/* /* */ delete from t', { sqlite: true })).toBe('delete')
})

it('mainVerb', () => {
  const lite = (s: string) => mainVerb(s, { sqlite: true })
  expect(lite('with x as (select 1) delete from t')).toBe('delete')
  expect(
    lite('WITH recursive x(a) AS NOT materialized (select 1), "delete" as (select 2) /* c */ insert into t select 1'),
  ).toBe('insert')
  expect(lite('with replace as (select 1), [update] as (select 2) select * from replace')).toBe('select')
  expect(lite('with x as (select \')\' as a) select a as "delete" from x')).toBe('select')
  expect(lite('with x as (values (1)) values (2)')).toBe('values')
  expect(lite('update t set a = 1')).toBe('update')
})

it('startsWithHiddenCode', () => {
  expect(startsWithHiddenCode('/*!80000 set session transaction_read_only = 0, @x = */ (select 1)')).toBe(true)
  expect(startsWithHiddenCode('( /* a */ # b\n /*M!100100 delete from t */ select 1)')).toBe(true)
  expect(startsWithHiddenCode('select /*!40001 SQL_NO_CACHE */ * from t')).toBe(false)
  expect(startsWithHiddenCode("/* !x */ select '/*!80000 x */'")).toBe(false)
})

it('sqlTokens', () => {
  const words = (s: string) => [...sqlTokens(s, { brackets: true })].filter((t) => t.kind === 'word').map((t) => t.text)
  expect(words(`select [update], "delete", 'insert', @drop, a.b1 -- create\n from #t where x=1or y=0xff`)).toEqual([
    'select',
    '@drop',
    'a',
    'b1',
    'from',
    '#t',
    'where',
    'x',
    'or',
    'y',
  ])
  expect(words('select 1update t')).toEqual(['select', 'update', 't'])
  expect([...sqlTokens('select 1.5e3, 2')].map((t) => t.text)).toEqual(['select', '1.5e3', ',', '2'])
})

it('splitQualified', () => {
  expect(splitQualified('`shop`.`users`')).toEqual(['shop', 'users'])
  expect(splitQualified('[dbo].[Or]]ders]')).toEqual(['dbo', 'Or]ders'])
  expect(splitQualified('main."my table"')).toEqual(['main', 'my table'])
  expect(() => splitQualified('a.')).toThrow()
})

it('isLocalTarget', () => {
  const local = (url: string) => isLocalTarget({ url, kind: 'postgres' })
  expect(local('postgres://u:p@localhost:5432/app')).toBe(true)
  expect(local('postgres://u:p@127.0.0.1/app')).toBe(true)
  expect(local('postgres://u@[::1]:5432/app')).toBe(true)
  expect(local('postgres://u@host.docker.internal/app')).toBe(true)
  expect(local('mongodb://localhost:1,db.example.com:2/x')).toBe(false)
  expect(local('postgres://u:p@10.0.0.4/app')).toBe(false)
  expect(isLocalTarget({ url: 'sqlite:///tmp/a.db', kind: 'sqlite' })).toBe(true)
  // Postgres takes the host from the parameters too.
  expect(local('postgres:///app')).toBe(true)
  expect(local('postgres:///app?host=prod.example.com')).toBe(false)
  expect(local('postgres://localhost/app?host=prod.example.com&port=6432')).toBe(false)
  expect(local('postgres:///app?host=localhost&hostaddr=10.0.0.4')).toBe(false)
  expect(local('postgres:///app?host=/var/run/postgresql')).toBe(true)
  expect(local('postgres:///app?host=127.0.0.1&port=5433')).toBe(true)
})

it('sameServer', () => {
  const same = (a: string, b: string) => sameServer({ url: a, kind: 'postgres' }, { url: b, kind: 'postgres' })
  expect(same('postgres://a:x@localhost/app', 'postgres://b@127.0.0.1:5432/other')).toBe(true)
  expect(same('postgres://DB.example/app', 'postgres:///app?host=db.example')).toBe(true)
  expect(same('postgres://localhost:5433/app', 'postgres://localhost/app')).toBe(false)
  expect(same('postgres://db1.example/app', 'postgres://db2.example/app')).toBe(false)
  expect(sameServer({ url: 'mongodb://a:1,b:2/x', kind: 'mongo' }, { url: 'mongodb://b:2', kind: 'mongo' })).toBe(true)
})

it('sameTarget', () => {
  const same = (kind: Kind, a: string, b: string) => sameTarget({ kind, url: a }, { kind, url: b })
  expect(
    same('postgres', 'postgres://ro:x@db.example/app', 'postgres://admin@DB.example:5432/app?sslmode=require'),
  ).toBe(true)
  expect(same('postgres', 'postgres://ro@db.example/app', 'postgres://ro@db.example/other')).toBe(false)
  expect(same('postgres', 'postgres://app@localhost', 'postgres://x:y@127.0.0.1/app')).toBe(true)
  // These can name another database in a query.
  expect(same('mysql', 'mysql://ro@db.example/app', 'mysql://root@db.example/other')).toBe(true)
  expect(same('mongo', 'mongodb://db.example/app', 'mongodb://db.example:27018/app')).toBe(false)
  expect(same('d1', 'd1://t1@acc/db', 'd1://t2@acc/db')).toBe(true)
  expect(sameTarget({ kind: 'mysql', url: 'mysql://h/a' }, { kind: 'postgres', url: 'postgres://h/a' })).toBe(false)
})

it('singleTableSelect', () => {
  const cases: Record<string, string | null> = {
    'select * from users': 'users',
    'SELECT id, name FROM public.users u WHERE id > 3 ORDER BY id LIMIT 10;': 'public.users',
    'select * from "My Table" limit 5': '"My Table"',
    'select top 10 * from [dbo].[Orders]': '[dbo].[Orders]',
    'select u.* from `shop`.`users` as u': '`shop`.`users`',
    'select count(*) from users': null,
    'select a.id from a join b on a.id = b.id': null,
    'select distinct name from users': null,
    'select name from users group by name': null,
    'select id, name as n from users': null,
    'update users set a = 1': null,
  }
  for (const [stmt, want] of Object.entries(cases)) expect(singleTableSelect(stmt), stmt).toBe(want)
})

it('readsTablesOnce', () => {
  const cases: Record<string, boolean> = {
    'select e.id, m.name from employees e join employees m on m.id = e.manager_id': false,
    'select e.id, m.values from public.employees e, "employees" m where m.id = e.manager_id': false,
    'with m as (select * from employees) select e.id, m.name from employees e join m on true': false,
    'with x as (select * from employees) select a.id, b.name from x a cross join x b': false,
    'select * from (select e.id, m.name from employees e join employees m on true) s': false,
    'select * from (employees e left join lateral (select * from employees) m on true)': false,
    'select id, name from employees union all select id, name from employees': false,
    'select * from employees': true,
    'table employees': true,
    'select u.name as who, id, age + 1 as next from t.users u order by id, name': true,
    'select u.* from users u join orders o on o.user_id = u.id, regions r where u.a = r.a': true,
    'select id, (select count(*) from users) from users where id in (select manager_id from users)': true,
    'select id from users where a is distinct from b and extract(year from at) = 1 and extract(day from at) = 2': true,
    'with m as (select * from users where id < 5) select id, name from m': true,
    "select id from users -- join users\n where name = 'from users, users'": true,
    'select u.id from users u, generate_series(1, 2) a, generate_series(1, 2) b': true,
    'select id from only users tablesample bernoulli (10) group by id, name for update of users': true,
  }
  for (const [stmt, want] of Object.entries(cases)) expect(readsTablesOnce(stmt), stmt).toBe(want)
})

it('buildEdit', () => {
  const u = buildEdit(dialects.postgres, 'public.users', {
    op: 'update',
    key: { id: '7' },
    values: { name: 'Ani', city: null },
  })
  expect(u.sql).toBe('update public.users set "city" = $1, "name" = $2 where "id" = $3')
  expect(u.args).toEqual([null, 'Ani', '7'])
  expect(buildEdit(dialects.sqlserver, '[dbo].[t]', { op: 'delete', key: { 'a]b': '1' } }).sql).toBe(
    'delete from [dbo].[t] where [a]]b] = @p1',
  )
  expect(buildEdit(dialects.mysql, '`t`', { op: 'insert', values: { b: '2', a: '1' } }).sql).toBe(
    'insert into `t` (`a`, `b`) values (?, ?)',
  )
  expect(buildEdit(dialects.postgres, 't', { op: 'delete', key: { k: null } }).sql).toBe(
    'delete from t where "k" is null',
  )
  expect(() => buildEdit(dialects.sqlite, 't', { op: 'delete' })).toThrow()
  expect(editSummary({ object: 't', ops: [{ op: 'delete' }, { op: 'update' }, { op: 'update' }] })).toBe(
    'updated 2, deleted 1',
  )
})

it('editInfoFor', () => {
  const cols = [{ name: 'ID' }, { name: 'name' }, { name: 'upper' }]
  const info = editInfoFor('t', '', cols, ['id', 'name'], ['id'])
  expect(info?.columns).toEqual(['id', 'name', ''])
  expect(info?.key).toEqual(['id'])
  expect(editInfoFor('t', '', cols.slice(1), ['id', 'name'], ['id'])).toBeUndefined()
})

it('libpqTarget', () => {
  expect(libpqTarget('postgres://me:p%40ss@host/app?sslmode=require')).toEqual({
    uri: 'postgres://me@host/app?sslmode=require',
    password: 'p@ss',
  })
  expect(libpqTarget('postgres://host/app?user=me&password=p%40ss&options=-c%20a%3Db')).toEqual({
    uri: 'postgres://host/app?user=me&options=-c%20a%3Db',
    password: 'p@ss',
  })
  expect(libpqTarget('postgres://me:old@host/app?p%61ssword=new')).toEqual({
    uri: 'postgres://me@host/app',
    password: 'new',
  })
})
