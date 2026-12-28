import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { signInWith } from '@/lib/api'

/** Shown when the page was opened without a link from the server, so it may not use the API. */
export function SignedOut() {
  const [code, setCode] = useState('')
  const [failed, setFailed] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    // A whole link may be pasted too.
    const ok = await signInWith(code.replace(/^.*#code=/, '')).catch(() => false)
    if (ok) window.location.reload()
    else setFailed(true)
  }

  return (
    <div className="grid h-screen place-items-center p-6">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl border bg-card p-8 text-center shadow-xs">
        <img src="/pichy.webp" alt="" aria-hidden width="200" height="324" className="mx-auto h-24 w-auto" />
        <h1 className="mt-5 text-xl font-semibold">This page is not signed in</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Pichy DB only opens through the app or through a link from the terminal that runs it. Press Enter there for a
          new link. Each link works once.
        </p>
        <div className="mt-6 flex gap-2">
          <Input
            type="password"
            aria-label="Link or token"
            placeholder="Paste a link or your PICHY_DB_TOKEN"
            autoComplete="off"
            value={code}
            onChange={(e) => {
              setCode(e.target.value)
              setFailed(false)
            }}
          />
          <Button type="submit" disabled={!code.trim()}>
            Open
          </Button>
        </div>
        {failed && <p className="mt-3 text-sm text-destructive">That link was used already or is not right.</p>}
      </form>
    </div>
  )
}
