import { ArrowUpCircle } from 'lucide-react'
import type { FC } from 'react'
import {
  noticeForRunningVersion,
  runningExtensionVersion,
} from '@/lib/updates/updates'
import { useUpdateNotice } from '@/modules/updates/updates.hooks'

/**
 * A small "Update" pill for the side panel header, shown only when the
 * background check found a newer release. Opens the Updates settings page,
 * where the release notes and the install button live.
 */
export const UpdateAvailableBadge: FC = () => {
  const notice = noticeForRunningVersion(
    useUpdateNotice(),
    runningExtensionVersion(),
  )
  if (!notice) return null

  return (
    <a
      href="/app.html#/settings/updates"
      target="_blank"
      rel="noopener noreferrer"
      data-update-badge
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--accent-orange)]/40 bg-[var(--accent-orange)]/10 px-2 py-0.5 font-medium text-[11px] text-foreground transition-colors hover:bg-[var(--accent-orange)]/20 max-[280px]:px-1"
      title={`Roo ${notice.latest} is available`}
    >
      <ArrowUpCircle className="h-3 w-3 text-[var(--accent-orange)]" />
      <span className="max-[280px]:sr-only">Update</span>
    </a>
  )
}
