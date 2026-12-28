import { useRef } from 'react'
import { useQuestion } from '@/lib/ask'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'

/** Shows the question from ask(). Escape, a click outside and Cancel all mean no, and Cancel has the focus. */
export function AskDialog() {
  const question = useQuestion((s) => s.question)
  const cancel = useRef<HTMLButtonElement>(null)
  const before = useRef<Element | null>(null)
  if (!question) return null
  return (
    <Dialog open onOpenChange={(open) => !open && question.answer(false)}>
      <DialogContent
        role="alertdialog"
        showCloseButton={false}
        className="sm:max-w-md"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          before.current = document.activeElement
          cancel.current?.focus()
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (before.current instanceof HTMLElement) before.current.focus()
        }}
      >
        <DialogTitle>{question.action}?</DialogTitle>
        <DialogDescription className="break-words whitespace-pre-wrap">{question.text}</DialogDescription>
        <DialogFooter>
          <Button ref={cancel} variant="outline" onClick={() => question.answer(false)}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => question.answer(true)}>
            {question.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
