/**
 * Shared look of the side-panel header's dropdown pills (the agent chooser and
 * the model pill): one height, border, padding and text size, with the icon
 * and chevron inside the border. `min-w-12` keeps room for icon + chevron when
 * the header squeezes a pill, so only the label truncates.
 */
export const HEADER_PILL_CLASS =
  'roo-glass group inline-flex h-8 min-w-12 max-w-40 shrink cursor-pointer items-center gap-1.5 overflow-hidden rounded-full px-3 text-foreground shadow-none transition-colors hover:border-[var(--accent-orange)]/40 data-[state=open]:border-[var(--accent-orange)]/50'

export const HEADER_PILL_LABEL_CLASS =
  'min-w-0 truncate font-medium text-[12.5px]'

export const HEADER_PILL_CHEVRON_CLASS =
  'h-2.5 w-2.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180'
