import { Circle, Lock, Square, Trash2 } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { logError } from '@/lib/log-error'
import {
  type DemoStep,
  listRecordableTabs,
  useActiveDemoRecording,
  useDemoRecordingSteps,
  useSaveDemonstration,
  useStartDemoRecording,
  useStopDemoRecording,
} from '@/modules/playbooks/demo-recording.hooks'

/** Steps whose typed value the user may change during review. */
const VALUE_KINDS = new Set(['fill', 'type', 'select'])

type Phase =
  | { kind: 'idle' }
  | { kind: 'picking'; tabs: chrome.tabs.Tab[]; tabId?: number }
  | { kind: 'recording'; recordingId: string; title: string }
  | { kind: 'review'; steps: DemoStep[]; name: string; description: string }

/** A label generated from the action quotes its value; keep it in step. */
function relabel(step: DemoStep, value: string): DemoStep {
  const previous = step.action.value ?? ''
  const quoted = `"${previous}"`
  return {
    label: step.label.includes(quoted)
      ? step.label.replace(quoted, `"${value}"`)
      : step.label,
    action: { ...step.action, value },
  }
}

function suggestedName(steps: readonly DemoStep[]): string {
  const start = steps.find((step) => step.action.kind === 'navigate')?.action
    .url
  try {
    return start ? `Recorded on ${new URL(start).hostname}` : 'Recorded task'
  } catch {
    return 'Recorded task'
  }
}

/**
 * "Record": the user does a task once in a tab while Roo watches, then
 * reviews the captured steps (relabel, change typed values, drop steps) and
 * saves them as a skill playbook whose first run replays without a model.
 * Passwords and codes are never captured; those steps show as
 * [ask the user] and stay that way.
 *
 * @public
 */
