/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, CircleAlert, Loader2, Square, Users } from 'lucide-react'
import { useParams } from 'react-router'
import { MessageResponse } from '@/components/ai-elements/message'
import { Page } from '@/components/layout/Page'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  type AgentRecord,
  agentsApi,
  type TaskStatus,
} from '@/modules/assistant/agents.client'

function statusLabel(status: TaskStatus): string {
  switch (status) {
    case 'planning':
      return 'Planning'
    case 'running':
      return 'Agents running'
    case 'synthesizing':
      return 'Combining findings'
    case 'completed':
      return 'Complete'
    case 'failed':
      return 'Failed'
    default:
      return status
  }
}

function AgentCard({ agent }: { agent: AgentRecord }) {
  const queryClient = useQueryClient()
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(
    agent.status,
  )
  const last = agent.activity[agent.activity.length - 1]
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
      <div className="flex items-start gap-2">
        <Users aria-hidden className="mt-0.5 size-4 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold text-[14px] text-cyanotype-ink">
            {agent.name}
          </p>
          <p className="truncate text-[11px] text-ink-2">
            {agent.modelId ?? 'model pending'}
          </p>
        </div>
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]',
            agent.status === 'completed' &&
              'bg-emerald-500/10 text-emerald-700',
            agent.status === 'running' && 'bg-primary/10 text-primary',
            agent.status === 'queued' && 'bg-muted text-ink-2',
            (agent.status === 'failed' ||
              agent.status === 'cancelled' ||
              agent.status === 'interrupted') &&
              'bg-destructive/10 text-destructive',
          )}
        >
          {agent.status === 'running' ? (
            <Loader2 aria-hidden className="size-3 animate-spin" />
          ) : agent.status === 'completed' ? (
            <Check aria-hidden className="size-3" />
          ) : agent.status === 'failed' ? (
            <CircleAlert aria-hidden className="size-3" />
          ) : null}
          {agent.status}
        </span>
      </div>
      <p className="text-[12px] text-ink-2">{agent.task}</p>
      {last ? (
        <p className="truncate font-mono text-[11px] text-ink-2">
          {last.detail}
        </p>
      ) : null}
      {agent.error ? (
        <p className="text-destructive text-xs">{agent.error}</p>
      ) : null}
      {agent.result ? (
        <details className="rounded-md bg-muted/40 p-2">
          <summary className="cursor-pointer text-[11px] text-ink-2">
            Result
          </summary>
          <div className="mt-2 max-h-64 overflow-auto text-xs">
            <MessageResponse>{agent.result}</MessageResponse>
          </div>
        </details>
      ) : null}
      {!terminal ? (
        <Button
          variant="outline"
          size="xs"
          className="w-fit"
          onClick={async () => {
            await agentsApi.cancelAgent(agent.id)
            await queryClient.invalidateQueries({
              queryKey: ['assistant', 'task'],
            })
          }}
        >
          <Square aria-hidden className="size-3" />
          Cancel
        </Button>
      ) : null}
    </div>
  )
}

export function TaskRun() {
  const { taskId } = useParams<{ taskId: string }>()
  const task = useQuery({
    queryKey: ['assistant', 'task', taskId],
    queryFn: () => agentsApi.task(taskId as string),
    enabled: Boolean(taskId),
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'completed' || status === 'failed' ? 5000 : 1500
    },
  })
  const agents = useQuery({
    queryKey: ['assistant', 'task', taskId, 'agents'],
    queryFn: () => agentsApi.taskAgents(taskId as string),
    enabled: Boolean(taskId),
    refetchInterval: task.data?.status === 'completed' ? 5000 : 1500,
  })

  const running = task.data
    ? !['completed', 'failed'].includes(task.data.status)
    : true

  return (
    <Page>
      <PageHeader
        title={running ? 'Agents at work' : 'Research result'}
        lede={task.data?.prompt}
        back={{ to: '/assistant', label: 'Assistant' }}
        eyebrow={
          <span className="inline-flex items-center gap-2 text-[12px] text-ink-2">
            {running ? (
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
            ) : (
              <Check aria-hidden className="size-3.5" />
            )}
            {task.data ? statusLabel(task.data.status) : 'Starting'}
            {task.data?.agentIds.length
              ? ` · ${task.data.agentIds.length} agents`
              : ''}
          </span>
        }
      />

      {task.isError ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm">
          {task.error instanceof Error
            ? task.error.message
            : 'Task unavailable.'}
        </div>
      ) : null}

      {task.data?.error ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm">
          {task.data.error}
        </div>
      ) : null}

      <div className="grid gap-3 md:grid-cols-2">
        {(agents.data ?? []).map((agent) => (
          <AgentCard key={agent.id} agent={agent} />
        ))}
      </div>

      {task.data?.result ? (
        <section className="flex flex-col gap-2">
          <h2 className="font-bold text-[17px] text-cyanotype-ink">
            Combined answer
          </h2>
          <div className="rounded-lg border border-border bg-card p-5 text-sm">
            <MessageResponse>{task.data.result}</MessageResponse>
          </div>
        </section>
      ) : null}
    </Page>
  )
}
