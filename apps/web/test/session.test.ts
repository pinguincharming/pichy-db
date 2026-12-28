import assert from 'node:assert/strict'
import test from 'node:test'
import { codeFromHash } from '../src/lib/session.ts'

test('reads the one-time code from the address', () => {
  assert.equal(codeFromHash('#code=aB3_-x'), 'aB3_-x')
  assert.equal(codeFromHash(''), '')
  assert.equal(codeFromHash('#other=1'), '')
})
