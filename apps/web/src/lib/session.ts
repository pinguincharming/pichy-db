/** The one-time code in an address such as http://127.0.0.1:7789/#code=abc. */
export function codeFromHash(hash: string): string {
  return new URLSearchParams(hash.replace(/^#/, '')).get('code') ?? ''
}
