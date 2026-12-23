import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useTheme } from '@/components/theme-provider'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { getRooAdapter } from '@/lib/browser/adapter'
import { BROWSER_PREFS } from '@/lib/browser/prefs'

const TINT_PRESETS = [
  ['Stone', '#9d9da7'],
  ['Bamboo', '#65b288'],
  ['Sage', '#a1bd94'],
  ['Lagoon', '#66b6b5'],
  ['Sky', '#8baef6'],
  ['Indigo', '#8d95e9'],
  ['Lilac', '#b19bd7'],
  ['Rose', '#d591a4'],
  ['Amber', '#d7a36a'],
  ['Clay', '#bf826e'],
] as const

const SCHEMES = [
  ['Auto', 0, 'system'],
  ['Light', 1, 'light'],
  ['Dark', 2, 'dark'],
] as const

const NATIVE_FEATURES = [
  [BROWSER_PREFS.APPEARANCE_PROFILE_SWIPE, 'Swipe or drag to switch profiles'],
  [BROWSER_PREFS.APPEARANCE_PROFILE_SHORTCUTS, 'Keyboard profile switching'],
  [BROWSER_PREFS.APPEARANCE_PINNED_TILES, 'Pinned site tiles'],
  [BROWSER_PREFS.APPEARANCE_GROUP_CARDS, 'Tab group cards'],
  [BROWSER_PREFS.APPEARANCE_ADDRESS_HOVER, 'Address actions on hover'],
] as const

// Capability comes from a typed registered preference. Older browsers can
// still show the extension controls and never report a native write as saved.
function useNativePref<T extends boolean | number>(
  key: string,
  type: 'boolean' | 'number',
) {
  const [value, setValue] = useState<T>()
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    void getRooAdapter()
      .getPref(key)
      .then((pref) => {
        if (active && typeof pref?.value === type) setValue(pref.value as T)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [key, type])

  const save = async (next: T) => {
    if (next === value) return true
    if (saving || value === undefined) return false
    setSaving(true)
    try {
      if (!(await getRooAdapter().setPref(key, next)))
        throw new Error('Write rejected')
      setValue(next)
      return true
    } catch {
      toast.error('Could not save this appearance setting')
      return false
    } finally {
      setSaving(false)
    }
  }

  return { value, save, saving }
}

function NativeFeatureSwitch({ pref, label }: { pref: string; label: string }) {
  const setting = useNativePref<boolean>(pref, 'boolean')
  if (setting.value === undefined) return null
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 border-border border-b">
      <Label htmlFor={pref}>{label}</Label>
      <Switch
        id={pref}
        checked={setting.value}
        disabled={setting.saving}
        onCheckedChange={setting.save}
      />
    </div>
  )
}

export function NativeFeatureSwitches() {
  return NATIVE_FEATURES.map(([pref, label]) => (
    <NativeFeatureSwitch key={pref} pref={pref} label={label} />
  ))
}

export function ProfileColorsCard() {
  const { setTheme } = useTheme()
  const color = useNativePref<number>(
    BROWSER_PREFS.APPEARANCE_PROFILE_COLOR,
    'number',
  )
  const intensity = useNativePref<number>(
    BROWSER_PREFS.APPEARANCE_PROFILE_INTENSITY,
    'number',
  )
  const scheme = useNativePref<number>(
    BROWSER_PREFS.BROWSER_COLOR_SCHEME,
    'number',
  )
  const [intensityDraft, setIntensityDraft] = useState<number>()
  if (color.value === undefined || intensity.value === undefined) return null

  const currentColor = `#${(color.value & 0xffffff).toString(16).padStart(6, '0')}`
  const customSelected = !TINT_PRESETS.some(([, hex]) => currentColor === hex)
  const displayedIntensity = intensityDraft ?? intensity.value
  const commitIntensity = async () => {
    if (intensityDraft === undefined || intensity.saving) return
    await intensity.save(intensityDraft)
    setIntensityDraft(undefined)
  }

  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <h2 className="mb-2 font-semibold text-lg">Profile colors</h2>
      <NativeFeatureSwitch
        pref={BROWSER_PREFS.APPEARANCE_PROFILE_COLORS}
        label="Use profile colors"
      />
      <fieldset
        className="mt-3 flex flex-wrap items-center gap-2"
        aria-label="Color presets"
      >
        {TINT_PRESETS.map(([name, hex]) => (
          <button
            type="button"
            key={name}
            title={name}
            aria-label={name}
            aria-pressed={currentColor === hex}
            disabled={color.saving}
            onClick={() => void color.save(Number.parseInt(hex.slice(1), 16))}
            className="roo-profile-color-swatch"
            style={{ backgroundColor: hex }}
          />
        ))}
        <label className="ml-1 flex items-center gap-1.5 text-muted-foreground text-xs">
          Custom
          <input
            type="color"
            value={currentColor}
            disabled={color.saving}
            onChange={(event) =>
              void color.save(
                Number.parseInt(event.currentTarget.value.slice(1), 16),
              )
            }
            data-selected={customSelected}
            className="roo-profile-color-swatch roo-profile-custom-color"
          />
        </label>
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        {scheme.value !== undefined && (
          <fieldset className="flex gap-1" aria-label="Theme mode">
            {SCHEMES.map(([name, value, theme]) => (
              <button
                type="button"
                key={name}
                aria-pressed={scheme.value === value}
                disabled={scheme.saving}
                onClick={() =>
                  void scheme.save(value).then((saved) => {
                    if (saved) setTheme(theme)
                  })
                }
                className="rounded-full px-3 py-1 text-xs hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold"
              >
                {name}
              </button>
            ))}
          </fieldset>
        )}
        <label className="flex items-center gap-2 text-muted-foreground text-xs">
          Intensity
          <input
            type="range"
            className="roo-profile-intensity"
            min={0}
            max={60}
            step={1}
            value={displayedIntensity}
            onChange={(event) =>
              setIntensityDraft(event.currentTarget.valueAsNumber)
            }
            onPointerUp={() => void commitIntensity()}
            onKeyUp={() => void commitIntensity()}
            onBlur={() => void commitIntensity()}
          />
          <output className="min-w-8 tabular-nums">
            {displayedIntensity}%
          </output>
        </label>
      </div>
    </section>
  )
}
