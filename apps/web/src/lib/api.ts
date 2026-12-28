import type { Router } from '@app/api'
import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import type { InferRouterOutputs, RouterClient } from '@orpc/server'
import { codeFromHash } from './session'
import { storage } from './storage'

/**
 * The server's token for this run, which every API call sends. Storage keeps it per address and port, so a reload and
 * a second window work, and no other local server sees it, as it would with a cookie. Only the dev page holds it.
 */
let token =
  document.querySelector<HTMLMetaElement>('meta[name="pichy-db-token"]')?.content || storage.get('session', '')
const headers = () => ({ 'X-Pichy-Db-Token': token })

/** Swaps the one-time code of a link for the token. */
export async function signInWith(code: string): Promise<boolean> {
  const res = await fetch('/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.trim() }),
  })
  if (!res.ok) return false
  token = (await res.json()).token
  storage.set('session', token)
  return true
}

/** Signs in with the code in the address, if there is one, and tells whether the server takes this page's token. */
export async function signIn(): Promise<boolean> {
  const code = codeFromHash(window.location.hash)
  if (code) {
    // Out of the address bar and the history right away.
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    await signInWith(code).catch(() => false)
  }
  const res = await fetch('/api/health', { headers: headers() }).catch(() => null)
  return res?.status !== 401
}

const link = new RPCLink({ url: `${window.location.origin}/rpc`, headers })

export const api: RouterClient<Router> = createORPCClient(link)

type Out = InferRouterOutputs<Router>
export type Conn = Out['connections']['list'][number]
export type Result = Out['connections']['query']['results'][number]
export type TreeNode = Out['connections']['tree'][number]
export type Job = Out['transfer']['job']
export type HistoryEntry = Out['history'][number]
export type Cell = Result['rows'][number][number]

/** A plain link, so the browser streams the dump to disk itself. It holds a code for this one download. */
export async function dumpURL(id: string, params: Record<string, string>): Promise<string> {
  const res = await fetch(`/files/dump/${encodeURIComponent(id)}?${new URLSearchParams(params)}`, {
    method: 'POST',
    headers: headers(),
  })
  const data = await res.json().catch(() => ({ error: res.statusText }))
  if (!res.ok) throw new Error(data.error || res.statusText)
  return data.url
}

export async function uploadImport(id: string, file: File, params: Record<string, string>): Promise<Job> {
  const res = await fetch(
    `/files/import/${encodeURIComponent(id)}?${new URLSearchParams({ ...params, file: file.name })}`,
    {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/octet-stream' },
      body: file,
    },
  )
  const data = await res.json().catch(() => ({ error: res.statusText }))
  if (!res.ok) throw new Error(data.error || res.statusText)
  return data
}

export function message(e: unknown): string {
  if (e instanceof Error) return e.name === 'AbortError' ? 'Cancelled' : e.message
  return String(e)
}
