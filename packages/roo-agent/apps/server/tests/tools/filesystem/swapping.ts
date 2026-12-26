/**
 * Swaps a name for a link while a tool is called again and again.
 *
 * The swapping runs in a process of its own, as the conversation's Python
 * does, so it can land between a tool's check and what the tool then opens.
 */

import { expect } from 'bun:test'
import { existsSync } from 'node:fs'

/** `name` is in turn a file reading "inside" and a link to `outside`. */
export const SWAP_FILE = `
  const spare = name + '.spare'
  for (;;) {
    fs.writeFileSync(spare, 'inside')
    fs.renameSync(spare, name)
    fs.symlinkSync(outside, spare)
    fs.renameSync(spare, name)
  }`

/** `name` is in turn an empty folder and a link to `outside`. */
export const SWAP_FOLDER = `
  const again = (step) => { try { step() } catch {} }
  for (;;) {
    again(() => fs.rmSync(name, { recursive: true, force: true }))
    again(() => fs.symlinkSync(outside, name))
    again(() => fs.unlinkSync(name))
    again(() => fs.mkdirSync(name))
  }`

/** `name` is in turn the folder it was, files and all, and a link to `outside`. */
export const SWAP_FULL_FOLDER = `
  const kept = name + '.kept'
  for (;;) {
    fs.renameSync(name, kept)
    fs.symlinkSync(outside, name)
    fs.unlinkSync(name)
    fs.renameSync(kept, name)
  }`

/** Repeats `call` while `swap` runs, for 700 ms or until `isDone`. */
export async function whileSwapping(
  options: { swap: string; name: string; outside: string; readyFile: string },
  call: () => Promise<unknown>,
  isDone: () => boolean | Promise<boolean>,
): Promise<void> {
  const swapper = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const fs = require('node:fs')
       const name = ${JSON.stringify(options.name)}
       const outside = ${JSON.stringify(options.outside)}
       fs.writeFileSync(${JSON.stringify(options.readyFile)}, '')
       ${options.swap}`,
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  )
  try {
    while (!existsSync(options.readyFile)) await Bun.sleep(5)
    const end = Date.now() + 700
    while (Date.now() < end && !(await isDone())) {
      // Refused calls are fine; only what happened outside counts.
      await call().catch(() => {})
    }
    expect(swapper.exitCode).toBeNull()
  } finally {
    swapper.kill('SIGKILL')
    await swapper.exited
  }
}
