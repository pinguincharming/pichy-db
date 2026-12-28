import { Worker } from 'node:worker_threads'

// Our stdin closes when whoever started us is gone, also after a crash or a force quit. A worker watches it: a long
// SQLite query blocks the main thread, and then only the worker can still end the process.
const watcher = `
  const { Socket } = require('node:net')
  const { parentPort } = require('node:worker_threads')
  let gone = false
  const onGone = () => {
    if (gone) return
    gone = true
    parentPort.postMessage('gone')
    setTimeout(() => process.kill(process.pid, 'SIGKILL'), 4000)
  }
  new Socket({ fd: 0, readable: true, writable: false }).on('end', onGone).on('error', onGone).resume()
`

/** Calls stop when the process that started this one is gone, and ends this one after a few seconds in any case. */
export function stopWithParent(stop: () => void) {
  new Worker(watcher, { eval: true }).on('message', stop).on('error', () => {})
}
