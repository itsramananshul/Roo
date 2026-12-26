export interface ScheduledJob {
  id: string
  name: string
  query: string
  scheduleType: 'daily' | 'hourly' | 'minutes'
  scheduleTime?: string
  scheduleInterval?: number
  enabled: boolean
  providerId?: string
  /**
   * The agent or model the task was set to run on, when that was deleted. Such
   * a task does not run until another one is chosen. Set by the server only.
   */
  deletedProviderName?: string
  createdAt: string
  updatedAt: string
  lastRunAt?: string
  /**
   * Extra attempts after a failed run, each after a longer wait (see
   * retry.ts). Absent on jobs read from an older server; treat as the default.
   */
  maxRetries?: number
  /** Raise a system notification when the final attempt fails. */
  notifyOnFailure?: boolean
  /** Where it was last added, edited or switched on; it runs there when open. */
  homeProfileId?: string
  /** When that was; the wait for its next run began then. */
  homeSince?: string
  /**
   * The local days a daily job last ran on, and when. Kept by the server;
   * absent for a job that has not run since its time was set.
   */
  daysRun?: Array<{ day: string; at: number }>
}

export interface ToolCallExecution {
  id: string
  name: string
  input: unknown
  output?: unknown
  error?: string
  timestamp: string
}

export interface ScheduledJobRun {
  id: string
  jobId: string
  /** The chat it streams from. */
  conversationId?: string
  startedAt: string
  completedAt?: string
  status: 'running' | 'completed' | 'failed'
  result?: string
  finalResult?: string
  executionLog?: string
  toolCalls?: ToolCallExecution[]
  error?: string
  /**
   * What Roo itself had to tell the user, as Markdown. The server adds these,
   * also after the run has ended; see runNotices.ts.
   */
  notices?: string[]
  /** 1 for a firing's first attempt, 2+ for its automatic retries. */
  attempt?: number
  /**
   * Server-computed unified diff against the job's previous completed run:
   * '' when nothing changed, absent when there was nothing to compare.
   */
  diffFromPrevious?: string
}
