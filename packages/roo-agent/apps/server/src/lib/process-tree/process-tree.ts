/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { logger } from '../logger'
import {
  type ProcessHandle,
  type ProcessImage,
  type WindowsProcesses,
  windowsProcesses,
} from './windows-processes'

/**
 * A program Roo started together with everything that program started, so
 * that a time limit or Stop can end it.
 *
 * macOS and Linux: the program leads a process group (spawned with
 * `detached: true`), and the group is signalled.
 *
 * Windows has no such group, and it reuses process numbers: `taskkill /pid N
 * /T` after N has ended can hit one of the user's own programs. So the
 * program is never addressed by number. Its handle is held from the start,
 * which keeps its number taken even after it ended, so a process that names
 * it as its parent and started later really is its child. Each child is
 * checked the same way and ended through its own handle.
 *
 * What the command opened for the user (`start "" report.docx`) is a child
 * too, and ending it loses unsaved text. So on Windows only the command
 * itself and console programs without a window of their own are ended.
 * Everything else is left open and reported, also a program with windows that
 * shows none: it may still be starting.
 *
 * Not a job object: Bun's own kill-on-close job would take the children in
 * as well, and a program the user asked the agent to open would close
 * whenever Roo's server restarts.
 *
 * Out of reach on Windows: what a child started if that child ended before
 * it was ever seen here.
 */
export interface ProcessTree {
  /**
   * Ends the program and its helpers, also after the program has ended.
   * Returns what it left open.
   */
  kill(signal?: NodeJS.Signals): OpenedProgram[]
  /** What the program started and is still running; undefined if unknown. */
  leftovers(): Leftovers | undefined
  /** Forgets the program without ending anything. Call it when done. */
  release(): void
}

export interface OpenedProgram {
  pid: number
  /** File name, such as `WINWORD.EXE`. */
  name: string
}

export interface Leftovers {
  /** Helpers: console programs without a window of their own. */
  pids: number[]
  /** They all started before this Windows time. */
  startedBefore: bigint
  /** Programs that are left open; see ProcessTree. */
  opened: OpenedProgram[]
}

/** `Word.exe (process 12), Paint.exe (process 14)` */
export function describeOpened(opened: OpenedProgram[]): string {
  return opened.map(({ name, pid }) => `${name} (process ${pid})`).join(', ')
}

/** What was just spawned: Bun's Subprocess or Node's ChildProcess. */
export interface SpawnedProgram {
  readonly pid?: number
  /** Acts on the program's handle, so it does nothing once it has ended. */
  kill(signal?: NodeJS.Signals): unknown
}

/** Passes over the process list, for children started while it is ended. */
const MAX_PASSES = 5
/** Windows runs one for a console program and ends it with that program. */
const CONSOLE_HOST = /^(conhost|openconsole)\.exe$/i

interface Member {
  pid: number
  handle: ProcessHandle
  startedAt: bigint
  /** Undefined for the command itself. */
  parent?: Member
  image?: ProcessImage
  /** Opened for the user, or started by such a program. Never undone. */
  opened?: boolean
}

/** Call it right after spawning, before the program can have ended. */
export function trackProcessTree(
  program: SpawnedProgram,
  options: {
    platform?: NodeJS.Platform
    windows?: () => WindowsProcesses
  } = {},
): ProcessTree {
  const { pid } = program
  if (pid === undefined) return onlyProgram(program)
  if ((options.platform ?? process.platform) !== 'win32') {
    return processGroup(pid, program)
  }
  try {
    return (
      windowsTree(pid, (options.windows ?? windowsProcesses)()) ??
      onlyProgram(program)
    )
  } catch (error) {
    logger.warn('Cannot follow what a program starts', {
      error: error instanceof Error ? error.message : String(error),
    })
    return onlyProgram(program)
  }
}

function onlyProgram(program: SpawnedProgram): ProcessTree {
  return {
    kill: (signal = 'SIGKILL') => {
      program.kill(signal)
      return []
    },
    leftovers: () => undefined,
    release: () => {},
  }
}

