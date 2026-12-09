/**
 * Shared look of the side-panel header's dropdown pills (the agent chooser and
 * the model pill): one height, border, padding and text size, with the icon
 * and chevron inside the border. `min-w-12` keeps room for icon + chevron when
 * the header squeezes a pill, so only the label truncates.
 */
export const HEADER_PILL_CLASS =
  'group inline-flex h-6 min-w-12 max-w-36 shrink cursor-pointer items-center gap-1 overflow-hidden rounded-lg border border-border px-1.5 text-foreground transition-colors hover:border-[var(--accent-orange)]/40 hover:bg-muted/50 data-[state=open]:border-[var(--accent-orange)]/50 data-[state=open]:bg-accent'

export const HEADER_PILL_LABEL_CLASS =
  'min-w-0 truncate font-medium text-[11px]'

export const HEADER_PILL_CHEVRON_CLASS =
  'h-2.5 w-2.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180'
