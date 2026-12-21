import type { FC } from 'react'
import {
  type DarkLook,
  type LightLook,
  useDarkLook,
  useLightLook,
} from '@/lib/theme/look-storage'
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

function LookPicker<T extends string>({
  title,
  options,
  value,
  onChange,
}: {
  title: string
  options: LookOption<T>[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div>
      <div className="mb-2 font-medium text-sm">{title}</div>
      <div
        role="radiogroup"
        aria-label={title}
        className="grid gap-3 sm:grid-cols-3"
      >
        {options.map((option) => {
          const selected = option.value === value
          return (
            // biome-ignore lint/a11y/useSemanticElements: a styled card acts as the radio
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(option.value)}
              className={cn(
                'flex cursor-pointer flex-col justify-start rounded-xl border p-2 text-left transition-colors',
                selected
                  ? 'border-[var(--accent-orange)] ring-2 ring-[var(--accent-orange)]/25'
                  : 'border-border hover:border-foreground/30',
              )}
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
            </button>
          )
        })}
      </div>
    </div>
  )
}

export const LookCard: FC = () => {
  const [dark, setDark] = useDarkLook()
  const [light, setLight] = useLightLook()

  return (
    <div className="rounded-xl border border-border bg-card p-6 shadow-sm transition-all hover:shadow-md">
      <h3 className="mb-1 font-semibold text-lg">Classic backdrop</h3>
      <p className="mb-5 text-muted-foreground text-xs">
        The light behind the home page and Roo panel in Classic.
      </p>
      <div className="space-y-5">
        <LookPicker
          title="Dark mode"
          options={DARK_OPTIONS}
          value={dark}
          onChange={setDark}
        />
        <LookPicker
          title="Light mode"
          options={LIGHT_OPTIONS}
          value={light}
          onChange={setLight}
        />
      </div>
    </div>
  )
}
