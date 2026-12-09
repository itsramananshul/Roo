export type GoalCommand =
  | { kind: 'set'; goal: string }
  | { kind: 'clear' }
  | { kind: 'status' }

const CLEAR_WORDS = new Set(['off', 'clear', 'stop', 'none', 'cancel'])

/**
 * Parses the `/goal` composer command.
 *
 * `/goal <text>` sets a standing objective and sends the text as the turn that
 * starts it. `/goal off` clears it. A bare `/goal` reports status. Anything
 * that only starts with the word "goal" is ordinary text, so a sentence like
 * "goal setting tips" is not swallowed.
 */
export function parseGoalCommand(text: string): GoalCommand | undefined {
  const trimmed = text.trimStart()
  const match = /^\/goal(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (!match) return undefined
  const rest = (match[1] ?? '').trim()
  if (!rest) return { kind: 'status' }
  if (CLEAR_WORDS.has(rest.toLowerCase())) return { kind: 'clear' }
  return { kind: 'set', goal: rest }
}
