import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'

/**
 * REST client for the human side of the `ask_user` agent tool
 * (apps/server/src/api/routes/ask-user.ts). A question stays open until it is
 * answered here, on the phone, or the run is stopped.
 */

export type AskUserKind = 'question' | 'approval' | 'takeover'

export interface AskUserRequest {
  id: string
  /** Absent for MCP clients that are not tied to a conversation. */
  conversationId?: string
  /** The scheduled task run that asks. */
  scheduledRunId?: string
  kind: AskUserKind
  question: string
  /** The question is cut off, so it can be denied but not approved. */
  incomplete?: true
  choices: string[]
  page?: { pageId: number; tabId?: number; url?: string; title?: string }
  /** An approval to close these tabs of the user's (shown as a list). */
  closeTabs?: { pageId: number; tabId?: number; url?: string; title?: string }[]
  createdAt: number
}

export interface AskUserAnswerBody {
  text?: string
  choice?: string
  approved?: boolean
  done?: boolean
  declined?: boolean
}

async function request<T>(
  path: string,
  init?: RequestInit,
  baseUrl?: string,
): Promise<T> {
  const base = baseUrl ?? (await resolveAgentServerUrl())
  const response = await fetch(`${base}/ask-user${path}`, {
    cache: 'no-store',
    ...init,
    headers: init?.body
      ? { 'content-type': 'application/json', ...init.headers }
      : init?.headers,
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body.error === 'string') message = body.error
    } catch {}
    throw new Error(message)
  }
  return (await response.json()) as T
}

export async function listPendingQuestions(
  baseUrl?: string,
): Promise<AskUserRequest[]> {
  const { requests } = await request<{ requests: AskUserRequest[] }>(
    '/pending',
    undefined,
    baseUrl,
  )
  return requests
}

export async function answerQuestion(
  id: string,
  body: AskUserAnswerBody,
): Promise<void> {
  await request(`/${encodeURIComponent(id)}/answer`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}
