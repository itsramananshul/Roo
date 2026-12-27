import { access, constants, stat } from 'node:fs/promises'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { requestedUploadFiles } from './upload-files'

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
    const misplaced = await misplacedFolder(files, () =>
      ctx.session.observe(args.page).resolveRef(args.ref),
    )
    if (misplaced) return errorResult(`upload: ${misplaced}`)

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
 * The complaint for paths that do not exist or cannot be read, or undefined.
 * The browser takes missing paths without an error and hands the page an
 * empty, unreadable file; an unreadable one fails only when the page reads it.
 */
export async function missingUploadFiles(
  files: string[],
): Promise<string | undefined> {
  const missing: string[] = []
  const unreadable: string[] = []
  for (const file of files) {
    const info = await stat(file).catch(() => undefined)
    if (!info) {
      missing.push(file)
      continue
    }
    const readable = await access(file, constants.R_OK).then(
      () => true,
      () => false,
    )
    if (!readable) unreadable.push(file)
  }
  if (missing.length > 0) {
    return `file(s) not found on this computer: ${missing.join(', ')}`
  }
  return unreadable.length > 0
    ? `file(s) not readable on this computer: ${unreadable.join(', ')}`
    : undefined
}

/**
 * The complaint for a folder given to a file input or a file or several
 * folders given to a folder input, or undefined. Chromium silently drops
 * what does not match, so the upload would look complete with nothing sent.
 */
export async function misplacedFolder(
  files: string[],
  resolveInput: () => Promise<{ session: ProtocolApi; backendNodeId: number }>,
): Promise<string | undefined> {
  const isFolder = await Promise.all(
    files.map(async (file) => (await stat(file)).isDirectory()),
  )
  const folder = files.find((_file, index) => isFolder[index])
  const file = files.find((_file, index) => !isFolder[index])
  const { session, backendNodeId } = await resolveInput()
  const { node } = await session.DOM.describeNode({ backendNodeId })
  // Attributes come as a flat list: name, value, name, value.
  const takesFolders = node.attributes?.some(
    (name, index) => index % 2 === 0 && name === 'webkitdirectory',
  )
  if (takesFolders) {
    if (files.length > 1) {
      return `this folder input takes one folder at a time, but ${files.length} were given, so none was sent. Upload one folder.`
    }
    if (file !== undefined) {
      return `${file} is a file, and this file input takes a folder. Give it a folder, or use a file input for files.`
    }
    return undefined
  }
  return folder === undefined
    ? undefined
    : `${folder} is a folder, and this file input takes only files. Name the files in it instead.`
}
