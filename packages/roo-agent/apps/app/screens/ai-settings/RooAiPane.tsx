import { Plus } from 'lucide-react'
import { type FC, useState } from 'react'
import { toast } from 'sonner'
import { ScanRefreshButton } from '@/components/agents/ScanRefreshButton'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { testProvider } from '@/lib/llm-providers/testProvider'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import { logError } from '@/lib/log-error'
import { failureReason } from '@/lib/server-error'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import { useLlmProviders } from '@/modules/llm-providers/llm-providers.hooks'
import { AddProviderSection } from './AddProviderSection'
import { AddProviderDialogs, useAddProvider } from './add-provider.hooks'
import { ConfiguredTargetsList } from './ConfiguredTargetsList'
import { useCodingAgents } from './coding-agents.hooks'
import { useDefaultChatTarget } from './default-chat-target.hooks'
import { ADD_TARGET_BUTTON_ID } from './focus-after-delete.hooks'
import { NewProviderDialog } from './NewProviderDialog'

/**
 * Roo AI pane — manage LLM providers and the default model.
 */
export const RooAiPane: FC = () => {
  const {
    providers,
    storedDefaultTargetId,
    saveProvider,
    setDefaultProvider,
    deleteProvider,
    isUnavailable: providersUnavailable,
  } = useLlmProviders()
  const { baseUrl: agentServerUrl } = useAgentServerUrl()
  const coding = useCodingAgents()
  const defaultTarget = useDefaultChatTarget({
    providers,
    agents: coding.agents,
    defaultTargetId: storedDefaultTargetId,
    setDefaultProvider,
  })
  const { effectiveTarget } = defaultTarget
  const selectedProviderId =
    effectiveTarget?.kind === 'llm' ? effectiveTarget.id : null
  const selectedAgentId =
    effectiveTarget?.kind === 'acp' ? effectiveTarget.id : null

  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false)
  const [editingProvider, setEditingProvider] =
    useState<LlmProviderConfig | null>(null)
  const [testingProviderId, setTestingProviderId] = useState<string | null>(
    null,
  )

  const addProvider = useAddProvider({ providers, saveProvider })
  const { oauthFlows } = addProvider

  const handleEditProvider = (provider: LlmProviderConfig) => {
    setEditingProvider(provider)
    setIsEditDialogOpen(true)
  }

  const handleDeleteProvider = async (provider: LlmProviderConfig) => {
    try {
      // Clear OAuth tokens on server for OAuth-based providers
      await oauthFlows[provider.type]?.disconnect()
      await deleteProvider(provider.id)
    } catch (error) {
      // The dialog has already closed: without this a failed delete looked
      // like a Delete button that did nothing.
      toast.error('Couldn’t delete the provider', {
        description: failureReason(error),
      })
      logError(error, { message: 'Failed to delete LLM provider' })
    }
  }

  const handleSaveProvider = async (provider: LlmProviderConfig) => {
    await saveProvider(provider)
  }

  const handleTestProvider = async (provider: LlmProviderConfig) => {
    if (!agentServerUrl) {
      toast.error('Test Failed', {
        description: (
          <span className="text-red-600 text-sm dark:text-red-400">
            Server URL not available
          </span>
        ),
        duration: 3000,
      })
      return
    }

    setTestingProviderId(provider.id)

    try {
      const result = await testProvider(provider, agentServerUrl)

      if (result.waiting) {
        toast('Still Waiting', { description: result.message, duration: 8000 })
      } else if (result.success) {
        toast.success('Test Successful', {
          description: (
            <span className="text-green-600 text-sm dark:text-green-400">
              {result.message}
            </span>
          ),
          duration: 3000,
        })
      } else {
        toast.error('Test Failed', {
          description: (
            <span className="text-red-600 text-sm dark:text-red-400">
              {result.message}
            </span>
          ),
          duration: 3000,
        })
      }
    } catch (error) {
      toast.error('Test Failed', {
        description: (
          <span className="text-red-600 text-sm dark:text-red-400">
            {error instanceof Error ? error.message : 'Unknown error'}
          </span>
        ),
        duration: 3000,
      })
    }

    setTestingProviderId(null)
  }

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h2 className="font-semibold text-xl">AI &amp; Agents</h2>
        <p className="text-muted-foreground text-sm">
          Pick what runs your chats, and connect anything else you use.
        </p>
      </div>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold text-base">
            Your providers{' '}
            <span className="font-normal text-muted-foreground">
              ({providers.length + coding.agents.length})
            </span>
          </h3>
          <div className="flex items-center gap-2">
            <ScanRefreshButton />
            <Button
              id={ADD_TARGET_BUTTON_ID}
              onClick={() => addProvider.openProviderForm()}
            >
              <Plus className="size-4" />
              Add
            </Button>
          </div>
        </div>

        {providersUnavailable ? (
          <Alert variant="destructive">
            <AlertDescription>
              Your providers could not be loaded because the Roo server is not
              reachable. They are still saved on this device.
            </AlertDescription>
          </Alert>
        ) : null}

        <ConfiguredTargetsList
          providers={providers}
          coding={coding}
          selectedProviderId={selectedProviderId}
          selectedAgentId={selectedAgentId}
          testingProviderId={testingProviderId}
          onSelectProvider={defaultTarget.selectProvider}
          onSelectAgent={defaultTarget.selectAgent}
          onTestProvider={handleTestProvider}
          onEditProvider={handleEditProvider}
          onDeleteProvider={handleDeleteProvider}
          onEditAgent={addProvider.openCustomAgentEditor}
        />
      </section>

      <AddProviderSection
        onCreateAgent={addProvider.onCreateAgent}
        onCreateCustomAgent={addProvider.onCreateCustomAgent}
        onUseTemplate={addProvider.onUseTemplate}
      />

      <AddProviderDialogs controller={addProvider} />

      <NewProviderDialog
        open={isEditDialogOpen}
        onOpenChange={setIsEditDialogOpen}
        initialValues={editingProvider ?? undefined}
        onSave={handleSaveProvider}
      />
    </div>
  )
}
