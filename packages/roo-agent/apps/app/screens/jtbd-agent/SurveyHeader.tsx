import { MessageSquareHeart } from 'lucide-react'
import type { FC } from 'react'

export const Header: FC = () => {
  return (
    <div className="rounded-xl border border-border bg-card p-6 shadow-sm transition-all hover:shadow-md">
      <div className="flex items-start gap-4">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-orange)]/10">
          <MessageSquareHeart className="h-6 w-6 text-[var(--accent-orange)]" />
        </div>
        <div className="flex-1">
          <h2 className="mb-1 font-semibold text-xl">Product Survey</h2>
          <p className="text-muted-foreground text-sm">
            A short interview about how you use Roo. It runs on your own model,
            and your answers stay on this computer unless you choose to send
            them.
          </p>
        </div>
      </div>
    </div>
  )
}
