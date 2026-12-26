/**
 * The result shape every compute tool returns before an adapter turns it
 * into an MCP ToolResult (mcp-tools.ts) or AI SDK model output
 * (ai-sdk-tools.ts): text, an error flag, and optional PNG images.
 */

import { open } from 'node:fs/promises'
import { relative } from 'node:path'
import { withoutLinks } from '../filesystem/no-links'
import { resolveWorkspacePathFromRoot } from '../filesystem/path-boundary'

export interface ComputeToolResult {
  text: string
  isError?: boolean
  images?: Array<{ data: string; mimeType: string }>
}

/** Who is calling: the conversation (workspace), access mode and limits. */
export interface ComputeContext {
  /** Undefined for unleased MCP clients, which have no workspace. */
  conversationId?: string
  /** Full access lifts the read limit (never the write or network limits). */
  fullAccess?: boolean
  /** Stop: kills whatever the call started. */
  signal?: AbortSignal
  /**
   * The MCP client abandons the call after about this long; long work hands
   * back before it (see browser-mcp call-budget.ts). Undefined: no limit.
   */
  callBudgetMs?: number
}

export function fail(text: string): ComputeToolResult {
  return { text, isError: true }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Unleased MCP clients have no conversation and so no workspace. */
export function requireConversation(ctx: ComputeContext): string {
  if (!ctx.conversationId) {
    throw new Error(
      'This tool needs a conversation workspace; it is unavailable to this client.',
    )
  }
  return ctx.conversationId
}

/** Images larger than this are saved but not attached. */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024

/**
 * Reads PNG files to attach to a result, skipping any that are too large. The
 * conversation's Python names these files and can make them links, so outside
 * full access only files in the workspace are attached.
 */
export async function attachPngs(
  workspace: string,
  paths: string[],
  fullAccess = false,
): Promise<Array<{ data: string; mimeType: string }>> {
  const images: Array<{ data: string; mimeType: string }> = []
  for (const path of paths) {
    if (!path.endsWith('.png')) continue
    const png = await readPng(workspace, path, fullAccess).catch(() => null)
    if (png) {
      images.push({ data: png.toString('base64'), mimeType: 'image/png' })
    }
  }
  return images
}

/** The file's bytes, or null when there are too many to attach. */
async function readPng(
  workspace: string,
  path: string,
  fullAccess: boolean,
): Promise<Buffer | null> {
  const file = fullAccess
    ? await open(path, 'r')
    : await open(
        await resolveWorkspacePathFromRoot(
          workspace,
          relative(workspace, path),
        ),
        withoutLinks('r'),
      )
  try {
    const { size } = await file.stat()
    return size > MAX_IMAGE_BYTES ? null : await file.readFile()
  } finally {
    await file.close()
  }
}

/** A workspace path as the agent should refer to it (relative when inside). */
export function shownPath(workspace: string, path: string): string {
  const rel = relative(workspace, path)
  return rel && !rel.startsWith('..') ? rel : path
}

/** Wraps an operation so thrown errors become readable error results. */
export async function guarded(
  run: () => Promise<ComputeToolResult>,
): Promise<ComputeToolResult> {
  try {
    return await run()
  } catch (error) {
    return fail(errorText(error))
  }
}
