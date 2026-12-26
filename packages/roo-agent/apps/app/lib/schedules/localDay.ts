const pad = (value: number) => String(value).padStart(2, '0')

/** The date on this computer's calendar at `time`, as YYYY-MM-DD. */
export function localDay(time: number | Date): string {
  const date = new Date(time)
  const month = pad(date.getMonth() + 1)
  return `${date.getFullYear()}-${month}-${pad(date.getDate())}`
}

/** When this computer's clock shows `HH:MM` on that day (epoch ms). */
export function localTimeOn(day: string, time: string): number {
  const [year, month, date] = day.split('-').map(Number)
  const [hours, minutes] = time.split(':').map(Number)
  return new Date(year, month - 1, date, hours, minutes, 0, 0).getTime()
}

/**
 * The next local wall-clock occurrence of `HH:MM` after `now`. Built from the
 * calendar date, not by adding 24 hours, so it stays on the same local time
 * across a daylight-saving change.
 */
export const getNextScheduledTime = (
  timeString: string,
  now: Date = new Date(),
): number => {
  const [hours, minutes] = timeString.split(':').map(Number)
  const scheduled = new Date(now.getTime())

  scheduled.setHours(hours, minutes, 0, 0)

  // If time has passed today, schedule for tomorrow
  if (scheduled.getTime() <= now.getTime()) {
    scheduled.setDate(scheduled.getDate() + 1)
    scheduled.setHours(hours, minutes, 0, 0)
  }

  return scheduled.getTime()
}
