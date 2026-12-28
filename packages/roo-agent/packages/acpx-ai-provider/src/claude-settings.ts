import type { AcpRuntime } from 'acpx/runtime'
import { extendClients } from './extend-clients'

type Meta = Record<string, unknown>

/** The part of acpx's client this needs. */
interface Client {
  sessionMeta?: () => Meta | undefined
}

/** Options of the Claude Agent SDK that acpx does not know. */
export interface ClaudeOptions {
  /** Handed on like the `--settings` flag, above the user's and project's files. */
  settings?: Meta
  /** False: Claude Code writes no transcript, so it cannot resume the session. */
  persistSession?: false
}

/**
 * Makes `runtime` send `options` to Claude Code with every session it opens,
 * as `_meta.claudeCode.options`.
 *
 * acpx builds that `_meta` itself and only from the options it knows, so this
 * extends its client. It throws when an acpx release changed those parts:
 * settings that silently do not arrive could leave Claude Code unasked, or a
 * private chat on the disk.
 */
export async function sendClaudeOptions(
  runtime: AcpRuntime,
  options: ClaudeOptions,
): Promise<void> {
  const extend = (client: Client) => {
    const sessionMeta = client.sessionMeta?.bind(client)
    if (!sessionMeta) throw unsupported()
    client.sessionMeta = () => withOptions(sessionMeta(), options)
  }
  await extendClients(runtime, extend, unsupported)
}

function withOptions(meta: Meta = {}, added: ClaudeOptions): Meta {
  const claudeCode = (meta.claudeCode ?? {}) as Meta
  const options = (claudeCode.options ?? {}) as Meta
  return {
    ...meta,
    claudeCode: { ...claudeCode, options: { ...options, ...added } },
  }
}

function unsupported(): Error {
  return new Error(
    'This version of acpx cannot hand settings to Claude Code, so it was not started.',
  )
}
