import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ask, useQuestion } from '../src/lib/ask.ts'

const src = fileURLToPath(new URL('../src', import.meta.url))

test('nothing uses the browser dialogs, which show nothing in the desktop app', () => {
  const found: string[] = []
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue
    for (const [i, line] of readFileSync(`${src}/${file}`, 'utf8').split('\n').entries()) {
      if (/(?<![\w.])(?:window\.)?(?:confirm|alert|prompt)\(/.test(line.replace(/^\s*(?:\/\/|\*).*/, ''))) {
        found.push(`${file}:${i + 1}`)
      }
    }
  }
  assert.deepEqual(found, [])
})

test('ask waits for the answer', async () => {
  let answered: boolean | undefined
  const waiting = ask('2 rows will be deleted.', 'Delete 2 rows').then((yes) => {
    answered = yes
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(answered, undefined)
  assert.equal(useQuestion.getState().question?.action, 'Delete 2 rows')
  useQuestion.getState().question?.answer(true)
  await waiting
  assert.equal(answered, true)
  assert.equal(useQuestion.getState().question, null)
})

test('a new question answers the open one with no', async () => {
  const first = ask('a', 'A')
  const second = ask('b', 'B')
  assert.equal(await first, false)
  useQuestion.getState().question?.answer(true)
  assert.equal(await second, true)
})
