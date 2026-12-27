import { join } from 'node:path'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import {
  DEFAULT_FIND_LIMIT,
  resolveWorkspacePath,
  runFilesystemTool,
  toModelOutput,
  walkFiles,
  workspacePrefix,
} from './utils'

const TOOL_NAME = 'filesystem_find'

export function createFindTool(cwd: string): Tool {
  return tool({
    description:
      'Find files matching a glob pattern. Searches recursively, skipping common build directories (node_modules, .git, dist, etc.). Returns file paths relative to the selected workspace.',
    inputSchema: z.object({
      pattern: z
        .string()
        .describe(
          'Glob pattern (e.g., "*.ts", "**/*.json", "src/**/*.test.ts")',
        ),
      path: z
        .string()
        .optional()
        .describe('Directory to search relative to the selected workspace'),
      limit: z
        .number()
        .optional()
        .describe(`Maximum results (default: ${DEFAULT_FIND_LIMIT})`),
    }),
    execute: (params) =>
      runFilesystemTool(TOOL_NAME, async () => {
        const searchPath = await resolveWorkspacePath(cwd, params.path || '.')
        const limit = params.limit || DEFAULT_FIND_LIMIT

        let effectivePattern = params.pattern.replace(/^(?:\.\/)+/, '')
        if (
          !effectivePattern.includes('/') &&
          !effectivePattern.includes('**')
        ) {
          effectivePattern = `**/${effectivePattern}`
        }

        const glob = new Bun.Glob(effectivePattern.normalize('NFC'))
        const prefix = await workspacePrefix(cwd, searchPath)
        const matches: string[] = []

        for await (const file of walkFiles(searchPath, searchPath)) {
          const path = join(prefix, file.path)
          if (
            glob.match(file.path.normalize('NFC')) ||
            glob.match(path.normalize('NFC'))
          ) {
            matches.push(path)
            if (matches.length >= limit) break
          }
        }

        if (matches.length === 0) {
          return { text: `No files matching "${params.pattern}" found.` }
        }

        matches.sort()
        let result = matches.join('\n')
        if (matches.length >= limit) {
          result += `\n\n(Showing first ${limit} results. Use limit=${limit * 2} to see more.)`
        }

        return { text: result }
      }),
    toModelOutput,
  })
}
