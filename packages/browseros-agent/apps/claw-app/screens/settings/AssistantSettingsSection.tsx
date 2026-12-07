/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Switch } from '@/components/motion/switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  useAssistantModels,
  useAssistantSettings,
  useSaveAssistantSettings,
} from '@/modules/assistant/assistant.hooks'
import type { AssistantSettings } from '@/modules/assistant/assistant.types'
import type { RemoteStatus } from '@/modules/assistant/remote.hooks'
import { remoteApi } from '@/modules/assistant/remote.hooks'
import { SettingRow, SettingsSection } from './settings.components'

export function AssistantSettingsSection() {
  const settings = useAssistantSettings()
  const models = useAssistantModels()
  const save = useSaveAssistantSettings()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<AssistantSettings | null>(null)
  const [remote, setRemote] = useState<RemoteStatus | null>(null)
  const [remoteError, setRemoteError] = useState<string | null>(null)

  useEffect(() => {
    remoteApi
      .status()
      .then(setRemote)
      .catch(() => {})
  }, [])

  const refreshRemote = async () => {
    try {
      setRemote(await remoteApi.status())
      setRemoteError(null)
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    if (settings.data) setDraft(settings.data)
  }, [settings.data])

  if (!draft) return null

  const persist = (next: AssistantSettings) => {
    setDraft(next)
    save.mutate(next, {
      onSuccess: (saved) =>
        queryClient.setQueryData(['assistant', 'settings'], saved),
    })
  }

  // Show the whole discovered catalog; free-only blocks paid choices in the
  // select instead of hiding them.
  const visibleModels = models.data ?? []

  return (
    <SettingsSection title="Assistant">
      <SettingRow
        id="assistant-free-only"
        title="Free-only mode"
        description="Only zero-cost or local models may run, including background calls for titles and summaries. Paid models remain visible but are blocked instead of being silently upgraded."
        control={
          <Switch
            checked={draft.freeOnly}
            ariaLabel="Free-only mode"
            ariaDescribedBy="assistant-free-only-description"
            onCheckedChange={(checked) => {
              if (
                !checked &&
                !window.confirm(
                  'Turn off free-only mode? The assistant may then use paid models you have configured, which can cost money.',
                )
              ) {
                return
              }
              persist({ ...draft, freeOnly: checked })
            }}
          />
        }
      />

      <SettingRow
        id="assistant-default-model"
        title="Default model"
        description={
          draft.freeOnly
            ? 'Paid models stay listed but are blocked while free-only mode is on.'
            : 'Used for new conversations. A conversation can switch models later.'
        }
        control={
          <select
            aria-label="Default model"
            value={
              draft.defaultModel
                ? `${draft.defaultModel.providerID}/${draft.defaultModel.id}`
                : ''
            }
            onChange={(event) => {
              const value = event.target.value
              if (!value) {
                persist({ ...draft, defaultModel: undefined })
                return
              }
              const found = visibleModels.find(
                (model) => `${model.providerId}/${model.id}` === value,
              )
              persist({
                ...draft,
                defaultModel: found
                  ? { id: found.id, providerID: found.providerId }
                  : undefined,
              })
            }}
            className="h-9 max-w-[240px] rounded-md border border-border bg-background px-2 text-sm"
          >
            <option value="">Automatic</option>
            {visibleModels.map((model) => (
              <option
                key={`${model.providerId}/${model.id}`}
                value={`${model.providerId}/${model.id}`}
                disabled={draft.freeOnly && !(model.free || model.local)}
              >
                {model.name || model.id}
                {model.local
                  ? ' · local'
                  : model.free
                    ? ' · free'
                    : model.costInput != null
                      ? ` · $${model.costInput}/M`
                      : ''}
                {draft.freeOnly && !(model.free || model.local)
                  ? ' · blocked by free-only'
                  : ''}
              </option>
            ))}
          </select>
        }
      />

      <SettingRow
        id="assistant-concurrency"
        title="Maximum concurrent agents"
        description="How many browser agents may run at the same time. A conservative limit keeps browsing responsive."
        control={
          <Input
            aria-label="Maximum concurrent agents"
            type="number"
            min={1}
            max={16}
            value={draft.maxConcurrentAgents}
            onChange={(event) =>
              setDraft({
                ...draft,
                maxConcurrentAgents: Number(event.target.value) || 1,
              })
            }
            onBlur={() => persist(draft)}
            className="h-9 w-24"
          />
        }
      />

      <SettingRow
        id="assistant-task-limit"
        title="Maximum agents per task"
        description="A hard ceiling on how many agents one request can spawn. Agents cannot spawn further agents."
        control={
          <Input
            aria-label="Maximum agents per task"
            type="number"
            min={1}
            max={32}
            value={draft.maxAgentsPerTask}
            onChange={(event) =>
              setDraft({
                ...draft,
                maxAgentsPerTask: Number(event.target.value) || 1,
              })
            }
            onBlur={() => persist(draft)}
            className="h-9 w-24"
          />
        }
      />

      <SettingRow
        id="assistant-budget"
        title="Task budget"
        description="Stop a task when its estimated model spend reaches this many US dollars. Zero disables the limit."
        control={
          <Input
            aria-label="Task budget in US dollars"
            type="number"
            min={0}
            step="0.01"
            value={draft.taskBudgetUsd}
            onChange={(event) =>
              setDraft({
                ...draft,
                taskBudgetUsd: Number(event.target.value) || 0,
              })
            }
            onBlur={() => persist(draft)}
            className="h-9 w-28"
          />
        }
      />

      <SettingRow
        id="assistant-remote"
        title="Remote phone access"
        description="Serve the assistant to paired devices on your local network. Raw OpenCode, MCP and CDP ports are never exposed. Takes effect after restarting BrowserOS."
        control={
          <Switch
            checked={draft.remoteEnabled}
            ariaLabel="Remote phone access"
            ariaDescribedBy="assistant-remote-description"
            onCheckedChange={(checked) => {
              if (
                checked &&
                !window.confirm(
                  'Enable phone access? Any device on your local network that has the pairing code can control the assistant until you revoke it.',
                )
              ) {
                return
              }
              persist({ ...draft, remoteEnabled: checked })
            }}
          />
        }
      >
        {draft.remoteEnabled ? (
          <div className="flex flex-col gap-2">
            {!remote?.enabled ? (
              <p className="text-ink-2 text-xs">
                Remote access is enabled in settings but the gateway is not
                running yet. Restart BrowserOS to start it.
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    const code = await remoteApi.pairingCode()
                    setRemote((current) =>
                      current
                        ? {
                            ...current,
                            pairingCode: code.code,
                            pairingExpiresAt: code.expiresAt,
                          }
                        : current,
                    )
                    setRemoteError(null)
                  } catch (err) {
                    setRemoteError(
                      err instanceof Error ? err.message : String(err),
                    )
                  }
                }}
              >
                Generate pairing code
              </Button>
              {remote?.urls?.[0] ? (
                <span className="font-mono text-xs">{remote.urls[0]}</span>
              ) : null}
            </div>
            {remote?.pairingCode ? (
              <p className="font-mono font-semibold text-2xl tracking-[0.2em]">
                {remote.pairingCode}
              </p>
            ) : null}
            {remote?.devices?.length ? (
              <div className="flex flex-col gap-1">
                {remote.devices.map((device) => (
                  <div
                    key={device.id}
                    className="flex items-center gap-2 text-xs"
                  >
                    <span className="flex-1">{device.name}</span>
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={async () => {
                        await remoteApi.revoke(device.id)
                        await refreshRemote()
                      }}
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-ink-2 text-xs">No paired devices.</p>
            )}
            {remoteError ? (
              <p className="text-destructive text-xs">{remoteError}</p>
            ) : null}
          </div>
        ) : null}
      </SettingRow>

      {save.isError ? (
        <p className="px-5 py-3 text-destructive text-sm">
          {save.error instanceof Error
            ? save.error.message
            : 'Could not save assistant settings.'}
        </p>
      ) : null}
      {save.isPending ? (
        <p className="px-5 py-3 text-ink-2 text-xs">Saving…</p>
      ) : null}
    </SettingsSection>
  )
}
