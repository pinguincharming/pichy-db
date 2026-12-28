import assert from 'node:assert/strict'
import test from 'node:test'
import type { Cell, Conn, Result } from '../src/lib/api.ts'
import {
  asCSV,
  asJSON,
  barScale,
  buildOps,
  displayNumber,
  emptyPending,
  fieldTexts,
  originalFor,
  prettyJSON,
  replaceResult,
  rereadScript,
  withChange,
} from '../src/lib/grid.ts'

function result(values: Cell[], name = 'orders', type = ''): Result {
  return { columns: [{ name, type }], rows: values.map((v) => [v]), affected: 0, truncated: false, ms: 0 }
}

test('untyped SQLite counts and signed SQL decimals share a zero baseline', () => {
  assert.deepEqual(barScale(result(['4', null, '8']), 0)?.segment(4), { left: 0, width: 50 })
  const scale = barScale(result(['-25.00', '75.00'], 'delta', 'numeric'), 0)
  assert.deepEqual(scale?.segment(-25), { left: 0, width: 25 })
  assert.deepEqual(scale?.segment(0), { left: 25, width: 0 })
  assert.deepEqual(scale?.segment(75), { left: 25, width: 75 })
  assert.deepEqual(barScale(result([-8, -4]), 0)?.segment(-4), { left: 50, width: 50 })
})

test('IDs, keys, mixed data and constant columns do not get bars', () => {
  for (const name of ['id', 'ID', 'order_id', 'userId', 'zip']) assert.equal(barScale(result([1, 2], name), 0), null)
  const r = result([1, 2])
  r.edit = { object: 'orders', columns: ['order_number'], key: ['order_number'] }
  assert.equal(barScale(r, 0), null)
  for (const values of [
    [null, null],
    [1, 1],
    [2, true],
    ['001', '002'],
    [1, Infinity],
    ['9', 'unknown'],
    [1, Number.MAX_VALUE],
  ])
    assert.equal(barScale(result(values), 0), null)
})

test('grouping preserves precision and never alters CSV or JSON', () => {
  const r = result(['12345.6700', '-98765.4321'], 'amount', 'decimal(12,4)')
  const csv = asCSV(r),
    json = asJSON(r)
  assert.ok(barScale(r, 0))
  assert.equal(displayNumber('12345.6700'), '12,345.6700')
  assert.equal(displayNumber('-98765.4321'), '-98,765.4321')
  assert.equal(asCSV(r), csv)
  assert.equal(asJSON(r), json)
})

import {
  captureRun,
  compareRows,
  keyOptions,
  profile,
  type Run,
  type Snapshot,
  summarize,
} from '../src/lib/analysis.ts'

function snapshot(rows: Cell[][]): Snapshot {
  return { columns: ['id', 'city'], rows, total: rows.length, partial: false, keys: [0] }
}

test('selection includes nulls but only aggregates numbers', () => {
  assert.deepEqual(summarize([null, true, '', -3, '7', 'Paris']), {
    count: 6,
    numbers: 2,
    nulls: 1,
    sum: 4,
    min: -3,
    max: 7,
    avg: 2,
  })
  assert.equal(summarize([null, '']).avg, null)
  const p = profile(['12', '12', '13', null])
  assert.equal(p.distinct, 2)
  assert.equal(p.bins[0], 2)
  assert.equal(p.bins[9], 1)
  assert.deepEqual(profile(['A', 'A', 'B']).top, [
    ['A', 2],
    ['B', 1],
  ])
})

test('compare matches keys independently of order and shows old and new values', () => {
  const a = snapshot([
      [1, 'A'],
      [2, 'B'],
      [3, 'C'],
    ]),
    b = snapshot([
      [2, 'B'],
      [1, 'D'],
      [4, 'E'],
    ])
  assert.deepEqual(compareRows(a, b, [0]), [
    { before: [1, 'A'], after: [1, 'D'] },
    { after: [4, 'E'] },
    { before: [3, 'C'] },
  ])
  assert.deepEqual(compareRows(a, snapshot([...a.rows].reverse()), []), [])
})
test('nullable and duplicate identifiers are never offered for matching', () => {
  const a = snapshot([
      [1, 'A'],
      [1, 'A'],
      [null, 'C'],
    ]),
    b = snapshot([
      [1, 'A'],
      [null, 'C'],
    ])
  assert.deepEqual(keyOptions(a, b), [])
  assert.deepEqual(compareRows(a, b, []), [{ before: [1, 'A'] }])
  const c = snapshot([
    [1, 'B'],
    [1, 'C'],
  ])
  c.keys = [0, 1]
  assert.deepEqual(keyOptions(c, c), [[0, 1], [1]])
})
test('run history is bounded and records partial, large and failed results', () => {
  let runs: Run[] = []
  const r = result(Array.from({ length: 800 }, (_, i) => i))
  for (let i = 0; i < 12; i++) runs = captureRun(runs, 'select 1', 'db', 'Query', 12, [r])
  assert.equal(runs.length, 10)
  assert.equal(runs[0]?.number, 12)
  assert.equal(runs[9]?.number, 3)
  assert.equal(runs[0]?.results[0]?.rows.length, 500)
  assert.equal(runs[0]?.results[0]?.partial, true)
  const next = captureRun(runs, 'a'.repeat(100000), '', 'Query', 1, [
    result(['x'.repeat(300000)]),
    { ...result([]), error: 'Failed' },
  ])[0]
  assert.equal(next?.results[0]?.rows.length, 0)
  assert.equal(next?.results[1]?.error, 'Failed')
  assert.equal(next?.clipped, true)
})

