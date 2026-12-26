import { useState } from 'react'
import { toast } from 'sonner'
import { logError } from '@/lib/log-error'
import { failureReason } from '@/lib/server-error'
import type { AcpAgent } from '@/modules/agents/acp-agent-types'
import { useAcpAgents, useDeleteAcpAgent } from '@/modules/agents/agents.hooks'

export interface CodingAgentsController {
  agents: AcpAgent[]
  loading: boolean
  deletingAgentId: string | null
  handleDelete: (agent: AcpAgent) => Promise<void>
}

export function useCodingAgents(): CodingAgentsController {
  const { agents, loading } = useAcpAgents()
  const deleteAgent = useDeleteAcpAgent()
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null)

  const handleDelete = async (agent: AcpAgent) => {
    setDeletingAgentId(agent.id)
    try {
      await deleteAgent.mutateAsync(agent.id)
      // Nothing to unselect by hand: an agent is a row in the same table the
      // default points into, so deleting it takes the default with it.
    } catch (error) {
      // Not at the top of the list: that can be far above the window.
      toast.error('Couldn’t delete the agent', {
        description: failureReason(error),
      })
      logError(error, { message: 'Failed to delete agent' })
    } finally {
      setDeletingAgentId(null)
    }
  }

  return {
    agents,
    loading,
    deletingAgentId,
    handleDelete,
  }
}
