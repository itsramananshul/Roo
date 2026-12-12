import type { SurveyResponse } from './survey-questions'

/**
 * Roo's website forwards a sent survey to the developer. Only the answers, the
 * Roo version and the operating system are sent, and only when the user
 * presses Send.
 */
export const SURVEY_FEEDBACK_ENDPOINT =
  'https://roo.anshullabs.com/api/feedback'

const SEND_TIMEOUT_MS = 15_000

export interface SurveyPayload {
  answers: { question: string; answer: string }[]
  appVersion: string
  platform: string
}

function currentPlatform(): string {
  const ua = navigator.userAgent
  if (/Windows/i.test(ua)) return 'Windows'
  if (/Mac/i.test(ua)) return 'macOS'
  if (/Linux/i.test(ua)) return 'Linux'
  return 'Unknown'
}

function currentVersion(): string {
  try {
    return chrome.runtime.getManifest().version
  } catch {
    return 'unknown'
  }
}

export function buildSurveyPayload(
  response: SurveyResponse,
  meta: { appVersion: string; platform: string } = {
    appVersion: currentVersion(),
    platform: currentPlatform(),
  },
): SurveyPayload {
  return {
    answers: response.answers.map(({ question, answer }) => ({
      question,
      answer,
    })),
    appVersion: meta.appVersion,
    platform: meta.platform,
  }
}

export async function sendSurveyResponse(
  response: SurveyResponse,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
  try {
    const result = await fetchImpl(SURVEY_FEEDBACK_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSurveyPayload(response)),
      signal: controller.signal,
    })
    if (!result.ok) {
      const data = (await result.json().catch(() => null)) as {
        error?: string
      } | null
      throw new Error(data?.error ?? `Sending failed (${result.status})`)
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        'Sending took too long. Check your connection and try again.',
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}