test('run numbering resumes after the latest saved run on reload', () => {
  const first = captureRun([], 'select 1', '', 'Query', 1, [], 12)
  assert.equal(first[0]?.number, 13)
  const second = captureRun(first, 'select 2', '', 'Query', 1, [], 12)
  assert.equal(second[0]?.number, 14)
})

test('saving one result reads only that one again and keeps the edits of the others', () => {
  const edit = { upd: { 0: { 0: { value: 'x', text: 'x', wire: 'x' } } }, del: {}, ins: [] }
  const tab = { results: [result(['a']), result(['b'])], pending: { 0: edit, 1: edit } }
  const next = replaceResult(tab, 0, [result([]), result(['saved'])])
  assert.deepEqual(
    next.results.map((r) => r.rows),
    [[['saved']], [['b']]],
  )
  assert.deepEqual(next.pending, { 1: edit })
})

test('reading a result again keeps the database the script picked and leaves out its writes', () => {
  const script = [
    '-- look at staging\nuse staging',
    "insert into log values ('x')",
    'set search_path = app',
    'select * from settings',
    'select * from users -- all',
  ]
  const results = script.map((statement) => ({ ...result([]), statement }))
  assert.equal(
    rereadScript(results, 4),
    '-- look at staging\nuse staging\n;\nset search_path = app\n;\nselect * from users -- all',
  )
  assert.equal(rereadScript([result([])], 0), undefined)
})

test('MongoDB edits keep every digit of large numbers', () => {
  const conn = { id: 'm', name: 'm', kind: 'mongo', url: '', readOnly: false } as Conn
  const doc =
    '{"_id":1541815603606036481,"note":"a, \\"b\\": {1}","item":{"ref":1541815603606036481,"price":10.0,"tags":[]}}'
  const r: Result = {
    ...result([]),
    columns: [{ name: '_id' }, { name: 'note' }, { name: 'item' }],
    rows: [['1541815603606036481', 'a', '{}']],
    docs: [doc],
    edit: { object: 'orders', key: ['_id'], columns: ['_id', 'note', 'item'] },
  }
  assert.deepEqual([...fieldTexts(doc).keys()], ['_id', 'note', 'item'])
  assert.equal(originalFor(r, conn, { row: 0 }, 1).text, 'a, "b": {1}')
  const text = originalFor(r, conn, { row: 0 }, 2).text
  assert.equal(text, '{"ref":1541815603606036481,"price":10.0,"tags":[]}')
  const pending = withChange(emptyPending(), r, conn, { row: 0 }, 2, text.replace('10.0', '11.0'), false)
  assert.deepEqual(buildOps(r, conn, pending), [
    {
      op: 'update',
      key: { _id: '1541815603606036481' },
      values: { item: '{"ref":1541815603606036481,"price":11.0,"tags":[]}' },
    },
  ])
  const strings = fieldTexts('{"_id":{"$oid":"65a1b2c3d4e5f60718293a4b"},"n":null,"":"x"}')
  assert.equal(strings.get('_id'), '{"$oid":"65a1b2c3d4e5f60718293a4b"}')
  assert.equal(strings.get(''), '"x"')
})

test('formatting JSON never changes a value', () => {
  assert.equal(prettyJSON('1541815603606036481'), '1541815603606036481')
  assert.equal(prettyJSON('1.10'), '1.10')
  assert.equal(
    prettyJSON('{"a":1.10,"b":[1541815603606036481,{}],"c":[],"d":{"e":"x, {y}"}}').replace(/\s+/g, ' '),
    '{ "a": 1.10, "b": [ 1541815603606036481, {} ], "c": [], "d": { "e": "x, {y}" } }',
  )
  const value = { a: [1, { b: null }], 'c"d': 'e\\', f: {}, g: [[]], h: true }
  assert.equal(prettyJSON(JSON.stringify(value)), JSON.stringify(value, null, 2))
  assert.equal(prettyJSON('{not json'), '{not json')
})

test('Copy JSON keeps columns that share a name', () => {
  const r: Result = {
    ...result([]),
    columns: [{ name: 'id' }, { name: 'id' }, { name: 'id_2' }, { name: 'id' }],
    rows: [['1', '900', 'x', 'y']],
  }
  assert.deepEqual(JSON.parse(asJSON(r)), [{ id: '1', id_3: '900', id_2: 'x', id_4: 'y' }])
})

test('rounded numbers still count in sums', () => {
  assert.equal(summarize(['≈12345678901234568', '1']).numbers, 2)
})
