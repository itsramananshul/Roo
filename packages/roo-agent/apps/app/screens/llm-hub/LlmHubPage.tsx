import { type FC, useState } from 'react'
import { toast } from 'sonner'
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
import type { LlmHubProvider } from '@/lib/llm-hub/storage'
import { logError } from '@/lib/log-error'
import { useLlmHubProviders } from '@/modules/llm-hub/llm-hub.hooks'
import { AddHubProviderDialog } from './AddHubProviderDialog'
import { HubProvidersList } from './HubProvidersList'
import { LlmHubHeader } from './LlmHubHeader'

/** @public */
export const LlmHubPage: FC = () => {
  const { providers, isLoading, saveProvider, deleteProvider } =
    useLlmHubProviders()

  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false)
  const [editingProvider, setEditingProvider] = useState<LlmHubProvider | null>(
    null,
  )
  const [providerToDelete, setProviderToDelete] =
    useState<LlmHubProvider | null>(null)

  const handleAddProvider = () => {
    setEditingProvider(null)
    setIsAddDialogOpen(true)
  }

  const handleEditProvider = (index: number) => {
    setEditingProvider(providers[index])
    setIsAddDialogOpen(true)
  }

  const handleDeleteProvider = (index: number) => {
    setProviderToDelete(providers[index])
  }

  const confirmDelete = async () => {
    if (!providerToDelete) return
    try {
      await deleteProvider(providerToDelete)
    } catch (error) {
      toast.error('Couldn’t remove the provider. Please try again.')
      logError(error, { message: 'Failed to remove a chat hub provider' })
    }
    setProviderToDelete(null)
  }

  const handleSaveProvider = (provider: LlmHubProvider) =>
    saveProvider(provider, editingProvider ?? undefined)

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <LlmHubHeader />

      <HubProvidersList
        providers={providers}
        isLoading={isLoading}
        onEditProvider={handleEditProvider}
        onDeleteProvider={handleDeleteProvider}
        onAddProvider={handleAddProvider}
      />

      <AddHubProviderDialog
        open={isAddDialogOpen}
        onOpenChange={setIsAddDialogOpen}
        initialValues={editingProvider}
        onSave={handleSaveProvider}
      />

      <AlertDialog
        open={providerToDelete !== null}
        onOpenChange={(open) => !open && setProviderToDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Provider</AlertDialogTitle>
            <AlertDialogDescription>
              Remove {providerToDelete?.name} from your LLM chat providers?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
