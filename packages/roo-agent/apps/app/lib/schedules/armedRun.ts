import { storage } from '@wxt-dev/storage'
import { localTimeOn } from './localDay'

/**
 * The local day a daily task's pending alarm is for. An alarm is a moment, not
 * a local time: after a flight the same moment is another time, or even
 * another day. This keeps what the alarm was meant for.
 */
export interface ArmedRun {
  /** YYYY-MM-DD. */
  day: string
  /** HH:MM. */
  time: string
  /** The moment the alarm was set for (epoch ms). */
  at: number
}

const key = (jobId: string) => `local:scheduled-day:${jobId}` as const

export const rememberArmedRun = (jobId: string, run: ArmedRun) =>
  storage.setItem(key(jobId), run)

export const armedRun = (jobId: string) => storage.getItem<ArmedRun>(key(jobId))

export const forgetArmedRun = (jobId: string) => storage.removeItem(key(jobId))

/** Whether the alarm no longer is at its local time: the time zone changed. */
export const isOutOfPlace = ({ day, time, at }: ArmedRun): boolean =>
  localTimeOn(day, time) !== at
