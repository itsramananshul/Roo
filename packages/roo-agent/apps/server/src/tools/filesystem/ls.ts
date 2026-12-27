import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import { inFolderWithoutLinks, statWithoutLinks } from './no-links'
import {
  DEFAULT_LS_LIMIT,
  resolveWorkspacePathFromRoot,
  resolveWorkspaceRoot,
  runFilesystemTool,
  toModelOutput,
} from './utils'

const TOOL_NAME = 'filesystem_ls'

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

async function collectVisibleEntries(
  root: string,
  inputPath: string,
  folder: string,
  entries: Dirent[],
): Promise<{ dirs: string[]; files: Array<{ name: string; size: number }> }> {
  const dirs: string[] = []
  const files: Array<{ name: string; size: number }> = []

  for (const entry of entries) {
    const childPath = join(inputPath, entry.name as string)
    let target: string
    try {
      target = await resolveWorkspacePathFromRoot(root, childPath)
    } catch {
      continue
    }

    if (entry.isDirectory()) {
      dirs.push(entry.name)
      continue
    }

    try {
      const info = entry.isSymbolicLink()
        ? await statWithoutLinks(target)
        : await lstat(join(folder, entry.name))
      if (info.isDirectory()) {
        dirs.push(entry.name)
      } else {
        files.push({ name: entry.name, size: info.size })
      }
    } catch {
      files.push({ name: entry.name, size: 0 })
    }
  }

  return { dirs, files }
}

function formatEntries(
  dirs: string[],
  files: Array<{ name: string; size: number }>,
  limit: number,
): string {
  dirs.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
  files.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  )

  const lines: string[] = []
  for (const dir of dirs) {
    if (lines.length >= limit) break
    lines.push(`${dir}/`)
  }
  for (const file of files) {
    if (lines.length >= limit) break
    lines.push(`${file.name} (${formatSize(file.size)})`)
  }

  if (lines.length === 0) return '(empty directory)'

  let result = lines.join('\n')
  const total = dirs.length + files.length
  if (total > limit) {
    result += `\n\n(Showing ${limit} of ${total} entries. Use limit=${limit * 2} to see more.)`
  }
  return result
}

export function createLsTool(cwd: string): Tool {
  return tool({
    description:
      'List directory contents. Shows directories (with trailing /) first, then files with sizes. Entries are sorted alphabetically.',
    inputSchema: z.object({
      path: z
        .string()
        .optional()
        .describe('Directory path relative to the selected workspace'),
      limit: z
        .number()
        .optional()
        .describe(`Maximum entries to return (default: ${DEFAULT_LS_LIMIT})`),
    }),
    execute: (params) =>
      runFilesystemTool(TOOL_NAME, async () => {
        const inputPath = params.path || '.'
        const root = await resolveWorkspaceRoot(cwd)
        const resolved = await resolveWorkspacePathFromRoot(root, inputPath)
        const limit = params.limit || DEFAULT_LS_LIMIT
        const { dirs, files } = await inFolderWithoutLinks(
          resolved,
          async (folder) =>
            await collectVisibleEntries(
              root,
              inputPath,
              folder,
              await readdir(folder, { withFileTypes: true }),
            ),
        )
        return { text: formatEntries(dirs, files, limit) }
      }),
    toModelOutput,
  })
}
