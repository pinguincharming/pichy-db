import { randomBytes } from 'node:crypto'

/** Random codes for things that have to travel in a URL, where the token itself must never go. */
export class Codes {
  private open = new Map<string, { subject: string; until: number }>()

  /** A new code for subject, valid for ttl milliseconds. */
  issue(subject = '', ttl = Number.POSITIVE_INFINITY): string {
    for (const [code, c] of this.open) if (c.until < Date.now()) this.open.delete(code)
    const code = randomBytes(24).toString('base64url')
    this.open.set(code, { subject, until: Date.now() + ttl })
    return code
  }

  valid(code: string | undefined, subject = ''): boolean {
    const c = this.open.get(code ?? '')
    return !!c && c.subject === subject && c.until >= Date.now()
  }

  /** Like valid, but the code works only this once. */
  use(code: string | undefined, subject = ''): boolean {
    return this.valid(code, subject) && this.open.delete(code ?? '')
  }
}
