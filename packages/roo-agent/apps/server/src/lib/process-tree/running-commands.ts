/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawnSync } from 'node:child_process'
import { otherGroupsStartedBy, signalGroups } from './other-groups'
import type { ProcessTree } from './process-tree'

/** How long quitting waits for commands to end before killing them. */
const QUIT_GRACE_MS = 1_000

const running = new Map<ProcessTree, number>()

/**
 * Marks a command that a tool call is waiting for, so that it ends when Roo
 * quits: it leads a process group of its own and would outlive the server,
 * with nobody left to apply its time limit or Stop. Call the returned function
 * once the call no longer waits for the command.
 */
export function endWhenRooQuits(
  tree: ProcessTree,
  pid: number | undefined,
): () => void {
  if (pid === undefined) return () => {}
  running.set(tree, pid)
  return () => {
    running.delete(tree)
  }
}

/**
 * Ends every marked command and what it started. Synchronous, because the
 * server exits right after; the browser allows it five seconds.
 */
export function endAllRunningCommands(): void {
  if (running.size === 0) return
  const commands = [...running]
  running.clear()
  if (process.platform === 'win32') {
    for (const [tree] of commands) tree.kill()
    return
  }
  const groups = commands.flatMap(([, pid]) => [
    pid,
    ...otherGroupsStartedBy(pid),
  ])
  signalGroups(groups, 'SIGTERM')
  const deadline = Date.now() + QUIT_GRACE_MS
  while (anyLeft(groups) && Date.now() < deadline) Bun.sleepSync(50)
  signalGroups(groups, 'SIGKILL')
}

/** Ended children stay listed as zombies here: nobody collects them now. */
function anyLeft(groups: number[]): boolean {
  const listing =
    spawnSync('/bin/ps', ['-axo', 'pgid=,stat='], {
      encoding: 'utf-8',
      timeout: 2_000,
    }).stdout ?? ''
  return listing.split('\n').some((line) => {
    const [group, stat] = line.trim().split(/\s+/)
    return groups.includes(Number(group)) && !stat?.startsWith('Z')
  })
}
