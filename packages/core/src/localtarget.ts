// Where a connection points. The web app uses this file too, so it must not import anything from Node.

import type { Conn } from './types.ts'

type Target = Pick<Conn, 'url' | 'kind'>
export type Address = { host: string; port: string }

/**
 * The hosts and ports a server URL names, in lower case and with '' for what is left out, or undefined when it is
 * not such a URL. For Postgres ?host=, ?hostaddr= and ?port= win over the host in the URL, as in the drivers.
 */
export function addresses(c: Target): Address[] | undefined {
  const m = /^[a-z0-9+]+:\/\/(?:[^@/?#]*@)?([^/?#]*)[^?#]*(?:\?([^#]*))?/i.exec(c.url)
  if (!m) return undefined
  const params = new URLSearchParams(c.kind === 'postgres' ? m[2] : '')
  const hosts = ['host', 'hostaddr'].flatMap((k) => params.getAll(k).filter(Boolean))
  const port = params.get('port') ?? ''
  return (hosts.length ? hosts.join(',') : (m[1] ?? '')).split(',').map((h) => {
    let host = h
    let own = ''
    if (host.startsWith('[')) {
      own = host.slice(host.indexOf(']') + 1).replace(/^:/, '')
      host = host.slice(1, host.indexOf(']'))
    } else if (/^[^:]*:\d*$/.test(host)) {
      own = host.slice(host.indexOf(':') + 1)
      host = host.slice(0, host.indexOf(':'))
    }
    return { host: host.toLowerCase(), port: port || own }
  })
}

const isLocalHost = (h: string) =>
  h === '' || // a unix socket or the driver default
  h.startsWith('/') || // a unix socket folder
  h === 'localhost' ||
  h === 'host.docker.internal' ||
  h === '::1' ||
  /^127(\.\d{1,3}){3}$/.test(h)

/**
 * Whether the connection points at this machine, so the UI and CLI can ask
 * for confirmation before overwriting anything else.
 */
export function isLocalTarget(c: Target): boolean {
  if (c.kind === 'sqlite') return true
  return addresses(c)?.every((a) => isLocalHost(a.host)) ?? false
}

const defaultPorts: Partial<Record<Conn['kind'], string>> = {
  postgres: '5432',
  mongo: '27017',
  mysql: '3306',
  sqlserver: '1433',
  redis: '6379',
}

/** Whether both URLs name the same server: one host and port in common, with every name for this machine alike. */
export function sameServer(a: Target, b: Target): boolean {
  if (a.kind !== b.kind) return false
  const names = (c: Target) =>
    (addresses(c) ?? []).map((x) => `${isLocalHost(x.host) ? '' : x.host}:${x.port || defaultPorts[c.kind]}`)
  const other = names(b)
  return names(a).some((x) => other.includes(x))
}
