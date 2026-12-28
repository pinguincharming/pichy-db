import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const started: ChildProcess[] = []
afterEach(() => {
  for (const s of started.splice(0)) s.kill('SIGKILL')
})

async function serve(...args: string[]) {
  const s = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/main.ts', 'serve', '--no-browser', '--addr', '127.0.0.1:0', ...args],
    { env: { ...process.env, PICHY_DB_HOME: mkdtempSync(join(tmpdir(), 'pichy-db-')), PICHY_DB_TOKEN: 'secret' } },
  )
  started.push(s)
  const url = /http:\/\/[^/#\s]+/.exec(String((await once(s.stdout, 'data'))[0]))?.[0] ?? ''
  const call = (path: string, body?: object) =>
    fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-pichy-db-token': 'secret', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  return { s, call }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the server started by the desktop app', () => {
  it('stops when the app is gone', async () => {
    const { s, call } = await serve('--stop-with-parent')
    expect((await call('/api/health')).status).toBe(200)
    const exit = once(s, 'exit')
    s.stdin.end()
    await exit
  }, 15_000)

  it('keeps running while the app is open', async () => {
    const { s, call } = await serve('--stop-with-parent')
    await wait(6_000) // longer than the watcher waits before it ends the process
    expect((await call('/api/health')).status).toBe(200)
    expect(s.exitCode).toBeNull()
  }, 20_000)

  it('stops even while a SQLite query keeps it busy', async () => {
    const { s, call } = await serve('--stop-with-parent')
    const { connection } = (await (await call('/api/connections/sample', {})).json()) as { connection: { id: string } }
    const query = 'with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c'
    call(`/api/connections/${connection.id}/query`, { query }).catch(() => {})
    await wait(500)
    const exit = once(s, 'exit')
    s.stdin.end()
    await exit
  }, 20_000)

  it('goes on without the flag, so it can run in the background', async () => {
    const { s, call } = await serve()
    s.stdin.end()
    await wait(1_000)
    expect((await call('/api/health')).status).toBe(200)
    expect(s.exitCode).toBeNull()
  }, 15_000)
})
