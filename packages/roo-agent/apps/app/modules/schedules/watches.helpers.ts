/**
 * The lines of a server-computed unified diff without its two file headers.
 * Only the leading pair is dropped: a removed line reading "-- x" also starts
 * with "---".
 */
export function diffBody(diff: string): string[] {
  const all = diff.split('\n')
  return all[0]?.startsWith('--- ') && all[1]?.startsWith('+++ ')
    ? all.slice(2)
    : all
}

/** A one-line notification summary: the first few added lines. */
export function summarizeDiff(diff: string | null): string {
  if (!diff) return 'The page content changed.'
  const added = diffBody(diff)
    .filter((line) => line.startsWith('+'))
    .map((line) => line.slice(1).trim())
    .filter(Boolean)
  if (added.length === 0) return 'Some content was removed.'
  return added.slice(0, 3).join(' · ')
}
