import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  compactComposerStorage,
  newTabLayoutStorage,
  tabMentionsStorage,
} from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { NativeFeatureSwitches, ProfileColorsCard } from './NativeAppearance'

function FeatureSwitch({
  id,
  label,
  storage,
}: {
  id: string
  label: string
  storage: typeof compactComposerStorage
}) {
  const [enabled, setEnabled] = useStoredValue(storage, true)
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 border-border border-b">
      <Label htmlFor={id}>{label}</Label>
      <Switch id={id} checked={enabled} onCheckedChange={setEnabled} />
    </div>
  )
}

export function BrowserAppearanceCard() {
  return (
    <>
      <ProfileColorsCard />
      <section className="rounded-xl border border-border bg-card p-6">
        <h2 className="mb-2 font-semibold text-lg">Browser features</h2>
        <div className="grid gap-x-4 sm:grid-cols-2">
          <NativeFeatureSwitches />
          <FeatureSwitch
            id="tab-mentions"
            label="Chat tab mentions"
            storage={tabMentionsStorage}
          />
          <FeatureSwitch
            id="compact-composer"
            label="Compact Roo composer"
            storage={compactComposerStorage}
          />
          <FeatureSwitch
            id="new-tab-layout"
            label="Centered new tab composer"
            storage={newTabLayoutStorage}
          />
        </div>
      </section>
    </>
  )
}
