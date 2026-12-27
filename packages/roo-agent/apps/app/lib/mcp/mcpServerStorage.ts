import { storage } from '@wxt-dev/storage'
import { useEffect, useState } from 'react'
import { forgetDeclinedApps } from '@/lib/declined-apps/storage'

/**
 * @public
 */
export interface McpServer {
  id: string
  displayName: string
  type: 'managed' | 'custom'
  managedServerName?: string
  managedServerDescription?: string
  config?: {
    url?: string
    description?: string
  }
}

export const mcpServerStorage = storage.defineItem<McpServer[]>(
  'local:mcpServers',
  {
    fallback: [],
  },
)

/** One row per managed app; two copies of the same app are the same row. */
export function dedupeMcpServers(servers: readonly McpServer[]): McpServer[] {
  const seen = new Set<string>()
  const unique: McpServer[] = []
  for (const server of servers) {
    if (server.type === 'managed' && server.managedServerName) {
      if (seen.has(server.managedServerName)) continue
      seen.add(server.managedServerName)
    }
    unique.push(server)
  }
  return unique
}

/**
 * @public
 */
export function useMcpServers() {
  const [servers, setServers] = useState<McpServer[]>([])

  useEffect(() => {
    const load = async () => {
      const value = (await mcpServerStorage.getValue()) ?? []
      const unique = dedupeMcpServers(value)
      if (unique.length !== value.length) {
        await mcpServerStorage.setValue(unique)
      }
      setServers(unique)
    }
    void load()
    const unwatch = mcpServerStorage.watch((newValue) => {
      setServers(dedupeMcpServers(newValue ?? []))
    })
    return unwatch
  }, [])

  const addServer = async (server: McpServer) => {
    const current = dedupeMcpServers((await mcpServerStorage.getValue()) ?? [])
    const next =
      server.type === 'managed' && server.managedServerName
        ? [
            ...current.filter(
              (each) =>
                each.type !== 'managed' ||
                each.managedServerName !== server.managedServerName,
            ),
            server,
          ]
        : [...current, server]
    await mcpServerStorage.setValue(next)
    if (server.managedServerName) {
      await forgetDeclinedApps([server.managedServerName])
    }
  }

  const removeServer = async (id: string) => {
    const current = (await mcpServerStorage.getValue()) ?? []
    const target = current.find((server) => server.id === id)
    const next =
      target?.type === 'managed' && target.managedServerName
        ? current.filter(
            (server) =>
              server.type !== 'managed' ||
              server.managedServerName !== target.managedServerName,
          )
        : current.filter((server) => server.id !== id)
    await mcpServerStorage.setValue(dedupeMcpServers(next))
  }

  return { servers, addServer, removeServer }
}
