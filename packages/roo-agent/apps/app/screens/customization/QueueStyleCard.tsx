import type { FC } from 'react'
import { type QueueStyle, useQueueStyle } from '@/lib/theme/queue-style-storage'
import { cn } from '@/lib/utils'

const OPTIONS: { value: QueueStyle; label: string; description: string }[] = [
  {
    value: 'card',
    label: '“Up next” card',
    description: 'A list above the message box, in the order Roo reads them',
  },
  {
    value: 'bubbles',
    label: 'Bubbles in the chat',
    description: 'Dashed bubbles while they wait, solid once Roo has them',
  },
]

/** A tiny picture of each style: a chat column with the message box. */
const Preview: FC<{ style: QueueStyle }> = ({ style }) => (
  <div
    aria-hidden="true"
    className="mb-2 flex h-24 w-full flex-col gap-1.5 rounded-lg border border-black/10 bg-[#f6f6fc] p-2.5 dark:border-white/10 dark:bg-black"
  >
    <div className="ml-auto h-3 w-2/5 rounded-full bg-gradient-to-r from-[#3f48ee] to-[#3a7cf5]" />
    <div className="h-1.5 w-3/5 rounded-full bg-foreground/15" />
    <div className="h-1.5 w-2/5 rounded-full bg-foreground/15" />
    {style === 'bubbles' ? (
      <div className="mt-auto mb-1 ml-auto h-3 w-1/2 rounded-full border border-[#3466f6]/60 border-dashed bg-[#3466f6]/10" />
    ) : (
      <div className="mt-auto flex flex-col gap-1 rounded-md border border-white bg-white/80 p-1 shadow-sm dark:border-white/10 dark:bg-white/[0.06]">
        <div className="h-1.5 w-3/4 rounded-full bg-[#3466f6]/40" />
        <div className="h-1.5 w-1/2 rounded-full bg-[#3466f6]/25" />
      </div>
    )}
    <div className="h-3 w-full rounded-md border border-black/10 bg-white dark:border-white/10 dark:bg-white/[0.06]" />
  </div>
)

export const QueueStyleCard: FC = () => {
  const [style, setStyle] = useQueueStyle()

  return (
    <div className="rounded-xl border border-border bg-card p-6 shadow-sm transition-all hover:shadow-md">
      <h3 className="mb-1 font-semibold text-lg">Messages while Roo works</h3>
      <p className="mb-5 text-muted-foreground text-xs">
        What you type while Roo is busy waits for its next step. Pick how those
        messages are shown in the Roo Assistant panel.
      </p>
      <div
        role="radiogroup"
        aria-label="Messages while Roo works"
        className="grid gap-3 sm:grid-cols-2"
      >
        {OPTIONS.map((option) => {
          const selected = option.value === style
          return (
            // biome-ignore lint/a11y/useSemanticElements: a styled card acts as the radio
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setStyle(option.value)}
              className={cn(
                'flex cursor-pointer flex-col justify-start rounded-xl border p-2 text-left transition-colors',
                selected
                  ? 'border-[var(--accent-orange)] ring-2 ring-[var(--accent-orange)]/25'
                  : 'border-border hover:border-foreground/30',
              )}
            >
              <Preview style={option.value} />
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
