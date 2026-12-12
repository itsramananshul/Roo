import { cn } from '@/lib/utils'

/** One row in Roo's glass sidebars (home and settings). */
export const sidebarItemClassName = (isActive: boolean) =>
  cn(
    'flex h-9 items-center gap-2.5 overflow-hidden whitespace-nowrap rounded-[10px] px-2.5 text-[14px] transition-colors',
    isActive
      ? 'bg-[#3466f6]/10 font-medium text-[#2f5be8] dark:bg-[#5078ff]/[0.18] dark:text-[#9db5ff]'
      : 'text-foreground/90 hover:bg-foreground/[0.05]',
  )
