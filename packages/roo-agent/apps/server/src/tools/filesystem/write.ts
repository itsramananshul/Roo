import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import { encodeForFile } from './file-encoding'
import {
  resolveWorkspaceWritePath,
  runFilesystemWrite,
  toModelOutput,
} from './utils'

const TOOL_NAME = 'filesystem_write'

export interface WriteToolOptions {
  /** Told about a file that was not there before, not about a changed one. */
  onFileCreated?: (path: string) => void
}

export function createWriteTool(
  cwd: string,
  options: WriteToolOptions = {},
): Tool {
  return tool({
    description:
      "Create or overwrite a file. Automatically creates parent directories if they don't exist. Use this to create new files or completely replace file contents.",
    inputSchema: z.object({
      path: z.string().describe('File path relative to the selected workspace'),
      content: z.string().describe('Complete file content to write'),
    }),
    execute: (params, options) =>
      runFilesystemWrite(TOOL_NAME, cwd, options?.abortSignal, async () => {
        const resolved = await resolveWorkspaceWritePath(cwd, params.path)
        await mkdir(dirname(resolved), { recursive: true })
        const { bytes, note } = await encodeForFile(resolved, params.content, {
          shownPath: params.path,
        })
        const isNew = await stat(resolved).then(
          () => false,
          (error) => error?.code === 'ENOENT',
        )
        await writeFile(resolved, bytes)
        if (isNew) options.onFileCreated?.(resolved)
        return {
          text: `Wrote ${bytes.byteLength} bytes to ${params.path}${note}`,
        }
      }),
    toModelOutput,
  })
}
