import {
  FolderOpen,
  Github,
  ListTree,
  Monitor,
  Moon,
  MoreHorizontal,
  SettingsIcon,
  Sun,
} from 'lucide-react'
import { type FC, useState } from 'react'
import { useTheme } from '@/components/theme-provider'
import {
  DropdownMenu,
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
import { productRepositoryUrl } from '@/lib/constants/productUrls'
import type { Theme } from '@/lib/theme/theme-storage'
import { FilesShelfButton } from '../files/FilesShelfButton'
import { BrowsingMemoryPauseItem } from './BrowsingMemoryPauseItem'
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
export const HeaderOverflowMenu: FC<{ showTimeline: boolean }> = ({
  showTimeline,
}) => {
  const [panel, setPanel] = useState<'timeline' | 'files' | null>(null)
  const { theme, setTheme } = useTheme()
  const ThemeIcon = THEMES.find((t) => t.value === theme)?.icon ?? Monitor

  return (
    <>
      {/* Non-modal so the sheet it opens can take focus as the menu closes. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground data-[state=open]:bg-muted/50 data-[state=open]:text-foreground"
            title="More"
          >
            <MoreHorizontal className="h-4 w-4" />
            <span className="sr-only">More</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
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
      <FilesShelfButton
        open={panel === 'files'}
        onOpenChange={(open) => setPanel(open ? 'files' : null)}
      />
    </>
  )
}
