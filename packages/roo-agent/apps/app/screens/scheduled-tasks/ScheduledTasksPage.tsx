import { type FC, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { RunResultDialog } from '@/components/ai-elements/run-result-dialog'
import { NoProviderNotice } from '@/components/chat/NoProviderNotice'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { logError } from '@/lib/log-error'
import { runErrorText } from '@/lib/schedules/runError'
import type { ScheduledJobRun } from '@/lib/schedules/scheduleTypes'
import { failureReason } from '@/lib/server-error'
import { useAcpAgents } from '@/modules/agents/agents.hooks'
import { useLlmProviders } from '@/modules/llm-providers/llm-providers.hooks'
import {
  useScheduledJobRuns,
  useScheduledJobs,
} from '@/modules/schedules/schedules.hooks'
import { withStoppingNotice } from '@/modules/schedules/stoppingNotice'
import { NewScheduledTaskDialog } from './NewScheduledTaskDialog'
import { ScheduledTaskResults } from './ScheduledTaskResults'
import { ScheduledTasksHeader } from './ScheduledTasksHeader'
import { ScheduledTasksList } from './ScheduledTasksList'
import { normalizeScheduleTime } from './scheduled-task-form'
import type { ScheduledJob } from './types'
import { WatchesPanel } from './WatchesPanel'

const PAGE_TABS = ['results', 'tasks', 'watches'] as const
type PageTab = (typeof PAGE_TABS)[number]

const isPageTab = (value: string | null): value is PageTab =>
  PAGE_TABS.includes(value as PageTab)

/**
 * Main page for managing scheduled tasks
 * @public
 */
export const ScheduledTasksPage: FC = () => {
  const { jobs, addJob, editJob, toggleJob, removeJob, runJob } =
    useScheduledJobs()
  const { jobRuns, cancelJobRun } = useScheduledJobRuns()
  // Read directly rather than through useChatTargetSelection: this page only
  // needs to know whether anything is connected, not which one is selected.
  const { providers, isLoading: isLoadingProviders } = useLlmProviders()
  const { agents, settled: agentsSettled } = useAcpAgents()
  const noTarget =
    !isLoadingProviders &&
    agentsSettled &&
    providers.length === 0 &&
    agents.length === 0

  const [selectedTab, setSelectedTab] = useState<string | null>(null)
  // Derived rather than set from an effect, so it settles when the history
  // arrives instead of on whatever a single mount-time read happened to see.
  const activeTab = selectedTab ?? (jobRuns.length > 0 ? 'results' : 'tasks')
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [editingJob, setEditingJob] = useState<ScheduledJob | null>(null)
  const [deleteJobId, setDeleteJobId] = useState<string | null>(null)
  const [viewingRunId, setViewingRunId] = useState<string | null>(null)
  const viewingRun = viewingRunId
    ? (jobRuns.find((r) => r.id === viewingRunId) ?? null)
    : null

  const [prefillValues, setPrefillValues] = useState<ScheduledJob | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const prefillHandled = useRef(false)
  const [focusWatchId, setFocusWatchId] = useState<string | null>(null)

  // Deep links from system notifications (entrypoints/background/
  // scheduleNotifications.ts): ?tab=results&run=<id> opens a failed run,
  // ?tab=watches&watch=<id> expands a watch's change history.
  useEffect(() => {
    const tab = searchParams.get('tab')
    if (!isPageTab(tab)) return
    setSelectedTab(tab)
    const runId = searchParams.get('run')
    if (runId) setViewingRunId(runId)
    const watchId = searchParams.get('watch')
    if (watchId) setFocusWatchId(watchId)
    setSearchParams({}, { replace: true })
  }, [searchParams, setSearchParams])

  useEffect(() => {
    if (prefillHandled.current) return
    if (searchParams.get('openDialog') !== 'true') return
    prefillHandled.current = true

    const prefill: ScheduledJob = {
      id: '',
      name: searchParams.get('name') ?? '',
      query: searchParams.get('query') ?? '',
      scheduleType:
        (searchParams.get('scheduleType') as ScheduledJob['scheduleType']) ??
        'daily',
      scheduleTime:
        normalizeScheduleTime(searchParams.get('scheduleTime')) ?? '09:00',
      scheduleInterval: 1,
      enabled: true,
      createdAt: '',
      updatedAt: '',
    }
    setPrefillValues(prefill)
    setEditingJob(null)
    setIsDialogOpen(true)
    setSearchParams({}, { replace: true })
  }, [searchParams, setSearchParams])

  const handleAdd = () => {
    setEditingJob(null)
    setIsDialogOpen(true)
  }

  const handleEdit = (job: ScheduledJob) => {
    setEditingJob(job)
    setIsDialogOpen(true)
  }

  const handleDelete = (jobId: string) => {
    setDeleteJobId(jobId)
  }

  const confirmDelete = async () => {
    if (deleteJobId) {
      try {
        await removeJob(deleteJobId)
      } catch (error) {
        toast.error('Couldn’t delete the scheduled task. Please try again.')
        logError(error, { message: 'Failed to delete a scheduled task' })
      }
      setDeleteJobId(null)
    }
  }

  const handleSave = async (
    data: Omit<ScheduledJob, 'id' | 'createdAt' | 'updatedAt'>,
  ) => {
    if (editingJob) {
      await editJob(editingJob.id, data)
    } else {
      await addJob(data)
      setSelectedTab('tasks')
    }
  }

  const handleToggle = async (jobId: string, enabled: boolean) => {
    try {
      await toggleJob(jobId, enabled)
    } catch (error) {
      toast.error('Couldn’t update the scheduled task', {
        description: failureReason(error),
      })
      logError(error, { message: 'Failed to toggle a scheduled task' })
    }
  }

  const handleRun = async (jobId: string) => {
    try {
      await runJob(jobId)
    } catch (error) {
      toast.error(runErrorText(error))
      logError(error, { message: 'Failed to run a scheduled task' })
    }
  }

  const handleCancelRun = async (runId: string) => {
    try {
      await withStoppingNotice(runId, cancelJobRun(runId))
    } catch (error) {
      toast.error('Couldn’t stop the scheduled task.')
      logError(error, { message: 'Failed to stop a scheduled task run' })
    }
  }

  const handleViewRun = (run: ScheduledJobRun) => {
    setViewingRunId(run.id)
  }

  const jobToDelete = deleteJobId
    ? jobs.find((j) => j.id === deleteJobId)
    : null

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <ScheduledTasksHeader onAddClick={handleAdd} />

      {/* Every run resolves a provider server side, so with nothing connected
          each one fails rather than falling back to anything. */}
      {noTarget && <NoProviderNotice variant="inline" />}

      <Tabs value={activeTab} onValueChange={setSelectedTab}>
        <TabsList>
          <TabsTrigger value="results">Results</TabsTrigger>
          <TabsTrigger value="tasks">Scheduled Tasks</TabsTrigger>
          <TabsTrigger value="watches">Watches</TabsTrigger>
        </TabsList>

        <TabsContent value="results">
          <ScheduledTaskResults
            onViewRun={handleViewRun}
            onCancelRun={handleCancelRun}
            onRetryRun={handleRun}
          />
        </TabsContent>

        <TabsContent value="tasks">
          <ScheduledTasksList
            jobs={jobs}
            onEdit={handleEdit}
            onDelete={handleDelete}
            onToggle={handleToggle}
            onRun={handleRun}
            onViewRun={handleViewRun}
            onCancelRun={handleCancelRun}
            onRetryRun={handleRun}
          />
        </TabsContent>

        <TabsContent value="watches">
          <WatchesPanel focusWatchId={focusWatchId} />
        </TabsContent>
      </Tabs>

      <NewScheduledTaskDialog
        open={isDialogOpen}
        onOpenChange={(open) => {
          setIsDialogOpen(open)
          if (!open) setPrefillValues(null)
        }}
        initialValues={editingJob ?? prefillValues}
        onSave={handleSave}
      />

      <RunResultDialog
        run={viewingRun}
        jobName={
          viewingRun
            ? jobs.find((j) => j.id === viewingRun.jobId)?.name
            : undefined
        }
        onOpenChange={(open) => !open && setViewingRunId(null)}
        onCancelRun={handleCancelRun}
        onRetryRun={(jobId) => {
          handleRun(jobId)
          setViewingRunId(null)
        }}
      />

      <AlertDialog
        open={deleteJobId !== null}
        onOpenChange={(open) => !open && setDeleteJobId(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Scheduled Task</AlertDialogTitle>
            <AlertDialogDescription>
              Delete "{jobToDelete?.name}"? This will also remove all run
              history for this task.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