export const RecordDemonstration: FC = () => {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const start = useStartDemoRecording()
  const stop = useStopDemoRecording()
  const save = useSaveDemonstration()
  const live = useDemoRecordingSteps(
    phase.kind === 'recording' ? phase.recordingId : null,
  )
  const active = useActiveDemoRecording()

  // Coming back to the page (or reloading it) while a recording is still
  // running restores its card and Stop button.
  useEffect(() => {
    const running = active.data
    if (
      phase.kind !== 'idle' ||
      !running ||
      active.isFetching ||
      active.isError ||
      !active.isFetchedAfterMount
    ) {
      return
    }
    let cancelled = false
    let fallbackTitle = 'the tab'
    try {
      fallbackTitle = new URL(running.startUrl).hostname || fallbackTitle
    } catch {
      // Keep the generic tab name.
    }
    const restore = (title: string) => {
      if (cancelled) return
      setPhase((current) =>
        current.kind === 'idle'
          ? {
              kind: 'recording',
              recordingId: running.recordingId,
              title,
            }
          : current,
      )
    }
    if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
      chrome.tabs.get(running.tabId).then(
        (tab) => restore(tab.title || fallbackTitle),
        () => restore(fallbackTitle),
      )
    } else {
      restore(fallbackTitle)
    }
    return () => {
      cancelled = true
    }
  }, [
    active.data,
    active.isFetching,
    active.isError,
    active.isFetchedAfterMount,
    phase.kind,
  ])

  const openPicker = async () => {
    try {
      const tabs = await listRecordableTabs()
      setPhase({ kind: 'picking', tabs, tabId: tabs[0]?.id })
    } catch (error) {
      logError(error)
    }
  }

  const begin = (tabId: number, title: string) =>
    start.mutate(tabId, {
      onSuccess: ({ recordingId }) =>
        setPhase({ kind: 'recording', recordingId, title }),
    })

  const finish = (recordingId: string) =>
    stop.mutate(recordingId, {
      onSuccess: ({ steps }) =>
        setPhase({
          kind: 'review',
          steps,
          name: suggestedName(steps),
          description: '',
        }),
    })

  const updateReview = (patch: Partial<Extract<Phase, { kind: 'review' }>>) =>
    setPhase((current) =>
      current.kind === 'review' ? { ...current, ...patch } : current,
    )

  const updateStep = (index: number, step: DemoStep) =>
    setPhase((current) =>
      current.kind === 'review'
        ? {
            ...current,
            steps: current.steps.map((each, i) => (i === index ? step : each)),
          }
        : current,
    )

  return (
    <>
      {phase.kind !== 'recording' && (
        <Button
          variant="outline"
          onClick={() => void openPicker()}
          disabled={start.isPending}
        >
          <Circle className="size-3.5 fill-red-500 text-red-500" />
          Record
        </Button>
      )}

      {phase.kind === 'recording' && (
        <Card className="border-red-500/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <span className="size-2.5 animate-pulse rounded-full bg-red-500" />
              Recording in "{phase.title}"
            </CardTitle>
            <CardDescription>
              Do the task in that tab the way you always do. Roo notes each
              click, choice and what you type (never passwords or codes). Come
              back here and press Stop when you are done.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <ol className="max-h-60 list-decimal space-y-1 overflow-y-auto pl-5 text-sm">
              {(live.data ?? []).map((step, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional
                <li key={index}>{step.label}</li>
              ))}
            </ol>
            {live.error && (
              <p className="text-destructive text-sm">{live.error.message}</p>
            )}
            {stop.error && (
              <p className="text-destructive text-sm">{stop.error.message}</p>
            )}
            <div className="flex gap-2">
              <Button
                onClick={() => finish(phase.recordingId)}
                disabled={stop.isPending}
              >
                <Square className="size-3.5" />
                Stop
              </Button>
              <Button
                variant="ghost"
                onClick={() =>
                  stop.mutate(phase.recordingId, {
                    onSettled: () => setPhase({ kind: 'idle' }),
                  })
                }
              >
                Discard
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Dialog
        open={phase.kind === 'picking'}
        onOpenChange={(open) => {
          if (!open) setPhase({ kind: 'idle' })
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Record a task</DialogTitle>
            <DialogDescription>
              Choose the tab to watch. Roo turns what you do there into a
              playbook you can review before saving.
            </DialogDescription>
          </DialogHeader>
          {phase.kind === 'picking' && phase.tabs.length === 0 && (
            <p className="text-muted-foreground text-sm">
              Open the website you want to record in a tab first.
            </p>
          )}
          {phase.kind === 'picking' && (
            <div className="max-h-72 space-y-1 overflow-y-auto">
              {phase.tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={phase.tabId === tab.id}
                  onClick={() => setPhase({ ...phase, tabId: tab.id })}
                  className={`w-full rounded-md border px-3 py-2 text-left text-sm ${
                    phase.tabId === tab.id
                      ? 'border-primary bg-primary/5'
                      : 'border-transparent hover:bg-muted/50'
                  }`}
                >
                  <p className="truncate font-medium">{tab.title}</p>
                  <p className="truncate text-muted-foreground text-xs">
                    {tab.url}
                  </p>
                </button>
              ))}
            </div>
          )}
          {start.error && (
            <p className="text-destructive text-sm">{start.error.message}</p>
          )}
          <DialogFooter>
            <Button
              disabled={
                phase.kind !== 'picking' ||
                phase.tabId === undefined ||
                start.isPending
              }
              onClick={() => {
                if (phase.kind !== 'picking' || phase.tabId === undefined) {
                  return
                }
                const tab = phase.tabs.find((each) => each.id === phase.tabId)
                begin(phase.tabId, tab?.title ?? 'the tab')
              }}
            >
              <Circle className="size-3.5 fill-current" />
              Start recording
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={phase.kind === 'review'}
        onOpenChange={(open) => {
          if (!open) setPhase({ kind: 'idle' })
        }}
      >
        <DialogContent
          className="sm:max-w-2xl"
          // A stray click beside the dialog must not discard the recorded
          // steps; Discard is the explicit way out.
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Review the recorded steps</DialogTitle>
            <DialogDescription>
              Edit the wording or typed values, remove steps you did by
              accident, then save. The first run replays these exact steps.
            </DialogDescription>
          </DialogHeader>
          {phase.kind === 'review' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="demo-name">Name</Label>
                <Input
                  id="demo-name"
                  value={phase.name}
                  maxLength={120}
                  onChange={(event) =>
                    updateReview({ name: event.target.value })
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="demo-description">Description</Label>
                <Textarea
                  id="demo-description"
                  rows={2}
                  maxLength={500}
                  value={phase.description}
                  onChange={(event) =>
                    updateReview({ description: event.target.value })
                  }
                />
              </div>
              {phase.steps.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  Nothing was recorded. Close this and try again.
                </p>
              ) : (
                <ol className="max-h-[45vh] space-y-2 overflow-y-auto pr-1">
                  {phase.steps.map((step, index) => (
                    <li
                      // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional
                      key={index}
                      className="flex items-start gap-2 rounded-md border p-2"
                    >
                      <span className="mt-2 w-5 shrink-0 text-right text-muted-foreground text-xs">
                        {index + 1}.
                      </span>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <Input
                          aria-label={`Step ${index + 1}`}
                          value={step.label}
                          maxLength={100_000}
                          onChange={(event) =>
                            updateStep(index, {
                              ...step,
                              label: event.target.value,
                            })
                          }
                        />
                        {step.action.secret ? (
                          <Badge
                            variant="outline"
                            className="gap-1 font-normal"
                          >
                            <Lock className="size-3" />
                            Not stored; asked for when it runs
                          </Badge>
                        ) : (
                          VALUE_KINDS.has(step.action.kind) && (
                            <Input
                              aria-label={`Value for step ${index + 1}`}
                              value={step.action.value ?? ''}
                              maxLength={100_000}
                              onChange={(event) =>
                                updateStep(
                                  index,
                                  relabel(step, event.target.value),
                                )
                              }
                            />
                          )
                        )}
                      </div>
                      <Button
                        size="icon"
                        variant="ghost"
                        title="Remove step"
                        onClick={() =>
                          updateReview({
                            steps: phase.steps.filter((_, i) => i !== index),
                          })
                        }
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </li>
                  ))}
                </ol>
              )}
              {save.error && (
                <p className="text-destructive text-sm">{save.error.message}</p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPhase({ kind: 'idle' })}>
              Discard
            </Button>
            <Button
              disabled={
                phase.kind !== 'review' ||
                phase.steps.length === 0 ||
                !phase.name.trim() ||
                save.isPending
              }
              onClick={() => {
                if (phase.kind !== 'review') return
                save.mutate(
                  {
                    name: phase.name.trim(),
                    description: phase.description.trim() || undefined,
                    steps: phase.steps,
                  },
                  { onSuccess: () => setPhase({ kind: 'idle' }) },
                )
              }}
            >
              Save playbook
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
