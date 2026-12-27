import type { CachedAction, DemoRecordingRoutes, Playbook } from '@roo/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { invalidateEverywhere } from '@/lib/query/invalidate-everywhere'
import { serverError } from '@/lib/server-error'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

/**
 * Server state for "Record a demonstration": start capturing the user's
 * clicks and typing in one tab, poll the steps while they work, stop, and
 * save the reviewed steps as a playbook. The server's /demo-recording routes
 * own the capture (see apps/server/src/api/routes/demo-recording.ts).
 */
export const DEMO_RECORDING_QUERY_KEYS = {
  active: (baseUrl: string) => ['demo-recording', baseUrl, 'active'] as const,
  recording: (baseUrl: string, recordingId: string) =>
    ['demo-recording', baseUrl, recordingId] as const,
}

const PLAYBOOKS_QUERY_KEY = (baseUrl: string) => ['playbooks', baseUrl] as const

/** How often the playbooks page refreshes the step list while recording. */
const POLL_MS = 1_000

export interface DemoStep {
  label: string
  action: CachedAction
}

export interface ActiveDemoRecording {
  recordingId: string
  tabId: number
  startedAt: number
  startUrl: string
  steps: DemoStep[]
}

function client(baseUrl: string) {
  return hc<DemoRecordingRoutes>(`${baseUrl}/demo-recording`)
}

/** Web tabs the user can record in, most recently used first. */
export async function listRecordableTabs(): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({})
  return tabs
    .filter((tab) => tab.id !== undefined && /^https?:/i.test(tab.url ?? ''))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
}

export function useStartDemoRecording() {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (tabId: number) => {
      if (!baseUrl) throw new Error('The agent server is not available yet.')
      const response = await client(baseUrl).start.$post({ json: { tabId } })
      if (!response.ok) throw await serverError(response)
      const body = (await response.json()) as {
        recordingId: string
        startUrl: string
      }
      // Bring the recorded tab forward so the user can start right away.
      await chrome.tabs.update(tabId, { active: true }).catch(() => undefined)
      return body
    },
    onSuccess: () => {
      if (!baseUrl) return
      void queryClient.invalidateQueries({
        queryKey: DEMO_RECORDING_QUERY_KEYS.active(baseUrl),
      })
    },
  })
}

/** The recording still running on the server, if this page was reopened. */
export function useActiveDemoRecording() {
  const { baseUrl } = useAgentServerUrl()
  return useQuery({
    queryKey: DEMO_RECORDING_QUERY_KEYS.active(baseUrl as string),
    queryFn: async () => {
      const response = await client(baseUrl as string).active.$get()
      if (!response.ok) throw await serverError(response)
      return (await response.json()) as ActiveDemoRecording | null
    },
    enabled: Boolean(baseUrl),
    // Recorded page and typed text stays in the server's memory, not on disk.
    meta: { persist: false },
  })
}

/** Live steps of a running recording. */
export function useDemoRecordingSteps(recordingId: string | null) {
  const { baseUrl } = useAgentServerUrl()
  return useQuery({
    queryKey: DEMO_RECORDING_QUERY_KEYS.recording(
      baseUrl as string,
      recordingId ?? '',
    ),
    queryFn: async () => {
      const response = await client(baseUrl as string)[':recordingId'].$get({
        param: { recordingId: recordingId as string },
      })
      if (!response.ok) throw await serverError(response)
      return ((await response.json()) as { steps: DemoStep[] }).steps
    },
    enabled: Boolean(baseUrl && recordingId),
    refetchInterval: POLL_MS,
    meta: { persist: false },
  })
}

export function useStopDemoRecording() {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (recordingId: string) => {
      if (!baseUrl) throw new Error('The agent server is not available yet.')
      const response = await client(baseUrl)[':recordingId'].stop.$post({
        param: { recordingId },
      })
      if (!response.ok) throw await serverError(response)
      return (await response.json()) as { startUrl: string; steps: DemoStep[] }
    },
    onSuccess: () => {
      if (!baseUrl) return
      queryClient.setQueryData(DEMO_RECORDING_QUERY_KEYS.active(baseUrl), null)
    },
    onSettled: () => {
      if (!baseUrl) return
      void queryClient.invalidateQueries({
        queryKey: DEMO_RECORDING_QUERY_KEYS.active(baseUrl),
      })
    },
  })
}

export function useSaveDemonstration() {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      name: string
      description?: string
      steps: DemoStep[]
    }) => {
      if (!baseUrl) throw new Error('The agent server is not available yet.')
      const response = await client(baseUrl).save.$post({ json: input })
      if (!response.ok) throw await serverError(response)
      return (await response.json()) as Playbook
    },
    onSuccess: () => {
      if (!baseUrl) return
      void invalidateEverywhere(queryClient, [PLAYBOOKS_QUERY_KEY(baseUrl)])
    },
  })
}
