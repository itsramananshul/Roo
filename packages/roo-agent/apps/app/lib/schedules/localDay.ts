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
