import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Jobs } from '@app/api'
import { Manager, type Result, Store } from '@app/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { createApp, isLoopbackHost, tokenHeader } from '../src/app.ts'
import { Codes } from '../src/codes.ts'
import { compact, createMcpServer } from '../src/mcp.ts'

function setup() {
  const store = new Store(mkdtempSync(join(tmpdir(), 'altivola-db-')))
  const webDir = mkdtempSync(join(tmpdir(), 'altivola-db-web-'))
  writeFileSync(join(webDir, 'index.html'), '<title>Pichy DB</title>')
  mkdirSync(join(webDir, 'assets'))
  writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log(1)')
  const dbs = new Manager()
  const signIn = new Codes()
  const app = createApp({ store, dbs, jobs: new Jobs(dbs), token: 'secret', signIn, webDir, reportError: () => {} })
  const call = (path: string, init: RequestInit & { host?: string; token?: string | null } = {}) => {
    const headers = new Headers(init.headers)
    headers.set('host', init.host ?? 'localhost:7789')
    if (init.token !== null) headers.set(tokenHeader, init.token ?? 'secret')
    return app.request(`http://localhost${path}`, { ...init, headers })
  }
  return { store, dbs, call, signIn }
}

describe('web server', () => {
  it('only answers on loopback hosts', async () => {
    const { call } = setup()
    expect((await call('/api/health', { host: 'evil.example:7789' })).status).toBe(403)
    expect((await call('/', { host: '127.0.0.1:7789' })).status).toBe(200)
    expect(isLoopbackHost('[::1]:7789')).toBe(true)
    expect(isLoopbackHost('localhost.evil.example')).toBe(false)
  })

  it('needs the token for the API', async () => {
    const { call } = setup()
    expect((await call('/api/health', { token: null })).status).toBe(401)
    expect((await call('/api/health', { token: 'wrong' })).status).toBe(401)
    expect(await (await call('/api/health')).json()).toEqual({ ok: true })
    const legacy = await call('/api/health', { token: null, headers: { 'X-Altivola-Db-Token': 'secret' } })
    expect(legacy.status).toBe(200)

    expect((await call('/rpc/health', { method: 'POST', token: null })).status).toBe(401)
    // The docs page holds no data.
    expect((await call('/api', { token: null })).status).toBe(200)
  })

  it('never gives the token to someone who only reaches the port', async () => {
    const { call, store, signIn } = setup()
    store.save({ name: 'pg', url: 'postgres://u:hunter2@localhost/app' })
    signIn.issue()
    for (const path of ['/', '/index.html', '/some/route', '/api', '/api/spec.json', '/session', '/assets/app.js']) {
      const res = await call(path, { token: null })
      const all = `${await res.text()} ${JSON.stringify([...res.headers])}`
      expect(all, path).not.toMatch(/secret|hunter2/)
    }
    for (const body of ['', '{}', '{"code":""}', '{"code":"guess"}', '{"code":["x"]}', '{"code":null}']) {
      const res = await call('/session', { method: 'POST', token: null, body })
      expect(res.status, body).toBe(401)
      expect(await res.text()).not.toContain('secret')
    }
    expect((await call('/api/connections?token=secret', { token: null })).status).toBe(401)
  })

  it('signs a page in with a code that works once, or with the token itself', async () => {
    const { call, signIn } = setup()
    const code = signIn.issue()
    const post = (c: string) => call('/session', { method: 'POST', token: null, body: JSON.stringify({ code: c }) })
    expect(await (await post(code)).json()).toEqual({ token: 'secret' })
    expect((await post(code)).status).toBe(401)
    expect(
      (
        await call('/session', {
          method: 'POST',
          token: null,
          host: 'evil.example',
          body: JSON.stringify({ code: signIn.issue() }),
        })
      ).status,
    ).toBe(403)
    expect((await post('secret')).status).toBe(200)
  })

  it('downloads a dump with a link that holds no token', async () => {
    const { call, store } = setup()
    const c = store.save({ name: 'r', url: 'redis://localhost:1' })
    const other = store.save({ name: 's', url: 'redis://localhost:2' })
    expect((await call(`/files/dump/${c.id}?mode=data`, { method: 'POST', token: null })).status).toBe(401)
    const { url } = (await (await call(`/files/dump/${c.id}?mode=data`, { method: 'POST' })).json()) as { url: string }
    expect(url).toMatch(new RegExp(`^/files/dump/${c.id}\\?mode=data&code=`))
    expect(url).not.toContain('secret')
    // Past the token check, then refused because Redis cannot be dumped.
    expect((await call(url, { token: null })).status).toBe(400)
    expect((await call(url.replace(c.id, other.id), { token: null })).status).toBe(401)
    expect((await call(url.replace(/code=.*/, 'code=x'), { token: null })).status).toBe(401)
    expect((await call(url.replace('/files/dump/', '/files/import/'), { token: null })).status).toBe(401)
  })

  it('pins the script of the docs page', async () => {
    const { call } = setup()
    const html = await (await call('/api', { token: null })).text()
    const scripts = [...html.matchAll(/<script[^>]*src=[^>]*>/g)].map((m) => m[0])
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toMatch(/@scalar\/api-reference@\d+\.\d+\.\d+\/.* integrity="sha384-[^"]+" crossorigin/)
  })

  it('serves assets and the page for every other path', async () => {
    const { call } = setup()
    expect(await (await call('/some/route', { token: null })).text()).toContain('Pichy DB')
    const asset = await call('/assets/app.js', { token: null })
    expect(asset.headers.get('content-type')).toContain('javascript')
    expect((await call('/../../etc/passwd', { token: null })).status).toBe(200) // the page, not the file
  })

  it('saves, lists and deletes connections', async () => {
    const { call } = setup()
    const res = await call('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'local/pg', url: 'postgres://localhost/app' }),
    })
    expect(res.status).toBe(200)
    const saved = (await res.json()) as { id: string }
    expect(saved).toMatchObject({ name: 'local/pg', kind: 'postgres', readOnly: false })
    expect(await (await call('/api/connections')).json()).toHaveLength(1)
    const bad = await call('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', url: 'http://nope' }),
    })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { message: string }).message).toMatch(/unsupported URL scheme/)
    expect((await call(`/api/connections/${saved.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await call('/api/connections/nope/tree')).status).toBe(404)
  })

  it('adds the sample library once and it can be browsed', async () => {
    const { call, store } = setup()
    const add = () => call('/api/connections/sample', { method: 'POST' })
    const first = (await (await add()).json()) as { connection: { id: string; url: string }; query: string }
    expect(first.connection).toMatchObject({ name: 'Sample library', kind: 'sqlite' })
    expect(first.connection.url).toContain(store.dir)
    expect(first.query).toMatch(/^select [\s\S]*\bfrom books\b/)

    // A second click returns the same connection instead of a duplicate.
    const second = (await (await add()).json()) as { connection: { id: string } }
    expect(second.connection.id).toBe(first.connection.id)
    expect(store.conns()).toHaveLength(1)

    const tree = await call(`/api/connections/${first.connection.id}/tree`)
    expect(tree.status).toBe(200)
    expect(JSON.stringify(await tree.json())).toContain('books')
    // The token check covers the new route like every other.
    expect((await call('/api/connections/sample', { method: 'POST', token: null })).status).toBe(401)
  })

  it('refuses a dump of a kind that cannot be dumped', async () => {
    const { call, store } = setup()
    const c = store.save({ name: 'r', url: 'redis://localhost:1' })
    const res = await call(`/files/dump/${c.id}`)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/Postgres and MongoDB/)
  })
})

describe('mcp', () => {
  it('gives large numbers in documents as they are stored', () => {
    const docs = ['{"_id":1541815603606036481,"price":10.0,"n":3,"in":{"x":[9007199254740993]}}']
    const res = { columns: [], rows: [], affected: 0, truncated: false, ms: 1, docs }
    expect(JSON.stringify(compact([res])[0]?.docs)).toBe(`[${docs[0]}]`)
  })

  it('shares optional MCP titles and generated SQL titles with the UI through history', async () => {
    const { call, store, dbs } = setup()
    const sample = await call('/api/connections/sample', { method: 'POST' })
    const {
      connection: { id },
    } = (await sample.json()) as { connection: { id: string } }
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await createMcpServer(store, dbs, 'test').connect(a)
    await client.connect(b)
    try {
      const query = 'select * from books limit 1'
      for (const title of ['Library overview', undefined]) {
        const res = await client.callTool({ name: 'query', arguments: { connection: id, query, title } })
        expect(res.isError).not.toBe(true)
      }
      const result = await call(`/api/connections/${id}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, title: 'My favorites' }),
      })
      expect(await result.json()).toMatchObject({ title: 'Browse books' })
      store.addHistory({ connId: id, source: 'ui', at: new Date().toISOString(), ms: 12, query: 'legacy SQL' })
      const activity = await call('/api/activity')
      expect(activity.status).toBe(200)
      const entries = (await activity.json()) as unknown[]
      expect(entries).toMatchObject([
        { connId: id, source: 'ui', failed: false },
        { connId: id, source: 'ui', failed: false, rows: 1, truncated: false },
        { connId: id, source: 'mcp', failed: false, rows: 1, truncated: false },
        { connId: id, source: 'mcp', failed: false, rows: 1, truncated: false },
      ])
      expect(entries[0]).not.toHaveProperty('rows')
      expect(entries[0]).not.toHaveProperty('query')
      const history = await call(`/api/history?conn=${id}`)
      expect(((await history.json()) as unknown[]).slice(1)).toMatchObject([
        { title: 'My favorites', source: 'ui', query },
        { title: 'Browse books', source: 'mcp', query },
        { title: 'Library overview', source: 'mcp', query },
      ])
    } finally {
      await client.close()
    }
  })

  it('adds connections read-only and never makes a read-only database writable', async () => {
    const { store, dbs } = setup()
    const file = join(store.dir, 'app.db')
    const db = new DatabaseSync(file)
    db.exec("create table people (id integer primary key, name text); insert into people values (1, 'ann')")
    db.close()
    linkSync(file, join(store.dir, 'other-name.db'))
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await createMcpServer(store, dbs, 'test').connect(a)
    await client.connect(b)
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args })
      return `${res.isError ? 'error: ' : ''}${(res.content as { text: string }[])[0]?.text}`
    }
    try {
      expect(await call('add_connection', { name: 'one', url: `sqlite:${file}` })).toMatch(/^saved read-only sqlite/)
      expect(await call('query', { connection: 'one', query: "update people set name = 'x'" })).toContain('read-only')
      for (const path of [
        file,
        join(store.dir, 'other-name.db'),
        join(store.dir, '..', basename(store.dir), 'app.db'),
      ]) {
        expect(await call('add_connection', { name: 'two', url: `sqlite:${path}`, readOnly: false })).toMatch(
          /^error: not saved: "one" is a read-only connection/,
        )
      }
      expect(store.conns()).toHaveLength(1)

      // A database of its own may be writable when the agent asks for it.
      const own = join(store.dir, 'own.db')
      new DatabaseSync(own).exec('create table t (a int)')
      expect(await call('add_connection', { name: 'own', url: `sqlite:${own}`, readOnly: false })).toMatch(
        /^saved sqlite/,
      )
      expect(await call('query', { connection: 'own', query: 'insert into t values (1)' })).not.toContain('error')
    } finally {
      await client.close()
      await dbs.closeAll()
    }
  })

  it('cancels a query when the client does, or when the process ends', async () => {
    const { store } = setup()
    store.save({ name: 'slow', url: 'redis://localhost:1' })
    // Answers only when it is cancelled, like BLPOP q 0.
    let started = () => {}
    const run = (signal?: AbortSignal) =>
      new Promise<Result[]>((resolve) => {
        const end = () => resolve([{ columns: [], rows: [], affected: 0, truncated: false, ms: 1, error: 'canceled' }])
        signal?.addEventListener('abort', end)
        started()
      })
    const driver = {
      query: (_d: string, q: string, _l: number, signal?: AbortSignal) =>
        q === 'quick' ? new Promise<Result[]>((r) => setTimeout(() => r([]), 200)) : run(signal),
      explain: (_d: string, _q: string, _a: boolean, signal?: AbortSignal) => run(signal),
    }
    const server = createMcpServer(store, { get: async () => driver } as unknown as Manager, 'test')
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    await client.connect(b)
    const begin = (name: string, query: string, signal?: AbortSignal) => {
      const running = new Promise<void>((resolve) => {
        started = resolve
      })
      const call = client.callTool({ name, arguments: { connection: 'slow', query } }, undefined, { signal })
      return { running, call }
    }
    try {
      for (const name of ['query', 'explain']) {
        const ctrl = new AbortController()
        const { running, call } = begin(name, 'BLPOP q 0', ctrl.signal)
        await running
        ctrl.abort()
        await expect(call).rejects.toThrow()
      }
      await expect.poll(() => store.history('', 10)[0]?.error).toBe('canceled')

      // A quick query gets the time to answer, one that hangs does not hold up the end.
      const quick = begin('query', 'quick').call
      await new Promise((r) => setTimeout(r, 50))
      await server.finish(5_000)
      expect((await quick).content).toEqual([{ type: 'text', text: 'nothing ran' }])
    } finally {
      await client.close()
    }
  })

  it('ends a query that hangs when the process ends', async () => {
    // A Redis that takes every command and never answers BLPOP.
    const redis = createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (d) => {
        for (const [, name] of String(d).matchAll(/\*\d+\r\n\$\d+\r\n(\w+)/g)) {
          if (name?.toUpperCase() !== 'BLPOP') socket.write('+OK\r\n')
        }
      })
    }).listen(0, '127.0.0.1')
    await once(redis, 'listening')
    const { store, dbs } = setup()
    store.save({ name: 'r', url: `redis://127.0.0.1:${(redis.address() as { port: number }).port}` })
    const server = createMcpServer(store, dbs, 'test')
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    await client.connect(b)
    try {
      const call = client.callTool({ name: 'query', arguments: { connection: 'r', query: 'BLPOP q 0' } })
      await new Promise((r) => setTimeout(r, 300))
      const start = Date.now()
      await server.finish(200)
      expect(Date.now() - start).toBeLessThan(1_500)
      const res = await call
      expect(res.isError).toBe(true)
      expect(JSON.stringify(res.content)).toContain('canceled')
    } finally {
      await client.close()
      redis.close()
    }
  })

  it('lists connections without their URLs', async () => {
    const { store, dbs } = setup()
    store.save({ name: 'a', url: 'postgres://u:secret@localhost/app', readOnly: true })
    const server = createMcpServer(store, dbs, 'test')
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tools = (await client.listTools()).tools.map((t) => t.name).sort()
    expect(tools).toEqual(['add_connection', 'describe', 'explain', 'list_connections', 'list_objects', 'query'])
    const res = await client.callTool({ name: 'list_connections', arguments: {} })
    const text = (res.content as { text: string }[])[0]?.text ?? ''
    expect(JSON.parse(text)).toEqual([{ name: 'a', id: expect.any(String), kind: 'postgres', readOnly: true }])
    expect(text).not.toContain('secret')
    const missing = await client.callTool({ name: 'query', arguments: { connection: 'nope', query: 'select 1' } })
    expect(missing.isError).toBe(true)
    await client.close()
  })
})
