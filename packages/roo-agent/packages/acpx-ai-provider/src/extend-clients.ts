import type { AcpRuntime } from 'acpx/runtime'

/** The parts of acpx's runtime this needs; acpx does not export them. */
interface RuntimeInternals {
  getManager?: () => Promise<{
    createClient?: (options: unknown) => object
  }>
}

/**
 * Calls `extend` for each client acpx creates from now on. There is one per
 * agent it connects to, also when it starts an agent again by itself.
 *
 * Throws `unsupported` when an acpx release changed those parts. `extend`
 * does the same for the parts of the client it needs.
 */
export async function extendClients(
  runtime: AcpRuntime,
  extend: (client: object) => void,
  unsupported: () => Error,
): Promise<void> {
  const manager = await (runtime as RuntimeInternals).getManager?.()
  const create = manager?.createClient?.bind(manager)
  if (!manager || !create) throw unsupported()
  manager.createClient = (options) => {
    const client = create(options)
    extend(client)
    return client
  }
}
