import type { FC } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { logError } from '@/lib/log-error'
import { useLlmProviders } from '@/modules/llm-providers/llm-providers.hooks'
import { AddProviderSection } from '@/screens/ai-settings/AddProviderSection'
import {
  AddProviderDialogs,
  useAddProvider,
} from '@/screens/ai-settings/add-provider.hooks'

/**
 * First-run setup, reached from the native onboarding rather than the sidebar.
 *
 * Deliberately not RooAiPane: this is someone's first minute with the
 * product, so it carries the catalogue and nothing else, no configured list,
 * promos, default-target control or delete flows. It renders outside every
 * layout route, so there is no sidebar either.
 *
 * The handoff to the new tab page is a direct callback from the add itself, not
 * a reaction to the provider/agent lists changing: every add path already
 * funnels through one success point, so there is nothing to watch or debounce.
 */
export const OnboardingAiPage: FC = () => {
  const navigate = useNavigate()
  const { providers, saveProvider, setDefaultProvider } = useLlmProviders()

  const goHome = () => navigate('/home', { replace: true })

  // The provider or agent is already saved when this runs, so a failed default
  // change is reported here and does not make the save look failed.
  const finishSetup = async (id: string) => {
    try {
      await setDefaultProvider(id)
    } catch (error) {
      toast.error('Couldn’t change the default. Please try again.')
      logError(error, {
        message: 'Failed to change default chat target',
        targetId: id,
      })
    }
    goHome()
  }

  // Adding a provider or a coding agent both count as connecting something, so
  // either makes what was just added the active chat target and then hands off.
  // The default is what new chats read, and it names a row of either kind;
  // await it before the hop so the new tab page opens on what was just set up.
  const addProvider = useAddProvider({
    providers,
    saveProvider,
    onProviderAdded: async (provider) => {
      await finishSetup(provider.id)
    },
    onAgentAdded: async (agentId) => {
      await finishSetup(agentId)
    },
  })

  return (
    <div className="min-h-[100dvh] bg-background">
      <div className="mx-auto w-full max-w-2xl px-6 py-14">
        <h1 className="mb-1.5 font-semibold text-3xl tracking-tight">
          Set up your <span className="text-[var(--accent-orange)]">agent</span>
        </h1>
        <p className="mb-8 text-muted-foreground">
          Roo runs on the provider you bring. Connect an LLM provider or a
          coding agent harness you already use. You can change this any time in
          settings.
        </p>

        <AddProviderSection
          onCreateAgent={addProvider.onCreateAgent}
          onCreateCustomAgent={addProvider.onCreateCustomAgent}
          onUseTemplate={addProvider.onUseTemplate}
        />

        <AddProviderDialogs controller={addProvider} />
      </div>
    </div>
  )
}
