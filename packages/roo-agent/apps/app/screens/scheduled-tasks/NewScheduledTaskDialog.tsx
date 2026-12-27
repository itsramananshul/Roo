import { zodResolver } from '@hookform/resolvers/zod'
import { ChevronDown, Loader2, Sparkles, Undo2 } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import {
  ChatProviderSelector,
  ProviderOptionIcon,
} from '@/components/chat/ChatProviderSelector'
import type { Provider } from '@/components/chat/chatComponentTypes'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { logError } from '@/lib/log-error'
import { refinePrompt } from '@/lib/schedules/refine-prompt'
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_NOTIFY_ON_FAILURE,
} from '@/lib/schedules/retry'
import { failureReason } from '@/lib/server-error'
import { useAcpAgents } from '@/modules/agents/agents.hooks'
import { toProviderOption } from '@/modules/chat/chat-session-request'
import { buildSidepanelChatTargets } from '@/modules/chat/sidepanel-chat-targets'
import { useLlmProviders } from '@/modules/llm-providers/llm-providers.hooks'
import {
  jobNeedsTarget,
  refineProviderId,
  shownJobTarget,
} from '@/modules/schedules/job-target'
import {
  type ScheduledTaskFormValues,
  scheduledTaskFormSchema,
} from './scheduled-task-form'
import type { ScheduledJob } from './types'

export interface NewScheduledTaskDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialValues?: ScheduledJob | null
  onSave: (
    data: Omit<ScheduledJob, 'id' | 'createdAt' | 'updatedAt'>,
  ) => void | Promise<void>
}

