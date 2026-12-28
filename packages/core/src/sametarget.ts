import { statSync } from 'node:fs'
import { d1Target } from './drivers/d1.ts'
import { sqlitePath } from './drivers/sqlite.ts'
import { sameServer } from './localtarget.ts'
import type { Conn } from './types.ts'

function sameFile(a: string, b: string): boolean {
  try {
    const x = statSync(sqlitePath(a).path, { bigint: true })
    const y = statSync(sqlitePath(b).path, { bigint: true })
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

/** Postgres connects to a database named like the user when the URL has none. */
function postgresDatabase(url: string): string {
  const m = /^[a-z]+:\/\/(?:([^:@/?#]*)[^@/?#]*@)?[^/?#]*(?:\/([^?#]*))?/i.exec(url)
  return decodeURIComponent(m?.[2] || m?.[1] || '')
}

/**
 * Whether data of one connection can be changed through the other. A Postgres session stays in one database, while
 * the other servers let a query name any database, so there the server counts.
 */
export function sameTarget(a: Pick<Conn, 'kind' | 'url'>, b: Pick<Conn, 'kind' | 'url'>): boolean {
  try {
    return compare(a, b)
  } catch {
    return false // a saved URL that cannot be read reaches nothing
  }
}

function compare(a: Pick<Conn, 'kind' | 'url'>, b: Pick<Conn, 'kind' | 'url'>): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'sqlite':
      return sameFile(a.url, b.url)
    case 'd1': {
      const [x, y] = [d1Target(a.url), d1Target(b.url)]
      return x.account === y.account && x.database === y.database
    }
    case 'postgres':
      return sameServer(a, b) && postgresDatabase(a.url) === postgresDatabase(b.url)
    case 's3':
      return false
    default:
      return sameServer(a, b)
  }
}
