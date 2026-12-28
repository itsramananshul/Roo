import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { LLMConfig } from '@roo/shared/schemas/llm'
import { streamText } from 'ai'
import { resolveLLMConfig } from './config'
import { createLLMProvider } from './provider'

export interface RefinePromptConfig extends LLMConfig {
  model: string
  upstreamProvider?: string
}

export interface RefinePromptRequest {
  prompt: string
  name: string
}

export interface RefinePromptResult {
  success: boolean
  refined?: string
  message?: string
}

function buildSystemPrompt(name: string): string {
  return `You are helping a user write a prompt for a scheduled browser automation task called "${name}".

This prompt will be executed automatically on a recurring schedule by an AI agent that can fully control a browser — navigate sites, click, type, read content, and take screenshots.

Rewrite the user's rough prompt into a clear, natural instruction. Make it:
- Specific about what to do and where (which websites, what pages, what to look for)
- Clear about what result to return at the end (a summary, key data points, changes detected, etc.)
- Complete enough to run unattended — the agent decides everything itself and asks the user only for what only they have (a login, a code, a CAPTCHA, payment details); they get a notification and may take up to 24 hours to answer

If the user's prompt is too vague to fill in specifics, use natural placeholders like [your competitor's URL] that they can easily spot and replace.

Write it as a natural instruction — like telling a capable assistant what to do. Keep it concise. Return ONLY the rewritten prompt, nothing else.`
}

export async function refinePrompt(
  llmConfig: RefinePromptConfig,
  request: RefinePromptRequest,
  rooId?: string,
  runStreamText: typeof streamText = streamText,
): Promise<RefinePromptResult> {
  const timeoutSignal = AbortSignal.timeout(TIMEOUTS.REFINE_PROMPT)
  const timeoutMessage = `Rewrite timed out after ${Math.round(TIMEOUTS.REFINE_PROMPT / 1000)} seconds; please try again.`
  try {
    const resolvedConfig = await resolveLLMConfig(llmConfig, rooId)
    const model = createLLMProvider(resolvedConfig)

    // AI SDK reports provider failures through onError while textStream ends cleanly.
    let capturedError: unknown = null
    const stream = runStreamText({
      model,
      system: buildSystemPrompt(request.name),
      messages: [{ role: 'user', content: request.prompt }],
      abortSignal: timeoutSignal,
      onError: ({ error }) => {
        capturedError = error
      },
    })
    const chunks: string[] = []
    for await (const chunk of stream.textStream) {
      chunks.push(chunk)
    }
    if (timeoutSignal.aborted) throw new Error(timeoutMessage)
    if (capturedError) throw capturedError
    const finishReason = await stream.finishReason
    if (finishReason !== undefined && finishReason !== 'stop') {
      throw new Error(
        `The model stopped early (${finishReason}); please try again.`,
      )
    }
    const refined = chunks.join('').trim()

    if (!refined) {
      return { success: false, message: 'Provider returned an empty response' }
    }

    return { success: true, refined }
  } catch (error) {
    const errorMessage = timeoutSignal.aborted
      ? timeoutMessage
      : error instanceof Error
        ? error.message
        : String(error)
    return { success: false, message: errorMessage }
  }
}
