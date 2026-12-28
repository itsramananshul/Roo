import {
  Activity,
  ArrowLeft,
  BookOpen,
  Bot,
  Brain,
  Download,
  Globe,
  MessageSquareHeart,
  MessagesSquare,
  Mic,
  Palette,
  RefreshCw,
  Search,
  Server,
  Smartphone,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react'
import { type FC, useState } from 'react'
import { NavLink } from 'react-router'
import { ThemeToggle } from '@/components/elements/theme-toggle'
import type { Feature } from '@/lib/browser/capabilities'
import { cn } from '@/lib/utils'
import { useCapabilities } from '@/modules/browser/capabilities.hooks'
import { sidebarItemClassName } from './nav-styles'
import { filterSettingsSections, type SettingsNavSection } from './settings-nav'

type NavItem = SettingsNavSection['items'][number] & {
  icon: typeof Bot
  /** Icon colour, light and dark. */
  tone: string
  feature?: Feature
}

type NavSection = { label: string; items: NavItem[] }

export const settingsSections: NavSection[] = [
  {
    label: 'AI',
    items: [
      {
        name: 'Models & agents',
        to: '/settings/ai',
        icon: Bot,
        tone: 'text-[#3466f6] dark:text-[#7c9dff]',
        keywords: 'provider api key model agent claude codex opencode ollama',
      },
      {
        name: 'AI chats',
        to: '/settings/chat',
        icon: MessagesSquare,
        tone: 'text-[#0ea5e9] dark:text-[#38bdf8]',
        keywords: 'ai chats chat sites provider hub',
      },
      {
        name: 'Voice',
        to: '/settings/voice',
        icon: Mic,
        tone: 'text-[#f97316] dark:text-[#fb923c]',
        keywords:
          'voice input microphone speech transcription dictation hold-to-talk shortcut hotkey language',
      },
    ],
  },
  {
    label: 'Agent',
    items: [
      {
        name: 'Personalize',
        to: '/home/personalize',
        icon: UserRound,
        tone: 'text-[#ec4899] dark:text-[#f472b6]',
        keywords: 'personalize personalization about you profile information',
      },
      {
        name: 'Memory',
        to: '/settings/memory',
        icon: Brain,
        tone: 'text-[#8b5cf6] dark:text-[#a78bfa]',
        keywords:
          'remember notes browsing memory pages two-factor 2fa codes saved sessions',
      },
      {
        name: 'Playbooks',
        to: '/settings/playbooks',
        icon: BookOpen,
        tone: 'text-[#10b981] dark:text-[#34d399]',
        keywords: 'saved runs replay record skills sites',
      },
    ],
  },
  {
    label: 'Connections',
    items: [
      {
        name: 'Phone control',
        to: '/settings/remote',
        icon: Smartphone,
        tone: 'text-[#14b8a6] dark:text-[#2dd4bf]',
        keywords: 'remote access mobile pair pairing code phone devices',
      },
      {
        name: 'Roo as MCP server',
        to: '/settings/mcp',
        icon: Server,
        tone: 'text-[#64748b] dark:text-[#94a3b8]',
        keywords: 'mcp server tools url port restart connect agents',
      },
    ],
  },
  {
    label: 'Browser',
    items: [
      {
        name: 'Appearance',
        to: '/settings/customization',
        icon: Palette,
        tone: 'text-[#ec4899] dark:text-[#f472b6]',
        keywords:
          'look theme dark light mode glow toolbar button labels vertical tabs messages customize customization',
      },
      {
        name: 'Import',
        to: '/settings/import',
        icon: Download,
        tone: 'text-[#f59e0b] dark:text-[#fbbf24]',
        keywords:
          'import another browser chrome safari edge brave comet opera bookmarks passwords history',
      },
      {
        name: 'Default browser',
        to: '/settings/default-browser',
        icon: Globe,
        tone: 'text-[#0ea5e9] dark:text-[#38bdf8]',
        keywords: 'default browser links open make default',
      },
      {
        name: 'Updates',
        to: '/settings/updates',
        icon: RefreshCw,
        tone: 'text-[#22c55e] dark:text-[#4ade80]',
        keywords: 'version update',
      },
    ],
  },
  {
    label: 'Help',
    items: [
      {
        name: 'What Roo can do',
        to: '/features',
        icon: Sparkles,
        tone: 'text-[#a855f7] dark:text-[#c084fc]',
        keywords: 'labs features experimental',
      },
      {
        name: 'Diagnostics',
        to: '/settings/diagnostics',
        icon: Activity,
        tone: 'text-[#ef4444] dark:text-[#f87171]',
        keywords: 'logs health debug',
      },
      {
        name: 'Send feedback',
        to: '/settings/survey',
        icon: MessageSquareHeart,
        tone: 'text-[#3466f6] dark:text-[#7c9dff]',
        keywords: 'survey feedback developer',
      },
    ],
  },
]

export const SettingsSidebar: FC = () => {
  const { supports } = useCapabilities()
  const [query, setQuery] = useState('')

  const available = settingsSections.map((section) => ({
    ...section,
    items: section.items.filter(
      (item) => !item.feature || supports(item.feature),
    ),
  }))
  const sections = filterSettingsSections(available, query)

  return (
    <div className="roo-glass flex h-full w-64 flex-col overflow-hidden rounded-[20px] text-sidebar-foreground">
      <div className="flex items-center justify-between px-2 pt-2">
        <NavLink
          to="/home"
          className="flex h-9 items-center gap-2 rounded-[10px] px-2.5 text-[14px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
        >
          <ArrowLeft className="size-4 shrink-0" />
          Back to Roo
        </NavLink>
        <ThemeToggle
          className="mr-1 h-8 w-8 shrink-0"
          iconClassName="h-4 w-4"
        />
      </div>

      <div className="px-2.5 pt-2 pb-1">
        <div className="flex h-9 items-center gap-2 rounded-[10px] border border-border/70 bg-background/60 px-2.5 focus-within:border-[#3466f6]/50">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('')
            }}
            placeholder="Search settings"
            aria-label="Search settings"
            className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-1 flex-col overflow-y-auto overflow-x-hidden px-2 pb-3">
        {sections.map((section) => (
          <div key={section.label}>
            <div className="px-2.5 pt-3 pb-1 font-semibold text-[11px] text-muted-foreground uppercase tracking-[0.08em]">
              {section.label}
            </div>
            <nav className="space-y-0.5">
              {section.items.map((item) => {
                const Icon = item.icon
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end
                    className={({ isActive }) => sidebarItemClassName(isActive)}
                  >
                    <Icon
                      className={cn('size-[17px] shrink-0', item.tone)}
                      strokeWidth={2}
                    />
                    <span className="truncate">{item.name}</span>
                  </NavLink>
                )
              })}
            </nav>
          </div>
        ))}
        {sections.length === 0 && (
          <p className="px-3 pt-4 text-muted-foreground text-sm">
            No settings match “{query.trim()}”.
          </p>
        )}
      </div>
    </div>
  )
}
