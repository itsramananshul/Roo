import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import classicPreview from '@/assets/v13-look-classic.png'
import newPreview from '@/assets/v13-look-new.png'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  type BrowserLook,
  browserLookStorage,
  compactComposerStorage,
  newTabLayoutStorage,
  tabMentionsStorage,
} from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { cn } from '@/lib/utils'
import { NativeFeatureSwitches, ProfileColorsCard } from './NativeAppearance'

const LOOKS = [
  {
    value: 'new',
    label: 'New',
    description: 'Neutral surfaces and compact controls',
  },
  { value: 'classic', label: 'Classic', description: 'Roo’s original styling' },
] as const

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
  const [look, setLook] = useState<BrowserLook>()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    void browserLookStorage.getValue().then((value) => {
      if (active) setLook(value)
    })
    const unwatch = browserLookStorage.watch((value) => {
      if (value) setLook(value)
    })
    return () => {
      active = false
      unwatch()
    }
  }, [])

  const choose = async (value: BrowserLook) => {
    if (value === look || saving) return
    setSaving(true)
    try {
      await browserLookStorage.setValue(value)
      setLook(value)
    } catch {
      toast.error('Could not save the browser look')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <section className="roo-v13-appearance-block rounded-xl border border-border bg-card p-6">
        <h2 className="mb-3 font-semibold text-lg">Look</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {LOOKS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={look === option.value}
              disabled={saving || !look}
              onClick={() => void choose(option.value)}
              className={cn(
                'roo-v13-look-card rounded-[9px] border px-3 py-4 text-left transition-colors hover:bg-accent',
                look === option.value
                  ? 'border-ring bg-accent'
                  : 'border-border bg-background',
              )}
            >
              <img
                className="roo-v13-look-preview hidden"
                src={option.value === 'new' ? newPreview : classicPreview}
                alt=""
              />
              <span>
                <strong className="block font-semibold text-sm">
                  {option.label}
                </strong>
                <small className="text-muted-foreground text-xs">
                  {option.description}
                </small>
              </span>
            </button>
          ))}
        </div>
      </section>
      <ProfileColorsCard />
      <section className="roo-v13-appearance-block rounded-xl border border-border bg-card p-6">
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
