import type { FC } from 'react'
import Gmail from '@/assets/mcp-icons/gmail.svg'
import Calendar from '@/assets/mcp-icons/google_calendar.svg'
import { localFaviconUrl } from '@/lib/getFavicons'
import { LogoImage } from './LogoImage'

const workspaceProductIcon = (page: string) => {
  const url = URL.parse(page)
  if (url?.origin !== 'https://workspace.google.com') return undefined
  const route = url.pathname.replace(/\/$/, '')
  if (route.endsWith('/gmail')) return Gmail
  if (route.endsWith('/products/calendar')) return Calendar
  return undefined
}

export const TabFavicon: FC<{
  tab: chrome.tabs.Tab
  size?: number
}> = ({ tab, size = 14 }) => {
  const pageUrl = tab.url
  const src = pageUrl
    ? (workspaceProductIcon(pageUrl) ??
      (tab.favIconUrl ? localFaviconUrl(pageUrl, 32) : undefined))
    : undefined
  return (
    <LogoImage
      decorative
      src={src}
      label={tab.title || pageUrl || 'Tab'}
      size={size}
      className="text-muted-foreground"
    />
  )
}
