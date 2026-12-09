import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  addTotpKey,
  deleteSavedSession,
  deleteTotpKey,
  getSavedSessions,
  getTotpSettings,
  type SavedSession,
  setTotpEnabled,
  type TotpSettings,
} from './secrets.api'

/** Query keys for /secrets; invalidate through these, never literals. */
export const SECRETS_QUERY_KEYS = {
  totp: ['secrets', 'totp'] as const,
  sessions: ['secrets', 'storage-states'] as const,
}

export function useTotpSettings() {
  return useQuery({
    queryKey: SECRETS_QUERY_KEYS.totp,
    queryFn: getTotpSettings,
  })
}

export function useSavedSessions() {
  return useQuery({
    queryKey: SECRETS_QUERY_KEYS.sessions,
    queryFn: getSavedSessions,
  })
}

export function useSecretsMutations() {
  const queryClient = useQueryClient()
  const acceptTotp = (settings: TotpSettings) =>
    queryClient.setQueryData(SECRETS_QUERY_KEYS.totp, settings)
  const acceptSessions = (sessions: SavedSession[]) =>
    queryClient.setQueryData(SECRETS_QUERY_KEYS.sessions, sessions)

  return {
    setEnabled: useMutation({
      mutationFn: setTotpEnabled,
      onSuccess: acceptTotp,
    }),
    addKey: useMutation({ mutationFn: addTotpKey, onSuccess: acceptTotp }),
    deleteKey: useMutation({
      mutationFn: deleteTotpKey,
      onSuccess: acceptTotp,
    }),
    deleteSession: useMutation({
      mutationFn: deleteSavedSession,
      onSuccess: acceptSessions,
    }),
  }
}
