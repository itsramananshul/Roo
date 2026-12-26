import { Monitor, Moon, Sun } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useTheme } from '@/components/theme-provider'
import type { DarkLook, LightLook, Theme } from '@/lib/theme/appearance'
import { cn } from '@/lib/utils'

interface LookOption<T> {
  value: T
  label: string
  description: string
  /** A tiny picture of the look: background with its light. */
  swatch: string
  /** The glass card drawn on the swatch. */
  card: string
}

const DARK_OPTIONS: LookOption<DarkLook>[] = [
  {
    value: 'glow',
    label: 'Blue glow',
    description: 'Black with a faint blue glow and glass',
    swatch:
      'radial-gradient(circle at 15% 15%, rgb(63 72 238 / 0.55), transparent 55%), radial-gradient(circle at 90% 40%, rgb(27 143 214 / 0.45), transparent 50%), #000',
    card: 'border-white/15 bg-white/[0.07]',
  },
  {
    value: 'neutral',
    label: 'Neutral glass',
    description: 'Black with soft white light and glass',
    swatch:
      'radial-gradient(circle at 20% 20%, rgb(255 255 255 / 0.16), transparent 55%), radial-gradient(circle at 85% 45%, rgb(255 255 255 / 0.1), transparent 50%), #000',
    card: 'border-white/15 bg-white/[0.07]',
  },
  {
    value: 'black',
    label: 'Pure black',
    description: 'No glow at all',
    swatch: '#000',
    card: 'border-white/10 bg-white/[0.04]',
  },
]

const LIGHT_OPTIONS: LookOption<LightLook>[] = [
  {
    value: 'glow',
    label: 'Blue glow',
    description: 'Soft blue light and glass',
    swatch:
      'radial-gradient(circle at 15% 15%, rgb(159 194 255 / 0.9), transparent 55%), radial-gradient(circle at 90% 45%, rgb(165 228 255 / 0.85), transparent 50%), #f6f6fc',
    card: 'border-white bg-white/70',
  },
  {
    value: 'neutral',
    label: 'Neutral',
    description: 'Soft grey light and glass',
    swatch:
      'radial-gradient(circle at 15% 15%, rgb(205 208 218 / 0.9), transparent 55%), radial-gradient(circle at 90% 45%, rgb(222 224 230 / 0.9), transparent 50%), #f7f7f8',
    card: 'border-white bg-white/70',
  },
  {
    value: 'white',
    label: 'Plain white',
    description: 'White with no glow',
    swatch: '#ffffff',
    card: 'border-[#e6e6ec] bg-white',
  },
]

const MODES: { value: Theme; label: string; icon: typeof Monitor }[] = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
]

/** A card that is a real radio, so arrow keys and focus come from the browser. */
const RadioCard: FC<{
  name: string
  label: string
  checked: boolean
  onPick: () => void
  className: string
  children: ReactNode
}> = ({ name, label, checked, onPick, className, children }) => (
  <label
    className={cn(
      'relative flex cursor-pointer rounded-xl border transition-colors has-focus-visible:outline-2 has-focus-visible:outline-foreground has-focus-visible:outline-offset-2',
      checked
        ? 'border-[var(--accent-orange)] ring-2 ring-[var(--accent-orange)]/25'
        : 'border-border hover:border-foreground/30',
      className,
    )}
  >
    <input
      type="radio"
      name={name}
      aria-label={label}
      className="sr-only"
      checked={checked}
      onChange={onPick}
      // Clicking the look that System is showing now still picks its mode.
      onClick={checked ? onPick : undefined}
    />
    {children}
  </label>
)

const ModePicker: FC<{
  value: Theme | undefined
  onChange: (value: Theme) => void
}> = ({ value, onChange }) => (
  <div>
    <div className="mb-2 font-medium text-sm">Mode</div>
    <div role="radiogroup" aria-label="Mode" className="grid grid-cols-3 gap-3">
      {MODES.map(({ value: mode, label, icon: Icon }) => (
        <RadioCard
          key={mode}
          name="roo-mode"
          label={label}
          checked={mode === value}
          onPick={() => onChange(mode)}
          className="items-center justify-center gap-2 px-3 py-2.5 font-medium text-sm"
        >
          <Icon aria-hidden="true" className="h-4 w-4" />
          {label}
        </RadioCard>
      ))}
    </div>
  </div>
)

function LookPicker<T extends string>({
  title,
  options,
  value,
  onChange,
}: {
  title: string
  options: LookOption<T>[]
  /** The look on screen, or null while the other mode is showing. */
  value: T | null
  onChange: (value: T) => void
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 font-medium text-sm">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-3">
        {options.map((option) => (
          <RadioCard
            key={option.value}
            name="roo-look"
            label={`${option.label}, ${title}`}
            checked={option.value === value}
            onPick={() => onChange(option.value)}
            className="flex-col justify-start p-2 text-left"
          >
            <div
              aria-hidden="true"
              className="mb-2 h-16 w-full rounded-lg border border-black/10 pt-5 dark:border-white/10"
              style={{ background: option.swatch }}
            >
              <div
                className={cn(
                  'mx-auto h-6 w-3/4 rounded-md border',
                  option.card,
                )}
              />
            </div>
            <div className="px-1 font-medium text-sm">{option.label}</div>
            <div className="px-1 text-muted-foreground text-xs">
              {option.description}
            </div>
          </RadioCard>
        ))}
      </div>
    </fieldset>
  )
}

export const LookCard: FC = () => {
  const {
    theme,
    mode,
    darkLook,
    lightLook,
    setTheme,
    setDarkLook,
    setLightLook,
  } = useTheme()

  return (
    <div className="rounded-xl border border-border bg-card p-6 shadow-sm transition-all hover:shadow-md">
      <h3 className="mb-1 font-semibold text-lg">Look</h3>
      <p className="mb-5 text-muted-foreground text-xs">
        The light behind the home page and the Roo Assistant panel.
      </p>
      <div className="space-y-5">
        <ModePicker value={theme} onChange={setTheme} />
        {/* One group for both rows: only the look on screen is selected. */}
        <div role="radiogroup" aria-label="Look" className="space-y-5">
          <LookPicker
            title="Dark mode"
            options={DARK_OPTIONS}
            value={mode === 'dark' ? darkLook : null}
            onChange={setDarkLook}
          />
          <LookPicker
            title="Light mode"
            options={LIGHT_OPTIONS}
            value={mode === 'light' ? lightLook : null}
            onChange={setLightLook}
          />
        </div>
      </div>
    </div>
  )
}
