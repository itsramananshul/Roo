import { CalendarClock, Home, PlugZap, Settings } from 'lucide-react'
import type { FC } from 'react'
import { NavLink, useLocation } from 'react-router'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { sidebarItemClassName } from './nav-styles'
import { SidebarHistory } from './SidebarHistory'

export interface SidebarNavigationProps {
  expanded?: boolean
  onNavigate?: () => void
}

type NavItem = {
  name: string
  to: string
  icon: typeof Home
  /** Icon colour, light and dark. */
  tone: string
}

const primaryNavItems: NavItem[] = [
  {
    name: 'Home',
    to: '/home',
    icon: Home,
    tone: 'text-[#3466f6] dark:text-[#7c9dff]',
  },
  {
    name: 'Connect apps',
    to: '/connect-apps',
    icon: PlugZap,
    tone: 'text-[#14b8a6] dark:text-[#2dd4bf]',
  },
  {
    name: 'Scheduled tasks',
    to: '/scheduled',
    icon: CalendarClock,
    tone: 'text-[#f59e0b] dark:text-[#fbbf24]',
  },
  {
    name: 'Settings',
    to: '/settings/ai',
    icon: Settings,
    tone: 'text-[#64748b] dark:text-[#94a3b8]',
  },
]

function isNavItemActive(item: NavItem, pathname: string): boolean {
  if (item.to === '/settings/ai') {
    return pathname.startsWith('/settings')
  }

  return pathname === item.to
}

export const SidebarNavigation: FC<SidebarNavigationProps> = ({
  expanded = true,
  onNavigate,
}) => {
  const location = useLocation()

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex-1 overflow-y-auto overflow-x-hidden px-2 pt-1 pb-2">
        <nav className="space-y-0.5">
          {primaryNavItems.map((item) => {
            const Icon = item.icon
            const isActive = isNavItemActive(item, location.pathname)

            const navItem = (
              <NavLink
                to={item.to}
                onClick={onNavigate}
                className={sidebarItemClassName(isActive)}
              >
                <Icon
                  className={cn('size-[17px] shrink-0', item.tone)}
                  strokeWidth={1.9}
                />
                <span
                  className={cn(
                    'truncate transition-opacity duration-200',
                    expanded ? 'opacity-100' : 'opacity-0',
                  )}
                >
                  {item.name}
                </span>
              </NavLink>
            )

            return (
              <div key={item.to}>
                {/* Expansion unmounts the content, so the trigger must own closing on pointer leave. */}
                <Tooltip disableHoverableContent>
                  <TooltipTrigger asChild>{navItem}</TooltipTrigger>
                  {!expanded && (
                    <TooltipContent side="right">{item.name}</TooltipContent>
                  )}
                </Tooltip>
                {item.to === '/home' && (
                  <SidebarHistory expanded={expanded} onNavigate={onNavigate} />
                )}
              </div>
            )
          })}
        </nav>
      </div>
    </TooltipProvider>
  )
}