function processGroup(pid: number, program: SpawnedProgram): ProcessTree {
  return {
    ...onlyProgram(program),
    kill: (signal = 'SIGKILL') => {
      try {
        process.kill(-pid, signal)
      } catch {
        try {
          program.kill(signal)
        } catch {
          // Already gone.
        }
      }
      return []
    },
  }
}

function windowsTree(
  pid: number,
  windows: WindowsProcesses,
): ProcessTree | undefined {
  const handle = windows.open(pid)
  if (!handle) return undefined
  const startedAt = windows.startedAt(handle)
  if (startedAt === undefined) {
    windows.close(handle)
    return undefined
  }
  const root: Member = { pid, handle, startedAt }
  // The handles stay open until release, so that these numbers stay taken
  // and what a member started is found after that member has ended.
  const members = new Map([[pid, root]])
  let released = false

  /** Adds what the members started since; returns when that was checked. */
  const addChildren = (): bigint => {
    const seenAt = windows.now()
    const waiting = windows.list().filter((entry) => !members.has(entry.pid))
    for (const parent of members.values()) {
      // The map grows while it is walked, so grandchildren are found too.
      for (const entry of waiting) {
        if (entry.parentPid !== parent.pid || members.has(entry.pid)) continue
        const child = windows.open(entry.pid)
        if (!child) continue
        const started = windows.startedAt(child)
        // Older than the parent: its real parent had that number earlier.
        // Newer than the list: another process took the number meanwhile.
        if (
          started === undefined ||
          started < parent.startedAt ||
          started > seenAt
        ) {
          windows.close(child)
          continue
        }
        members.set(entry.pid, {
          pid: entry.pid,
          handle: child,
          startedAt: started,
          parent,
          image: windows.image(child),
        })
      }
    }
    return seenAt
  }

  /** Sorts what is still running into helpers and what must stay open. */
  const sort = (): { helpers: Member[]; opened: OpenedProgram[] } => {
    const withWindow = windows.withWindow()
    const running: Member[] = []
    for (const member of members.values()) {
      const { parent, image } = member
      if (!parent || CONSOLE_HOST.test(image?.name ?? '')) continue
      member.opened ||=
        parent.opened ||
        !image?.console ||
        !withWindow ||
        withWindow.has(member.pid)
      if (windows.running(member.handle)) running.push(member)
    }
    // Node and Bun take the programs they started with them when they end.
    const needed = new Set<Member>()
    for (const member of running) {
      if (!withWindow?.has(member.pid) || !windows.inJob(member.handle))
        continue
      for (let up = member.parent; up?.parent; up = up.parent) needed.add(up)
    }
    const stays = (member: Member) => member.opened || needed.has(member)
    const top = running.filter(
      (member) =>
        stays(member) &&
        !(member.parent?.opened && running.includes(member.parent)),
    )
    return {
      helpers: running.filter((member) => !stays(member)),
      opened: top.map((member) => ({
        pid: member.pid,
        name: member.image?.name ?? 'a program',
      })),
    }
  }

  return {
    kill: () => {
      if (released) return []
      const ended = new Set<Member>()
      let opened: OpenedProgram[] = []
      for (let pass = 0; pass < MAX_PASSES; pass++) {
        addChildren()
        const sorted = sort()
        opened = sorted.opened
        const left = [root, ...sorted.helpers].filter((m) => !ended.has(m))
        if (left.length === 0) break
        for (const member of left) {
          ended.add(member)
          if (windows.running(member.handle)) windows.terminate(member.handle)
        }
      }
      return opened
    },
    leftovers: () => {
      if (released) return undefined
      const startedBefore = addChildren()
      const { helpers, opened } = sort()
      return { pids: helpers.map((m) => m.pid), startedBefore, opened }
    },
    release: () => {
      if (released) return
      released = true
      for (const member of members.values()) windows.close(member.handle)
      members.clear()
    },
  }
}
