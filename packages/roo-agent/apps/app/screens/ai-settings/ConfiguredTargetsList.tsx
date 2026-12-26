import { type FC, useState } from 'react'
import { AdapterIcon } from '@/components/agents/AdapterIcon'
import {
  agentBrandKey,
  BRAND_MARKS,
} from '@/components/agents/agent-brand-marks'
import { InlineErrorAlert } from '@/components/agents/PageAlerts'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import type { AcpAgent } from '@/modules/agents/acp-agent-types'
import { ConfiguredTargetRow } from './ConfiguredTargetRow'
import type { CodingAgentsController } from './coding-agents.hooks'
import {
  agentDescription,
  buildAgentActions,
  buildProviderActions,
  providerDescription,
} from './configured-targets.helpers'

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
  onDeleteProvider: (provider: LlmProviderConfig) => void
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
  const { agents, pageError, dismissPageError, deletingAgentId, handleDelete } =
    coding
  const [agentToDelete, setAgentToDelete] = useState<AcpAgent | null>(null)
  // Separate from the agent, so its name stays in the text while the dialog
  // fades out. A second click on Delete in that time does nothing.
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false)

  const askToDelete = (agent: AcpAgent) => {
    setAgentToDelete(agent)
    setIsConfirmingDelete(true)
  }

  const confirmDelete = () => {
    if (agentToDelete && isConfirmingDelete) void handleDelete(agentToDelete)
  }

  return (
    <div className="space-y-3">
      {pageError ? (
        <InlineErrorAlert message={pageError} onDismiss={dismissPageError} />
      ) : null}

      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {providers.map((provider) => {
          const isTesting = testingProviderId === provider.id
          const actions = buildProviderActions({
            provider,
            isTesting,
            onSelectProvider,
            onTestProvider,
            onEditProvider,
            onDeleteProvider,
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
            onDeleteAgent: askToDelete,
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

      <AlertDialog
        open={isConfirmingDelete}
        onOpenChange={setIsConfirmingDelete}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Agent</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "{agentToDelete?.name}"? Its
              settings will be lost. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
