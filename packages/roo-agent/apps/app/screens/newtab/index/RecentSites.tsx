import { Globe } from 'lucide-react'
import { type FC, useState } from 'react'
import { localFaviconUrl } from '@/lib/getFavicons'
import { useRecentSites } from './recent-sites.hooks'

const RecentSiteIcon: FC<{ src: string; alt: string }> = ({ src, alt }) => {
  const [failed, setFailed] = useState(false)

  if (failed) {
    return <Globe className="h-5 w-5 text-foreground" />
  }

  return (
    <img
      src={src}
      alt={alt}
      className="h-5 w-5 object-contain"
      onError={() => {
        setFailed(true)
      }}
      onLoad={(e) => {
        const img = e.currentTarget
        if (img.naturalWidth === 0 || img.naturalHeight === 0) {
          setFailed(true)
        }
      }}
    />
  )
}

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
              <span className="flex size-[34px] shrink-0 items-center justify-center rounded-[11px] bg-white shadow-sm ring-1 ring-black/5 transition-transform group-hover:scale-105 dark:bg-white/10 dark:ring-white/10">
                {icon ? (
                  <RecentSiteIcon src={icon} alt={site.name} />
                ) : (
                  <Globe className="h-5 w-5 text-foreground" />
                )}
              </span>
              <span className="truncate">{site.name}</span>
            </a>
          )
        })}
      </div>
    </section>
  )
}