export const NewScheduledTaskDialog: FC<NewScheduledTaskDialogProps> = ({
  open,
  onOpenChange,
  initialValues,
  onSave,
}) => {
  // A suggested task arrives filled in but without an id: it does not exist yet.
  const isEditing = !!initialValues?.id
  const {
    providers,
    storedDefaultTargetId,
    isLoading: providersLoading,
    isUnavailable: providersUnavailable,
  } = useLlmProviders()
  const { agents, settled: agentsLoaded } = useAcpAgents()
  // A scheduled job can target a coding agent as readily as an llm provider
  // now that both are rows of one table, so the picker offers both. While they
  // were separate tables the job's provider reference could only ever name an
  // llm one, which is why this dialog listed those alone.
  const chatTargets = buildSidepanelChatTargets({ providers, agents })

  const form = useForm<ScheduledTaskFormValues>({
    resolver: zodResolver(scheduledTaskFormSchema),
    defaultValues: {
      name: '',
      query: '',
      scheduleType: 'daily',
      scheduleTime: '09:00',
      scheduleInterval: 1,
      providerId: undefined,
      enabled: true,
      maxRetries: DEFAULT_MAX_RETRIES,
      notifyOnFailure: DEFAULT_NOTIFY_ON_FAILURE,
    },
  })

  const scheduleType = form.watch('scheduleType')
  const selectedProviderId = form.watch('providerId')
  const queryValue = form.watch('query')
  const [isRefining, setIsRefining] = useState(false)
  const originalPromptRef = useRef<string | null>(null)
  const refineRequestIdRef = useRef(0)
  const refineAbortRef = useRef<AbortController | null>(null)
  const isProgrammaticChange = useRef(false)

  useEffect(() => {
    refineRequestIdRef.current++
    refineAbortRef.current?.abort()
    refineAbortRef.current = null
    originalPromptRef.current = null
    setIsRefining(false)
    if (open) {
      if (initialValues) {
        form.reset({
          name: initialValues.name,
          query: initialValues.query,
          scheduleType: initialValues.scheduleType,
          scheduleTime: initialValues.scheduleTime || '09:00',
          scheduleInterval: initialValues.scheduleInterval || 1,
          providerId: initialValues.providerId,
          enabled: initialValues.enabled,
          maxRetries: initialValues.maxRetries ?? DEFAULT_MAX_RETRIES,
          notifyOnFailure:
            initialValues.notifyOnFailure ?? DEFAULT_NOTIFY_ON_FAILURE,
        })
      } else {
        form.reset({
          name: '',
          query: '',
          scheduleType: 'daily',
          scheduleTime: '09:00',
          scheduleInterval: 1,
          providerId: undefined,
          enabled: true,
          maxRetries: DEFAULT_MAX_RETRIES,
          notifyOnFailure: DEFAULT_NOTIFY_ON_FAILURE,
        })
      }
    }
    return () => {
      refineAbortRef.current?.abort()
      refineAbortRef.current = null
    }
  }, [open, initialValues, form])

  const needsTarget = jobNeedsTarget({
    targets: chatTargets,
    chosenId: selectedProviderId,
    deletedName: initialValues?.deletedProviderName,
    loaded: !providersLoading && !providersUnavailable && agentsLoaded,
  })
  const shownTarget = needsTarget
    ? undefined
    : shownJobTarget({
        targets: chatTargets,
        chosenId: selectedProviderId,
        defaultId: storedDefaultTargetId,
      })
  const resolvedProvider = shownTarget ? toProviderOption(shownTarget) : null

  const providerOptions: Provider[] = chatTargets.map(toProviderOption)

  // Replace textarea content via execCommand so the browser's native undo
  // stack (Cmd+Z / Ctrl+Z) records the change. Falls back to form.setValue
  // if the textarea element can't be found.
  const setQueryWithUndo = (value: string) => {
    const textarea = document.querySelector(
      'textarea[name="query"]',
    ) as HTMLTextAreaElement
    if (!textarea) {
      form.setValue('query', value)
      return
    }
    const previousFocus = document.activeElement as HTMLElement | null
    const selectable =
      previousFocus instanceof HTMLInputElement ||
      previousFocus instanceof HTMLTextAreaElement
        ? previousFocus
        : undefined
    const selection = selectable
      ? { start: selectable.selectionStart, end: selectable.selectionEnd }
      : undefined
    isProgrammaticChange.current = true
    try {
      textarea.focus()
      textarea.select()
      document.execCommand('insertText', false, value)
    } finally {
      isProgrammaticChange.current = false
      if (
        previousFocus &&
        previousFocus !== textarea &&
        typeof previousFocus.focus === 'function'
      ) {
        previousFocus.focus()
        if (selection && selectable) {
          try {
            selectable.setSelectionRange(selection.start, selection.end)
          } catch {
            // Some input types do not support selection ranges.
          }
        }
      }
    }
  }

  const handleRefinePrompt = async () => {
    const currentQuery = form.getValues('query').trim()
    const currentName = form.getValues('name').trim()
    if (!currentQuery) return

    const requestId = ++refineRequestIdRef.current
    refineAbortRef.current?.abort()
    const controller = new AbortController()
    refineAbortRef.current = controller
    setIsRefining(true)
    originalPromptRef.current = currentQuery

    try {
      const refined = await refinePrompt({
        prompt: currentQuery,
        name: currentName || 'Untitled Task',
        providerId: refineProviderId({
          targets: chatTargets,
          chosenId: form.getValues('providerId'),
          defaultId: storedDefaultTargetId,
        }),
        signal: controller.signal,
      })
      if (requestId !== refineRequestIdRef.current) return
      if (form.getValues('query').trim() !== currentQuery) return
      originalPromptRef.current = currentQuery
      setQueryWithUndo(refined)
    } catch (error) {
      if (requestId !== refineRequestIdRef.current) return
      toast.error('Failed to rewrite prompt. Please try again.', {
        description: failureReason(error),
      })
      originalPromptRef.current = null
    } finally {
      if (requestId === refineRequestIdRef.current) {
        setIsRefining(false)
        if (refineAbortRef.current === controller) {
          refineAbortRef.current = null
        }
      }
    }
  }

  const handleUndoRefine = () => {
    if (originalPromptRef.current !== null) {
      setQueryWithUndo(originalPromptRef.current)
      originalPromptRef.current = null
    }
  }

  const onSubmit = async (values: ScheduledTaskFormValues) => {
    if (needsTarget) {
      form.setError('providerId', { message: 'Choose an agent or model' })
      return
    }
    const data = {
      name: values.name,
      query: values.query,
      scheduleType: values.scheduleType,
      scheduleTime:
        values.scheduleType === 'daily' ? values.scheduleTime : undefined,
      scheduleInterval:
        values.scheduleType !== 'daily' ? values.scheduleInterval : undefined,
      providerId: values.providerId,
      enabled: values.enabled,
      maxRetries: values.maxRetries,
      notifyOnFailure: values.notifyOnFailure,
    }
    // A failed save keeps the dialog and what was typed in it; closing first
    // dropped the task without a word when the server refused or was down.
    try {
      await onSave(data)
    } catch (error) {
      toast.error('Couldn’t save the scheduled task', {
        description: failureReason(error),
      })
      logError(error, { message: 'Failed to save a scheduled task' })
      return
    }
    form.reset()
    originalPromptRef.current = null
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? 'Edit Scheduled Task' : 'Create Scheduled Task'}
          </DialogTitle>
          <DialogDescription>
            {isEditing
              ? 'Update your scheduled task configuration.'
              : 'Create a new task that runs automatically on a schedule.'}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Name</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g., Morning Briefing" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="query"
              render={({ field }) => (
                <FormItem>
                  <div className="flex items-center justify-between">
                    <FormLabel>Prompt</FormLabel>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-auto gap-1 px-2 py-1 text-muted-foreground text-xs"
                      disabled={!queryValue?.trim() || isRefining}
                      onClick={handleRefinePrompt}
                    >
                      {isRefining ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Sparkles className="h-3 w-3" />
                      )}
                      {isRefining ? 'Rewriting...' : 'Rewrite with AI'}
                    </Button>
                  </div>
                  <FormControl>
                    <Textarea
                      placeholder="What should the agent do? e.g., Check my email and summarize important messages"
                      className="min-h-[100px] resize-none"
                      {...field}
                      onChange={(e) => {
                        field.onChange(e)
                        if (
                          !isProgrammaticChange.current &&
                          originalPromptRef.current !== null
                        ) {
                          originalPromptRef.current = null
                        }
                      }}
                    />
                  </FormControl>
                  {!isRefining && originalPromptRef.current !== null ? (
                    <button
                      type="button"
                      className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
                      onClick={handleUndoRefine}
                    >
                      <Undo2 className="h-3 w-3" />
                      Undo rewrite
                    </button>
                  ) : (
                    <FormDescription>
                      The instruction that will be sent to the agent
                    </FormDescription>
                  )}
                  <p className="text-muted-foreground text-sm">
                    Tasks run in Full access. Roo usually won’t ask before it
                    clicks, sends or changes things.
                  </p>
                  <FormMessage />
                </FormItem>
              )}
            />

            {(resolvedProvider || needsTarget) && (
              <FormField
                control={form.control}
                name="providerId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>AI Provider</FormLabel>
                    <ChatProviderSelector
                      providers={providerOptions}
                      selectedProvider={resolvedProvider}
                      onSelectProvider={(provider) => {
                        field.onChange(provider.id)
                        form.clearErrors('providerId')
                      }}
                    >
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full justify-between"
                      >
                        {resolvedProvider ? (
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="text-muted-foreground">
                              <ProviderOptionIcon provider={resolvedProvider} />
                            </span>
                            <span className="truncate">
                              {resolvedProvider.name}
                            </span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            Choose an agent or model
                          </span>
                        )}
                        <ChevronDown className="h-4 w-4 opacity-50" />
                      </Button>
                    </ChatProviderSelector>
                    <FormDescription className="[overflow-wrap:anywhere]">
                      {needsTarget && initialValues?.deletedProviderName
                        ? `"${initialValues.deletedProviderName}" was deleted. Choose what runs this task from now on.`
                        : 'The AI provider used to run this task'}
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="scheduleType"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Schedule</FormLabel>
                    <Select
                      onValueChange={field.onChange}
                      defaultValue={field.value}
                      value={field.value}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Select schedule type" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="daily">Daily at time</SelectItem>
                        <SelectItem value="hourly">Every N hours</SelectItem>
                        <SelectItem value="minutes">Every N minutes</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {scheduleType === 'daily' ? (
                <FormField
                  control={form.control}
                  name="scheduleTime"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Time</FormLabel>
                      <FormControl>
                        <Input type="time" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              ) : (
                <FormField
                  control={form.control}
                  name="scheduleInterval"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>
                        Interval (
                        {scheduleType === 'hourly' ? 'hours' : 'minutes'})
                      </FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          min={1}
                          max={scheduleType === 'hourly' ? 24 : 60}
                          value={field.value ?? ''}
                          onChange={(e) =>
                            field.onChange(
                              e.target.value
                                ? Number(e.target.value)
                                : undefined,
                            )
                          }
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
            </div>

            <FormField
              control={form.control}
              name="maxRetries"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Retries if it fails</FormLabel>
                  <FormControl>
                    <Input
                      type="number"
                      min={0}
                      max={10}
                      className="w-24"
                      value={field.value ?? ''}
                      onChange={(e) =>
                        field.onChange(
                          e.target.value === ''
                            ? undefined
                            : Number(e.target.value),
                        )
                      }
                    />
                  </FormControl>
                  <FormDescription>
                    Tried again after 1, 5, 15… minutes. A cancelled run is
                    never retried.
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="notifyOnFailure"
              render={({ field }) => (
                <FormItem className="flex flex-row items-center gap-3 space-y-0">
                  <FormControl>
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  </FormControl>
                  <FormLabel className="font-normal">
                    Notify me if the last attempt fails
                  </FormLabel>
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="enabled"
              render={({ field }) => (
                <FormItem className="flex flex-row items-center gap-3 space-y-0">
                  <FormControl>
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  </FormControl>
                  <FormLabel className="font-normal">
                    Enable this task
                  </FormLabel>
                </FormItem>
              )}
            />

            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              {/* The dialog now stays open while it saves; a second click
                  then must not create the task twice. */}
              <Button type="submit" disabled={form.formState.isSubmitting}>
                {isEditing ? 'Update' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
