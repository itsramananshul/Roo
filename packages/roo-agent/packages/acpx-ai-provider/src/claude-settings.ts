import type { AcpRuntime } from 'acpx/runtime'

type Meta = Record<string, unknown>

/** The parts of acpx's runtime this needs; acpx does not export them. */
interface RuntimeInternals {
  getManager?: () => Promise<{
    createClient?: (options: unknown) => {
      sessionMeta?: () => Meta | undefined
    }
  }>
}

/**
 * Makes `runtime` send `settings` to Claude Code with every session it opens,
 * as `_meta.claudeCode.options.settings`. The adapter hands them on like the
 * `--settings` flag, above the user's and the project's files.
 *
 * acpx builds that `_meta` itself and only from the options it knows, so this
 * extends its client. It throws when an acpx release changed those parts:
 * settings that silently do not arrive could leave Claude Code unasked.
 */
export async function sendClaudeSettings(
  runtime: AcpRuntime,
  settings: Meta,
): Promise<void> {
  const manager = await (runtime as RuntimeInternals).getManager?.()
  const create = manager?.createClient?.bind(manager)
  if (!manager || !create) throw unsupported()
  manager.createClient = (options) => {
    const client = create(options)
    const sessionMeta = client.sessionMeta?.bind(client)
    if (!sessionMeta) throw unsupported()
    client.sessionMeta = () => withSettings(sessionMeta(), settings)
    return client
  }
}

function withSettings(meta: Meta = {}, settings: Meta): Meta {
  const claudeCode = (meta.claudeCode ?? {}) as Meta
  const options = (claudeCode.options ?? {}) as Meta
  return {
    ...meta,
    claudeCode: { ...claudeCode, options: { ...options, settings } },
  }
}

function unsupported(): Error {
  return new Error(
    'This version of acpx cannot hand settings to Claude Code, so it was not started.',
  )
}
