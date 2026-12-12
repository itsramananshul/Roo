import type { FC } from 'react'
import { cn } from '@/lib/utils'

/**
 * Soft blue light behind Roo's glass surfaces (home page and side panel).
 * Its strength follows the look chosen in Settings (roo-dark-* / roo-light-*).
 * Decorative only: it ignores pointer events and is hidden from assistive tech.
 */
export const RooBackdrop: FC<{ variant?: 'page' | 'panel' }> = ({
  variant = 'page',
}) => {
  const panel = variant === 'panel'
  return (
    <div
      aria-hidden="true"
      className={cn(
        'pointer-events-none inset-0 overflow-hidden',
        panel ? 'absolute' : 'fixed',
      )}
    >
      <div
        className={cn(
          'roo-home-blob bg-[#9fc2ff] dark:bg-[#3f48ee]',
          panel
            ? '-top-32 -left-32 h-80 w-80'
            : '-top-40 -left-32 h-[520px] w-[520px]',
        )}
      />
      <div
        className={cn(
          'roo-home-blob bg-[#a5e4ff] dark:bg-[#1b8fd6]',
          panel
            ? 'top-[38%] -right-36 h-72 w-72'
            : 'top-20 -right-24 h-[480px] w-[480px]',
        )}
      />
      {panel ? null : (
        <div className="roo-home-blob -bottom-64 left-1/3 h-[400px] w-[600px] bg-[#c7c9ff] dark:bg-[#2b2f8f]" />
      )}
    </div>
  )
}
