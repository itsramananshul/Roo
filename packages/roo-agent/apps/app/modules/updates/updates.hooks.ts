import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { updateNoticeStorage } from '@/lib/updates/update-notice-storage'
import {
  fetchUpdateStatus,
  installFailedSince,
  noticeFromStatus,
  RunningDownloadsError,
  startUpdateDownload,
  startUpdateInstall,
  type UpdateNotice,
  type UpdateStatus,
} from '@/lib/updates/updates'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

const UPDATE_QUERY_KEYS = {
  status: (baseUrl: string) => ['update-status', baseUrl] as const,
}

/** Poll this quickly only while a download is running, to drive the progress bar. */
const DOWNLOAD_POLL_MS = 750
/** While an install is being prepared, to notice when it fails. */
const INSTALL_POLL_MS = 2000

async function loadStatus(baseUrl: string, refresh: boolean) {
  const status = await fetchUpdateStatus(baseUrl, { refresh })
  const notice = noticeFromStatus(status)
  if (notice !== undefined) await updateNoticeStorage.setValue(notice)
  return status
}

/** Update status plus the check, download and install actions for the settings page. */
export function useUpdates() {
  const {
    baseUrl,
    isLoading: urlLoading,
    error: urlError,
  } = useAgentServerUrl()
  const queryClient = useQueryClient()
  const key = UPDATE_QUERY_KEYS.status(baseUrl as string)

  const install = useMutation({
    mutationFn: async (
      options: { force?: boolean; stopDownloads?: boolean } = {},
    ) => {
      if (!options.stopDownloads) {
        const running = await chrome.downloads.search({
          state: 'in_progress',
          paused: false,
        })
        if (running.length > 0) throw new RunningDownloadsError(running.length)
      }
      return startUpdateInstall(baseUrl as string, options)
    },
  })

  const installing = (status: UpdateStatus | undefined) =>
    install.isSuccess && !installFailedSince(status, install.submittedAt)

  const statusQuery = useQuery({
    queryKey: key,
    queryFn: () => loadStatus(baseUrl as string, false),
    enabled: Boolean(baseUrl),
    refetchInterval: (query) => {
      const status = query.state.data
      if (status?.download.phase === 'downloading') return DOWNLOAD_POLL_MS
      return installing(status) ? INSTALL_POLL_MS : false
    },
  })

  const check = useMutation({
    mutationFn: async () => {
      if (!baseUrl) throw new Error("Roo's local server is not available")
      return loadStatus(baseUrl, true)
    },
    onSuccess: (status) => queryClient.setQueryData(key, status),
  })

  const download = useMutation({
    mutationFn: () => startUpdateDownload(baseUrl as string),
    onSuccess: (status) => queryClient.setQueryData(key, status),
  })

  return {
    status: statusQuery.data as UpdateStatus | undefined,
    isLoading: urlLoading || statusQuery.isLoading,
    error: urlError ?? statusQuery.error,
    check,
    download,
    install,
    installing: installing(statusQuery.data),
  }
}

/** The background check's last finding, kept live for the header badge. */
export function useUpdateNotice(): UpdateNotice | null {
  const [notice, setNotice] = useState<UpdateNotice | null>(null)
  useEffect(() => {
    let cancelled = false
    void updateNoticeStorage.getValue().then((value) => {
      if (!cancelled) setNotice(value)
    })
    const unwatch = updateNoticeStorage.watch((value) => setNotice(value))
    return () => {
      cancelled = true
      unwatch()
    }
  }, [])
  return notice
}
