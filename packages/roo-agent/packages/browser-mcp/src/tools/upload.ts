import { stat } from 'node:fs/promises'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'

export const upload = defineTool({
  name: 'upload',
  description:
    'Set local file path(s) on a file input using a ref from the last snapshot. Use for <input type="file"> upload flows; files must exist on the server filesystem.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      ref: z
        .string()
        .describe('Ref of the <input type="file"> element, e.g. "e12".'),
      file: z.string().optional().describe('Single local file path to upload.'),
      files: z
        .array(z.string())
        .optional()
        .describe('Local file paths to upload.'),
    })
    .strict(),
  annotations: {
    title: 'Upload file to page',
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const files = requestedUploadFiles(args)
    if (files.length === 0) {
      return errorResult('upload: provide file or files[].')
    }
    const missing = await missingUploadFiles(files)
    if (missing) return errorResult(`upload: ${missing}`)

    await ctx.session.input(args.page).uploadFile(args.ref, files)
    return textResult(`Uploaded ${files.length} file(s) to ${args.ref}`, {
      page: args.page,
      ref: args.ref,
      files,
      uploaded: files.length,
    })
  },
})

/**
 * Which local files a page may receive: exactly the paths the agent named,
 * passed to DOM.setFileInputFiles as-is. `file_chooser` shares this so the two
 * upload paths never diverge in what they will send.
 */
export function requestedUploadFiles(args: {
  file?: string
  files?: string[]
}): string[] {
  return args.files ?? (args.file === undefined ? [] : [args.file])
}

/**
 * The complaint for paths that do not exist, or undefined. The browser takes
 * them without an error and hands the page an empty, unreadable file.
 */
export async function missingUploadFiles(
  files: string[],
): Promise<string | undefined> {
  const missing: string[] = []
  for (const file of files) {
    if (!(await stat(file).catch(() => undefined))) missing.push(file)
  }
  return missing.length > 0
    ? `file(s) not found on this computer: ${missing.join(', ')}`
    : undefined
}
