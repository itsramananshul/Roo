import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { updateNoticeStorage } from '@/lib/updates/update-notice-storage'
import {
  fetchUpdateStatus,
  noticeFromStatus,
  startUpdateDownload,
  startUpdateInstall,
  type UpdateNotice,
  type UpdateStatus,
} from '@/lib/updates/updates'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

const UPDATE_QUERY_KEYS = {
  status: (baseUrl: string) => ['update-status', baseUrl] as const,
}

/** Poll quickly only while a download is running, to drive the progress bar. */
const DOWNLOAD_POLL_MS = 750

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

  const statusQuery = useQuery({
    queryKey: key,
    queryFn: () => loadStatus(baseUrl as string, false),
    enabled: Boolean(baseUrl),
    refetchInterval: (query) =>
      query.state.data?.download.phase === 'downloading'
        ? DOWNLOAD_POLL_MS
        : false,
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

  const install = useMutation({
    mutationFn: (options: { force?: boolean } = {}) =>
      startUpdateInstall(baseUrl as string, options),
  })

  return {
    status: statusQuery.data as UpdateStatus | undefined,
    isLoading: urlLoading || statusQuery.isLoading,
    error: urlError ?? statusQuery.error,
    check,
    download,
    install,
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
