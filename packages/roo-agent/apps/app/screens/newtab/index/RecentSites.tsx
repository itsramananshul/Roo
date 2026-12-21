import type { FC } from 'react'
import { LogoImage } from '@/components/elements/LogoImage'
import { localFaviconUrl } from '@/lib/getFavicons'
import { useRecentSites } from './recent-sites.hooks'

export const RecentSites: FC = () => {
  const recentSites = useRecentSites()

  if (!recentSites.length) return null

  return (
    <section className="roo-glass min-w-0 flex-[1.3] rounded-[24px] p-[18px]">
      <h2 className="mb-3.5 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-[0.11em]">
        Recent sites
      </h2>
      <div className="grid grid-cols-3 gap-3">
        {recentSites.map((site) => {
          const icon = site.url ? localFaviconUrl(site.url, 28) : undefined
          return (
            <a
              key={site.url}
              href={site.url}
              className="group flex min-w-0 items-center gap-2.5 rounded-xl text-[13.5px] text-foreground/85 transition-colors hover:text-foreground"
            >
              <LogoImage src={icon} size={20} label={site.name} decorative />
              <span className="truncate">{site.name}</span>
            </a>
          )
        })}
      </div>
    </section>
  )
}
