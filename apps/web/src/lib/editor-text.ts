import type { EditorState } from '@codemirror/state'

/**
 * The block of lines around pos. Blocks are separated by blank lines. On a blank line it is the block above, or the
 * first one when there is none above: never two blocks at once, because one of them may delete rows.
 */
export function blockAt(doc: string, pos: number): string {
  let found = ''
  let start = -1
  let at = 0
  for (const line of [...doc.split('\n'), '']) {
    if (line.trim()) {
      if (start < 0) start = at
    } else if (start >= 0) {
      if (found && start > pos) return found
      found = doc.slice(start, at - 1)
      start = -1
    }
    at += line.length + 1
  }
  return found
}

/**
 * What the editor shows for each query. Every query keeps its own undo steps, so Undo after a switch never brings
 * back the text of another query, which may belong to another database.
 */
export class EditorStates {
  private states = new Map<string, EditorState>()

  keep(id: string, state: EditorState) {
    this.states.set(id, state)
  }

  /** The state to show for a query. A text that changed elsewhere starts again, without undo steps. */
  open(id: string | undefined, text: string, create: (text: string) => EditorState): EditorState {
    const kept = id ? this.states.get(id) : undefined
    return kept?.doc.toString() === text ? kept : create(text)
  }

  /** Forgets the queries that are gone. */
  prune(ids: string[]) {
    for (const id of this.states.keys()) if (!ids.includes(id)) this.states.delete(id)
  }
}
