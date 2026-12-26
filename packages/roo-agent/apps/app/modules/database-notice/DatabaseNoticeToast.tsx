import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FC, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { invalidateEverywhere } from '@/lib/query/invalidate-everywhere'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import {
  describeDatabaseNotice,
  dismissDatabaseNotice,
  fetchDatabaseNotice,
} from './database-notice'

const DATABASE_NOTICE_QUERY_KEYS = {
  notice: (baseUrl: string) => ['database-notice', baseUrl] as const,
}

/**
 * Tells the user that their database was damaged and replaced. The message
 * stays until it is closed, in whichever Roo page that happens; the server
 * then forgets it, so it is told once.
 */
export const DatabaseNoticeToast: FC = () => {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  const queryKey = DATABASE_NOTICE_QUERY_KEYS.notice(baseUrl as string)
  const { data, dataUpdatedAt } = useQuery({
    queryKey,
    queryFn: () => fetchDatabaseNotice(baseUrl as string),
    enabled: Boolean(baseUrl),
    refetchOnWindowFocus: true,
  })
  // Answers are cached on disk; an old one may have been closed since. Until
  // the server answered this page, the notice is unknown, not gone.
  const [openedAt] = useState(Date.now)
  const notice = dataUpdatedAt >= openedAt ? data : undefined
  const shownToast = useRef<string | null>(null)
  const { mutate: dismiss } = useMutation({
    mutationFn: (id: string) => dismissDatabaseNotice(baseUrl as string, id),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKey, next)
      return invalidateEverywhere(queryClient, [queryKey])
    },
  })

  useEffect(() => {
    if (notice === undefined) return
    // Each notice has a toast of its own, and only a shown one is dismissed:
    // sonner dismisses a frame or two late, and would take a toast with the
    // same id that appeared meanwhile and report it as closed by the user.
    const toastId = notice && `database-notice-${notice.id}`
    if (shownToast.current && shownToast.current !== toastId) {
      toast.dismiss(shownToast.current)
    }
    shownToast.current = toastId
    if (!notice || !toastId) return
    toast.warning("Roo's saved data was damaged", {
      id: toastId,
      duration: Number.POSITIVE_INFINITY,
      onDismiss: () => dismiss(notice.id),
      description: (
        <>
          <p>{describeDatabaseNotice(notice)}</p>
          <p className="mt-1">The old file is kept here:</p>
          <p className="select-text break-all">{notice.keptFile}</p>
        </>
      ),
    })
  }, [notice, dismiss])

  return null
}
