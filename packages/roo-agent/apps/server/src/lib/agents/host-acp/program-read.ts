/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawn } from 'node:child_process'

const OUTPUT_LIMIT_BYTES = 64 * 1024
/** How long output may trail the exit; something it started can hold on to it. */
const OUTPUT_GRACE_MS = 200
const FIRST_RETRY_MS = 60_000
const LONGEST_RETRY_MS = 60 * 60_000

export interface ProgramRunOptions {
  timeoutMs: number
  shell?: boolean
  /** PATH to run with instead of the server's own. */
  path?: string
}

export interface ProgramRun {
  /** Null when it could not start or ran out of time. */
  exitCode: number | null
  stdout: string
  stderr: string
}

/**
 * Runs a short command of the user's. It never blocks the server, and a
 * command that hangs is ended together with what it started.
 */
export function runProgram(
  file: string,
  args: string[],
  { timeoutMs, shell = false, path }: ProgramRunOptions,
): Promise<ProgramRun> {
  return new Promise((resolve) => {
    const windows = process.platform === 'win32'
    const output = { stdout: '', stderr: '' }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, {
        env: path ? { ...process.env, PATH: path } : { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell,
        // Its own process group, so all of it can be ended at once.
        detached: !windows,
      })
    } catch {
      resolve({ exitCode: null, ...output })
      return
    }
    for (const name of ['stdout', 'stderr'] as const) {
      child[name]?.on('data', (chunk: Buffer) => {
        if (output[name].length < OUTPUT_LIMIT_BYTES) {
          output[name] += chunk.toString()
        }
      })
    }
    const finish = (exitCode: number | null) => {
      clearTimeout(timer)
      resolve({ exitCode, ...output })
    }
    const timer = setTimeout(() => {
      finish(null)
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (child.pid === undefined) return
      try {
        if (windows) {
          spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
            stdio: 'ignore',
            windowsHide: true,
          }).on('error', () => {})
        } else {
          process.kill(-child.pid, 'SIGKILL')
        }
      } catch {
        // It ended by itself just now.
      }
    }, timeoutMs)
    child.once('error', () => finish(null))
    child.once('close', finish)
    child.once('exit', (code) => {
      clearTimeout(timer)
      setTimeout(() => finish(code), OUTPUT_GRACE_MS)
    })
  })
}

/**
 * Answers read from the user's programs. A good one is kept. A failed read is
 * tried again after a minute, then two, four and so on up to an hour: a
 * program that was only slow gets another chance, and one that always hangs
 * does not hold up every message.
 */
export class ProgramAnswers {
  private readonly answers = new Map<string, string>()
  private readonly failures = new Map<string, { count: number; at: number }>()
  private readonly running = new Map<string, Promise<void>>()

  get(key: string): string | undefined {
    return this.answers.get(key)
  }

  /** Reads the answer unless it is known or its retry is not due yet. */
  load(key: string, read: () => Promise<string | null>): Promise<void> {
    if (this.answers.has(key)) return Promise.resolve()
    const failed = this.failures.get(key)
    if (failed) {
      const wait = Math.min(
        FIRST_RETRY_MS * 2 ** (failed.count - 1),
        LONGEST_RETRY_MS,
      )
      if (Date.now() - failed.at < wait) return Promise.resolve()
    }
    return this.reload(key, read)
  }

  /** Reads now; a failure keeps the answer already known. */
  reload(key: string, read: () => Promise<string | null>): Promise<void> {
    const running = this.running.get(key)
    if (running) return running
    const reading = read()
      .catch(() => null)
      .then((answer) => {
        this.running.delete(key)
        if (answer) {
          this.answers.set(key, answer)
          this.failures.delete(key)
          return
        }
        const count = (this.failures.get(key)?.count ?? 0) + 1
        this.failures.set(key, { count, at: Date.now() })
      })
    this.running.set(key, reading)
    return reading
  }

  clear(): void {
    this.answers.clear()
    this.failures.clear()
    this.running.clear()
  }
}
