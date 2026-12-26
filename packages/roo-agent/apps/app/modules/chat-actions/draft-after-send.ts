/**
 * What stays in the message box after a send. Clicking a suggestion sends the
 * suggestion, not what the user was typing, so their text stays.
 */
export function draftAfterSend(draft: string, suggestion?: string): string {
  return suggestion === undefined ? '' : draft
}
