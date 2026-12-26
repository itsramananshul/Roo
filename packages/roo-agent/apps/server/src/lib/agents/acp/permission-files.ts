/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which files a permission request is about, and what happens to each.
 */

import { agentRulesIn, realTarget } from './agent-rule-files'
import { isRecord, key, oneLine, text, texts } from './permission-values'

/** `unsure`: the agent names the file, but not whether it deletes it. */
export type FileAction = 'change' | 'delete' | 'move' | 'unsure'

export interface FileStep {
  action: FileAction
  path: string
  /** Where a moved file goes. */
  to?: string
}

export interface FileFacts {
  kind?: string
  input: Record<string, unknown>
  /** ACP locations and content of the request and of the earlier report. */
  locations: readonly unknown[]
  content: readonly unknown[]
}

const ACTION_WORDS: Readonly<Record<FileAction, string>> = {
  change: 'Change',
  delete: 'Delete',
  move: 'Move',
  unsure: 'Change or delete (the agent does not say which)',
}

export function fileSteps(facts: FileFacts): FileStep[] {
  const { kind, input } = facts
  const steps = new Map<string, FileStep>()
  const add = (step: FileStep) => steps.set(step.path, step)
  const nameOf = (path: string) =>
    [...steps.keys()].find((known) => isSame(known, path)) ?? path

  // OpenCode sends the folder of a file outside its own beside the file.
  const folders = new Set([text(input.parentDir), ...texts(input.directories)])
  const usual: FileAction =
    kind === 'delete' || kind === 'move' ? kind : 'change'
  const target = targetIn(input)
  for (const location of facts.locations) {
    const path = isRecord(location) ? text(location.path) : undefined
    if (!path || folders.has(path)) continue
    // Codex names every file here, and what happens to it only in the diffs.
    const known = usual !== 'change' || Object.keys(input).length > 0
    add({ action: known ? usual : 'unsure', path })
  }
  if (target) add({ action: usual, path: nameOf(target) })
  for (const item of facts.content) {
    const named =
      isRecord(item) && item.type === 'diff' ? text(item.path) : undefined
    if (!named) continue
    const path = nameOf(named)
    const action =
      usual === 'change' && isDeletion(item, target !== undefined)
        ? 'delete'
        : usual
    // One file can have several diffs.
    if (steps.get(path)?.action !== 'delete') add({ action, path })
  }
  for (const step of [...listed(input.files), ...patched(input.patchText)]) {
    const path = nameOf(step.path)
    const to = step.to && nameOf(step.to)
    if (to) steps.delete(to)
    add({ ...step, path, ...(to && { to }) })
  }
  return [...steps.values()]
}

/** Whether the request carries a change to a file, whatever it calls itself. */
export function hasDiff(content: readonly unknown[]): boolean {
  return content.some((item) => isRecord(item) && item.type === 'diff')
}

/** The lines that name the files, and what a yes to them holds for. */
export function describeFiles(steps: readonly FileStep[]): {
  lines: string[]
  covers: string[]
  /** The file that decides what agents may do, if one is among them. */
  rules?: string
} {
  const lines: string[] = []
  const covers: string[] = []
  const actions = new Set(steps.map(({ action }) => action))
  let rules: string | undefined
  for (const action of actions) {
    if (actions.size > 1 || action === 'unsure') {
      lines.push(`${ACTION_WORDS[action]}:`)
    }
    for (const { path, to, ...step } of steps) {
      if (step.action !== action) continue
      const names = [path, ...(to ? [to] : [])].map((name, index) => {
        // Deleting or moving a link does nothing to what it leads to.
        const real = realTarget(
          name,
          index === 0 && (action === 'delete' || action === 'move'),
        )
        if (agentRulesIn(name) ?? (real && agentRulesIn(real))) rules ??= name
        return { name, real }
      })
      lines.push(
        names
          .map(({ name, real }) =>
            real
              ? `${oneLine(name)} (this leads to ${oneLine(real)})`
              : oneLine(name),
          )
          .join(' to '),
      )
      covers.push(
        key(
          action,
          names.map(({ name, real }) => real ?? name),
        ),
      )
    }
  }
  return { lines, covers, ...(rules && { rules }) }
}

function targetIn(input: Record<string, unknown>): string | undefined {
  return (
    text(input.file_path) ??
    text(input.filePath) ??
    text(input.notebook_path) ??
    // OpenCode joins the names of several files here.
    (Array.isArray(input.files) || input.patchText !== undefined
      ? undefined
      : (text(input.filepath) ?? text(input.path)))
  )
}

/** The same file, where one name may be relative to the project. */
function isSame(path: string, other: string): boolean {
  if (path === other) return true
  const [long, short] =
    path.length > other.length ? [path, other] : [other, path]
  return long.replaceAll('\\', '/').endsWith(`/${short.replace(/^\.\//, '')}`)
}

function isDeletion(
  item: Record<string, unknown>,
  writesOneFile: boolean,
): boolean {
  const said = isRecord(item._meta) ? text(item._meta.kind) : undefined
  if (said) return said === 'delete'
  return !writesOneFile && item.newText === '' && Boolean(text(item.oldText))
}

/** OpenCode 1's list of what a patch does. */
function listed(files: unknown): FileStep[] {
  return (Array.isArray(files) ? files : []).flatMap((file): FileStep[] => {
    const path = isRecord(file) ? text(file.filePath) : undefined
    if (!path) return []
    const to = text(file.movePath)
    if (to) return [{ action: 'move', path, to }]
    return [{ action: file.type === 'delete' ? 'delete' : 'change', path }]
  })
}

/** The deletions and moves in a patch as OpenCode's models write it. */
function patched(patch: unknown): FileStep[] {
  const steps: FileStep[] = []
  let updated: string | undefined
  for (const line of (text(patch) ?? '').split('\n')) {
    const [, word, name] =
      /^\*\*\* (Delete File|Update File|Move to): (.+?)\s*$/.exec(line) ?? []
    if (!name) continue
    if (word === 'Delete File') steps.push({ action: 'delete', path: name })
    if (word === 'Move to' && updated) {
      steps.push({ action: 'move', path: updated, to: name })
    }
    updated = word === 'Update File' ? name : undefined
  }
  return steps
}
