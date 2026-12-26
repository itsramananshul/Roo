import { type FC, useState } from 'react'
import { AdapterIcon } from '@/components/agents/AdapterIcon'
import {
  agentBrandKey,
  BRAND_MARKS,
} from '@/components/agents/agent-brand-marks'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import type { AcpAgent } from '@/modules/agents/acp-agent-types'
import { ConfiguredTargetRow } from './ConfiguredTargetRow'
import type { CodingAgentsController } from './coding-agents.hooks'
import {
  agentDescription,
  buildAgentActions,
  buildProviderActions,
  defaultAfterDelete,
  providerDescription,
} from './configured-targets.helpers'
import { DeleteTargetDialog, type TargetToDelete } from './DeleteTargetDialog'
import { useFocusAfterDelete } from './focus-after-delete.hooks'

export interface ConfiguredTargetsListProps {
  providers: LlmProviderConfig[]
  coding: CodingAgentsController
  selectedProviderId: string | null
  selectedAgentId: string | null
  testingProviderId: string | null
  onSelectProvider: (providerId: string) => void
  onSelectAgent: (agentId: string) => void
  onTestProvider: (provider: LlmProviderConfig) => void
  onEditProvider: (provider: LlmProviderConfig) => void
  /** Deletes it: the list has asked by then. */
  onDeleteProvider: (provider: LlmProviderConfig) => void | Promise<void>
  onEditAgent?: (agent: AcpAgent) => void
}

/**
 * The providers and the coding agents in one list. They were two components
 * rendering the same row shape into the same column, and they already shared
 * one radio group name, so the split only ever showed up as a visual seam.
 */
export const ConfiguredTargetsList: FC<ConfiguredTargetsListProps> = ({
  providers,
  coding,
  selectedProviderId,
  selectedAgentId,
  testingProviderId,
  onSelectProvider,
  onSelectAgent,
  onTestProvider,
  onEditProvider,
  onDeleteProvider,
  onEditAgent,
}) => {
  const { agents, deletingAgentId, handleDelete } = coding
  const [targetToDelete, setTargetToDelete] = useState<TargetToDelete | null>(
    null,
  )
  // Separate from the target, so its name stays in the text while the dialog
  // fades out. A second click on Delete in that time does nothing.
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false)
  const focus = useFocusAfterDelete(
    [...providers, ...agents].map((entry) => entry.id),
  )

  const askToDelete = (target: TargetToDelete) => {
    focus.onAsk(target.id)
    setTargetToDelete(target)
    setIsConfirmingDelete(true)
  }

  const confirmDelete = () => {
    if (!targetToDelete || !isConfirmingDelete) return
    if (targetToDelete.kind === 'acp') {
      const agent = agents.find((entry) => entry.id === targetToDelete.id)
      if (agent) void handleDelete(agent)
      return
    }
    const provider = providers.find((entry) => entry.id === targetToDelete.id)
    if (provider) void onDeleteProvider(provider)
  }

  return (
    <>
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {providers.map((provider) => {
          const isTesting = testingProviderId === provider.id
          const actions = buildProviderActions({
            provider,
            isTesting,
            onSelectProvider,
            onTestProvider,
            onEditProvider,
            onDeleteProvider: ({ id, name }) =>
              askToDelete({ kind: 'llm', id, name }),
          })

          return (
            <ConfiguredTargetRow
              key={provider.id}
              id={provider.id}
              name={provider.name}
              description={providerDescription(provider)}
              icon={<ProviderIcon type={provider.type} size={20} />}
              kind="model"
              isSelected={selectedProviderId === provider.id}
              busy={isTesting}
              actions={actions}
            />
          )
        })}

        {agents.map((agent) => {
          const Mark = BRAND_MARKS[agentBrandKey(agent) ?? '']
          const actions = buildAgentActions({
            agent,
            isDeleting: deletingAgentId === agent.id,
            onSelectAgent,
            onDeleteAgent: ({ id, name }) =>
              askToDelete({ kind: 'acp', id, name }),
            onEditAgent,
          })

          return (
            <ConfiguredTargetRow
              key={agent.id}
              id={agent.id}
              name={agent.name}
              description={agentDescription(agent)}
              icon={
                Mark ? (
                  <Mark className="size-5" />
                ) : (
                  <AdapterIcon adapter={agent.type} className="size-5" />
                )
              }
              kind="agent"
              isSelected={selectedAgentId === agent.id}
              busy={deletingAgentId === agent.id}
              actions={actions}
            />
          )
        })}
      </div>

      <DeleteTargetDialog
        target={targetToDelete}
        nextDefault={defaultAfterDelete({
          providers,
          agents,
          selectedId: selectedProviderId ?? selectedAgentId,
          deletedId: targetToDelete?.id,
        })}
        open={isConfirmingDelete}
        onOpenChange={setIsConfirmingDelete}
        onConfirm={confirmDelete}
        onClosed={focus.onClosed}
      />
    </>
  )
}
