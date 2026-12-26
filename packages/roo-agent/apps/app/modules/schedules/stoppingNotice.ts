import { toast } from 'sonner'

const NOTICE_DELAY_MS = 500

/** Shows that a run is being stopped while the server takes its time. */
export async function withStoppingNotice(
  runId: string,
  stopping: Promise<unknown>,
): Promise<void> {
  const id = `stopping-${runId}`
  const timer = setTimeout(
    () => toast.loading('Stopping the scheduled task…', { id }),
    NOTICE_DELAY_MS,
  )
  try {
    await stopping
  } finally {
    clearTimeout(timer)
    toast.dismiss(id)
  }
}
