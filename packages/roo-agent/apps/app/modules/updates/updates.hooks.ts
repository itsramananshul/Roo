import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { updateNoticeStorage } from '@/lib/updates/update-notice-storage'
import {
  fetchUpdateStatus,
  installFailedSince,
  noticeForRunningVersion,
  noticeFromStatus,
  runningExtensionVersion,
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
  const previous = await updateNoticeStorage.getValue().catch(() => null)
  const notice = noticeFromStatus(status, previous)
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

  const startedResult = useRef<
    UpdateStatus['install']['lastResult'] | undefined
  >(undefined)
  const install = useMutation({
    mutationFn: (options: { force?: boolean; stopDownloads?: boolean } = {}) =>
      startUpdateInstall(baseUrl as string, options),
    onMutate: () => {
      startedResult.current =
        queryClient.getQueryData<UpdateStatus>(key)?.install.lastResult ?? null
    },
    onError: () => {
      // The server may have marked the download failed on disk; show that
      // state instead of the stale "ready" one that keeps calling install.
      void queryClient.invalidateQueries({ queryKey: key })
    },
  })

  const installing = (status: UpdateStatus | undefined) =>
    install.isSuccess &&
    !installFailedSince(status, install.submittedAt, startedResult.current)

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
    const running = runningExtensionVersion()
    void updateNoticeStorage.getValue().then((value) => {
      if (!cancelled) setNotice(noticeForRunningVersion(value, running))
    })
    const unwatch = updateNoticeStorage.watch((value) =>
      setNotice(noticeForRunningVersion(value, running)),
    )
    return () => {
      cancelled = true
      unwatch()
    }
  }, [])
  return noticeForRunningVersion(notice, runningExtensionVersion())
}
