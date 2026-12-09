import { z } from 'zod'

/** Fixed shortcut slots shared by new-tab and side-panel conversations. */
export const STARTER_PROMPT_SLOTS = [0, 1, 2] as const
export const STARTER_PROMPT_LABEL_LIMIT = 80
export const STARTER_PROMPT_TEXT_LIMIT = 4000

export const starterPromptsSchema = z
  .array(
    z.object({
      display: z
        .string()
        .trim()
        .min(1, 'Enter a button label.')
        .max(STARTER_PROMPT_LABEL_LIMIT),
      prompt: z
        .string()
        .trim()
        .min(1, 'Enter a prompt.')
        .max(STARTER_PROMPT_TEXT_LIMIT),
    }),
  )
  .length(STARTER_PROMPT_SLOTS.length)

/** A compact button label and the complete instruction sent when it is run. */
export type StarterPrompt = z.infer<typeof starterPromptsSchema>[number]

/** One set: a question about the page, a lookup, and a task the agent does. */
const defaults: StarterPrompt[] = [
  {
    display: 'Summarize this page',
    prompt: 'Read the current tab and summarize it in bullet points',
  },
  {
    display: 'Research this topic for me',
    prompt:
      'Search the web for the latest news about the topic of the current page and summarize what you find',
  },
  {
    display: 'Open amazon.com and order Sensodyne toothpaste',
    prompt:
      'Open amazon.com in current tab and add sensodyne toothpaste to cart',
  },
]

export function getDefaultStarterPrompts(): StarterPrompt[] {
  return defaults.map((prompt) => ({ ...prompt }))
}

/** Storage is an untrusted boundary: invalid preferences never break new chat. */
export function resolveStarterPrompts(value: unknown): StarterPrompt[] {
  const result = starterPromptsSchema.safeParse(value)
  return result.success ? result.data : getDefaultStarterPrompts()
}
