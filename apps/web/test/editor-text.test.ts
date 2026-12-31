import assert from 'node:assert/strict'
import test from 'node:test'
import { history, redo, undo } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { blockAt, EditorStates } from '../src/lib/editor-text.ts'

test('runs one block, also with the cursor on the blank line between two', () => {
  const read = 'select *\nfrom sessions;'
  const remove = 'delete from sessions;'
  for (const gap of ['\n\n', '\n  \t\n', '\n\n\n\n']) {
    const doc = `${read}${gap}${remove}`
    const second = read.length + gap.length
    for (let pos = 0; pos <= doc.length; pos++) assert.equal(blockAt(doc, pos), pos < second ? read : remove, `${pos}`)
  }
})

test('finds the block at the edges of the text', () => {
  assert.equal(blockAt('\n\nselect 1', 0), 'select 1')
  assert.equal(blockAt('\n\nselect 1\n\nselect 2', 0), 'select 1')
  assert.equal(blockAt('select 1\n\n', 10), 'select 1')
  assert.equal(blockAt('select 1', 8), 'select 1')
  assert.equal(blockAt('', 0), '')
  assert.equal(blockAt(' \n\n', 2), '')
})

const create = (doc: string) => EditorState.create({ doc, extensions: [history()] })
const type = (state: EditorState, insert: string) => state.update({ changes: { from: state.doc.length, insert } }).state
const run = (command: typeof undo, state: EditorState) => {
  let next = state
  command({ state, dispatch: (tr) => (next = tr.state) })
  return next
}

test('undo stays inside its own query', () => {
  const states = new EditorStates()
  const a = type(states.open('a', 'delete from users', create), ' where id = 1')
  states.keep('a', a)

  const b = states.open('b', 'select 1', create)
  assert.equal(run(undo, b).doc.toString(), 'select 1')
  states.keep('b', type(b, ', 2'))

  const back = states.open('a', a.doc.toString(), create)
  const undone = run(undo, back)
  assert.equal(undone.doc.toString(), 'delete from users')
  assert.equal(run(redo, undone).doc.toString(), 'delete from users where id = 1')
})

test('a text that changed elsewhere, or a query that is gone, starts without undo steps', () => {
  const states = new EditorStates()
  states.keep('a', type(create('one'), ' two'))
  assert.equal(run(undo, states.open('a', 'three', create)).doc.toString(), 'three')
  states.prune(['b'])
  assert.equal(run(undo, states.open('a', 'one two', create)).doc.toString(), 'one two')
})
