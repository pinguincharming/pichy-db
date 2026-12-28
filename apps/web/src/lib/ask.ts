// Yes or no questions, shown by AskDialog. The browser's own confirm() must not
// be used: in the desktop app it returns a promise and shows nothing, so
// `if (!confirm(...)) return` always goes on.

import { create } from 'zustand'

export type Question = {
  text: string
  /** The button that goes ahead, e.g. Delete. */
  action: string
  answer: (yes: boolean) => void
}

export const useQuestion = create<{ question: Question | null }>(() => ({ question: null }))

/** Asks the user and waits. A question that is still open counts as answered with no. */
export function ask(text: string, action: string): Promise<boolean> {
  useQuestion.getState().question?.answer(false)
  return new Promise((resolve) => {
    const question: Question = {
      text,
      action,
      answer: (yes) => {
        if (useQuestion.getState().question === question) useQuestion.setState({ question: null })
        resolve(yes)
      },
    }
    useQuestion.setState({ question })
  })
}
