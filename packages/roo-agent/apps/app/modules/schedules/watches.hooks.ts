import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  checkPageWatchNow,
  createPageWatch,
  deletePageWatch,
  listPageWatchChecks,
  listPageWatches,
  type NewPageWatch,
  updatePageWatch,
} from './watches.api'

/** Query keys for page watches; invalidate through these, never literals. */
export const PAGE_WATCH_QUERY_KEYS = {
  all: ['page-watches'] as const,
  list: ['page-watches', 'list'] as const,
  checks: (watchId: string) => ['page-watches', 'checks', watchId] as const,
}

/** Server-side checks land without any client action, so poll gently. */
const REFRESH_MS = 60_000

export function usePageWatches() {
  return useQuery({
    queryKey: PAGE_WATCH_QUERY_KEYS.list,
    queryFn: listPageWatches,
    refetchInterval: REFRESH_MS,
  })
}

export function usePageWatchChecks(watchId: string, enabled: boolean) {
  return useQuery({
    queryKey: PAGE_WATCH_QUERY_KEYS.checks(watchId),
    queryFn: () => listPageWatchChecks(watchId),
    enabled,
    refetchInterval: enabled ? REFRESH_MS : false,
  })
}

export function usePageWatchMutations() {
  const queryClient = useQueryClient()
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: PAGE_WATCH_QUERY_KEYS.all })

  const create = useMutation({
    mutationFn: (input: NewPageWatch) => createPageWatch(input),
    onSuccess: invalidate,
  })
  const update = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<NewPageWatch> }) =>
      updatePageWatch(id, patch),
    onSuccess: invalidate,
  })
  const remove = useMutation({
    mutationFn: (id: string) => deletePageWatch(id),
    onSuccess: invalidate,
  })
  const checkNow = useMutation({
    mutationFn: (id: string) => checkPageWatchNow(id),
    onSuccess: invalidate,
  })

  return { create, update, remove, checkNow }
}
