import {
  FolderOpen,
  Github,
  ListTree,
  Monitor,
  Moon,
  MoreHorizontal,
  Search,
  SettingsIcon,
  Sun,
  Wrench,
} from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useTheme } from '@/components/theme-provider'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { getRooAdapter } from '@/lib/browser/adapter'
import { BROWSER_PREFS } from '@/lib/browser/prefs'
import { productRepositoryUrl } from '@/lib/constants/productUrls'
import type { Theme } from '@/lib/theme/theme-storage'
import { FilesShelfButton } from '../files/FilesShelfButton'
import { BrowsingMemoryPauseItem } from './BrowsingMemoryPauseItem'
import { ChatSearchDialog } from './ChatSearchDialog'
import { ChatTimelineButton } from './ChatTimelineDrawer'

const THEMES: { value: Theme; icon: typeof Monitor; label: string }[] = [
  { value: 'system', icon: Monitor, label: 'System' },
  { value: 'light', icon: Sun, label: 'Light' },
  { value: 'dark', icon: Moon, label: 'Dark' },
]

/**
 * The side-panel header's "More" menu. The panel is often 320-400px wide, too
 * narrow for a row of icon buttons beside the agent and model pills, so the
 * less frequent actions (run timeline, files, settings, GitHub, theme) live
 * here. The timeline drawer and files sheet stay mounted outside the menu and
 * are opened through their controlled `open` props, since the menu content
 * unmounts when it closes.
 */
export const HeaderOverflowMenu: FC<{
  showTimeline: boolean
  compact?: boolean
}> = ({ showTimeline, compact }) => {
  const [panel, setPanel] = useState<'timeline' | 'files' | 'search' | null>(
    null,
  )
  const { theme, setTheme } = useTheme()
  const [toolbarPinned, setToolbarPinned] = useState<boolean>()
  useEffect(() => {
    if (!compact) return
    let active = true
    void getRooAdapter()
      .getPref(BROWSER_PREFS.SHOW_ASSISTANT)
      .then((pref) => {
        if (active && typeof pref.value === 'boolean') {
          setToolbarPinned(pref.value)
        }
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [compact])
  const ThemeIcon = THEMES.find((t) => t.value === theme)?.icon ?? Monitor

  return (
    <>
      {/* Non-modal so the sheet it opens can take focus as the menu closes. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="roo-glass grid size-8 cursor-pointer place-items-center rounded-full text-foreground/80 shadow-none transition-colors hover:text-foreground data-[state=open]:text-foreground"
            title={compact ? 'Roo settings and tools' : 'More'}
          >
            {compact ? (
              <SettingsIcon className="size-4" />
            ) : (
              <MoreHorizontal className="size-4" />
            )}
            <span className="sr-only">
              {compact ? 'Roo settings and tools' : 'More'}
            </span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={compact ? 'w-56' : 'w-48'}>
          {compact && (
            <DropdownMenuItem onSelect={() => setPanel('search')}>
              <Search className="size-4" />
              Search conversations and memory
            </DropdownMenuItem>
          )}
          {showTimeline && (
            <DropdownMenuItem onSelect={() => setPanel('timeline')}>
              <ListTree className="h-4 w-4" />
              Run timeline
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setPanel('files')}>
            <FolderOpen className="h-4 w-4" />
            Files
          </DropdownMenuItem>
          {compact && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Wrench className="size-4" />
                Runs and tools
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem asChild>
                  <a
                    href="/app.html#/scheduled"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Scheduled tasks
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a
                    href="/app.html#/scheduled?tab=watches"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Page watches
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a
                    href="/app.html#/settings/playbooks"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Playbooks
                  </a>
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {compact && toolbarPinned !== undefined && (
            <DropdownMenuCheckboxItem
              checked={toolbarPinned}
              onCheckedChange={(next) => {
                void getRooAdapter()
                  .setPref(BROWSER_PREFS.SHOW_ASSISTANT, next)
                  .then((saved) => {
                    if (saved) setToolbarPinned(next)
                  })
                  .catch(() => undefined)
              }}
            >
              Show Roo in toolbar
            </DropdownMenuCheckboxItem>
          )}
          <BrowsingMemoryPauseItem />
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            <a
              href="/app.html#/settings"
              target="_blank"
              rel="noopener noreferrer"
            >
              <SettingsIcon className="h-4 w-4" />
              Settings
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a
              href={productRepositoryUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Github className="h-4 w-4" />
              Star on GitHub
            </a>
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ThemeIcon className="h-4 w-4" />
              Theme
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={theme}
                onValueChange={(value) => setTheme(value as Theme)}
              >
                {THEMES.map(({ value, icon: Icon, label }) => (
                  <DropdownMenuRadioItem key={value} value={value}>
                    <Icon className="h-4 w-4" />
                    {label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>

      {showTimeline && (
        <ChatTimelineButton
          open={panel === 'timeline'}
          onOpenChange={(open) => setPanel(open ? 'timeline' : null)}
        />
      )}
      <ChatSearchDialog
        open={panel === 'search'}
        setOpen={(open) => setPanel(open ? 'search' : null)}
      />
      <FilesShelfButton
        open={panel === 'files'}
        onOpenChange={(open) => setPanel(open ? 'files' : null)}
      />
    </>
  )
}
