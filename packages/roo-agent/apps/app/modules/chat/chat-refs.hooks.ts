import { useEffect, useRef } from 'react'
import useDeepCompareEffect from 'use-deep-compare-effect'
import { type McpServer, useMcpServers } from '@/lib/mcp/mcpServerStorage'
import {
  filterSignedInManagedServers,
  type UserMCPIntegrationsList,
} from '@/lib/mcp/user-integrations'
import { usePersonalization } from '@/lib/personalization/personalizationStorage'
import { useGetUserMCPIntegrations } from '@/modules/mcp/user-integrations.hooks'
import { useChatTargetSelection } from './use-chat-target-selection'

const constructMcpServers = (
  servers: McpServer[],
  integrations?: UserMCPIntegrationsList,
) => {
  const names = servers
    .filter((eachServer) => eachServer.type === 'managed')
    .map((each) => each.managedServerName)
    .filter((name): name is string => !!name)
  return filterSignedInManagedServers(names, integrations)
}

const constructCustomServers = (servers: McpServer[]) => {
  return servers
    .filter((eachServer) => eachServer.type === 'custom')
    .map((each) => ({
      name: each.displayName,
      url: each.config?.url,
    }))
}

export const useChatRefs = () => {
  const selection = useChatTargetSelection()
  const { servers: mcpServers } = useMcpServers()
  const { data: integrations } = useGetUserMCPIntegrations()
  const { personalization } = usePersonalization()

  const enabledMcpServersRef = useRef(
    constructMcpServers(mcpServers, integrations),
  )
  const enabledCustomServersRef = useRef(constructCustomServers(mcpServers))
  const personalizationRef = useRef(personalization)

  useDeepCompareEffect(() => {
    enabledMcpServersRef.current = constructMcpServers(mcpServers, integrations)
    enabledCustomServersRef.current = constructCustomServers(mcpServers)
  }, [mcpServers, integrations])

  useEffect(() => {
    personalizationRef.current = personalization
  }, [personalization])

  return {
    ...selection,
    enabledMcpServersRef,
    enabledCustomServersRef,
    personalizationRef,
  }
}
