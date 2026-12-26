import { spawnSync } from 'node:child_process'

/**
 * The process groups a command's processes made for themselves, as `timeout`
 * and `setsid` do. A signal to the command's own group does not reach them.
 * Read this before the first signal: once a parent has ended, its children
 * can no longer be traced to the command.
 *
 * `group` must lead a session of its own (spawned with `detached`), so that
 * every group found belongs to the command.
 */
export function otherGroupsStartedBy(group: number): number[] {
  if (process.platform === 'win32') return []
  const listing =
    spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], {
      encoding: 'utf-8',
      timeout: 2_000,
    }).stdout ?? ''
  const processes = listing
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .map(([pid, parent, pgid]) => ({ pid, parent, pgid }))
  // The shell may have ended already; what it left behind is in its group.
  const tree = new Set(
    processes.filter(({ pgid }) => pgid === group).map(({ pid }) => pid),
  )
  const groups = new Set<number>()
  // A set also visits what is added to it on the way.
  for (const parent of tree) {
    for (const child of processes) {
      if (child.parent !== parent) continue
      tree.add(child.pid)
      if (child.pgid > 1 && child.pgid !== group) groups.add(child.pgid)
    }
  }
  return [...groups]
}

export function signalGroups(groups: number[], signal: NodeJS.Signals): void {
  for (const group of groups) {
    try {
      process.kill(-group, signal)
    } catch {
      // Already gone.
    }
  }
}
