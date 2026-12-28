/**
 * Shapes and wording for the "Scan & refresh" action, which finds newly
 * installed CLI agents (`POST /agents/scan`) and then refreshes every agent's
 * and provider's model list. Kept free of React so the summary is testable.
 */

/** Latest provider model-list refresh, read by the chat chooser. */
export const PROVIDER_MODEL_STATUS_QUERY_KEY = 'provider-model-status'

export interface ScanRefreshAgentScan {
  found: Array<{
    kind: string
    name: string
    alreadyConfigured: boolean
    removedByUser?: boolean
    unavailableReason?: string
  }>
  added: Array<{ kind: string; name: string; agentId: string }>
  failed: Array<{ kind: string; name: string; error: string }>
}

export interface ScanRefreshModelItem {
  name: string
  status: 'refreshed' | 'failed' | 'catalog'
  selectedModelListed: boolean | null
  error?: string
}

/** One step's outcome; a step that threw is reported, not fatal. */
export type Settled<T> = { ok: true; data: T } | { ok: false; error: string }

export interface ScanRefreshOutcome {
  scan: Settled<ScanRefreshAgentScan>
  agents: Settled<{ agents: ScanRefreshModelItem[] }>
  providers: Settled<{ providers: ScanRefreshModelItem[] }>
}

export interface ScanRefreshSummary {
  title: string
  description: string
  tone: 'success' | 'warning'
}

const MAX_ERROR_LENGTH = 80

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function shortError(message: string): string {
  const line = message.split('\n')[0]?.trim() || 'unknown error'
  return line.length > MAX_ERROR_LENGTH
    ? `${line.slice(0, MAX_ERROR_LENGTH)}…`
    : line
}

/**
 * The toast for a finished run, e.g. "Found 1 new agent (Gemini CLI). Models
 * refreshed for 3 agents, 2 providers; 1 failed: Ollama (connection refused)".
 */
export function formatScanRefreshSummary(
  outcome: ScanRefreshOutcome,
): ScanRefreshSummary {
  const failures: string[] = []
  const sentences: string[] = []
  let skipped: string[] = []

  if (outcome.scan.ok) {
    const { added, failed, found } = outcome.scan.data
    sentences.push(
      added.length > 0
        ? `Found ${plural(added.length, 'new agent')} (${added
            .map((item) => item.name)
            .join(', ')}).`
        : 'No new agents found.',
    )
    skipped = found
      .filter(
        (item) =>
          item.unavailableReason &&
          !item.alreadyConfigured &&
          !item.removedByUser,
      )
      .map(
        (item) => `${item.name} (${shortError(item.unavailableReason ?? '')})`,
      )
    for (const item of failed) {
      failures.push(`adding ${item.name} (${shortError(item.error)})`)
    }
  } else {
    failures.push(`agent scan (${shortError(outcome.scan.error)})`)
  }

  const items: ScanRefreshModelItem[] = []
  let refreshedAgents = 0
  let refreshedProviders = 0
  if (outcome.agents.ok) {
    items.push(...outcome.agents.data.agents)
    refreshedAgents = outcome.agents.data.agents.filter(
      (item) => item.status === 'refreshed',
    ).length
  } else {
    failures.push(`agent models (${shortError(outcome.agents.error)})`)
  }
  if (outcome.providers.ok) {
    items.push(...outcome.providers.data.providers)
    refreshedProviders = outcome.providers.data.providers.filter(
      (item) => item.status === 'refreshed',
    ).length
  } else {
    failures.push(`provider models (${shortError(outcome.providers.error)})`)
  }
  for (const item of items) {
    if (item.status === 'failed') {
      failures.push(`${item.name} (${shortError(item.error ?? '')})`)
    }
  }

  let models =
    refreshedAgents + refreshedProviders > 0
      ? `Models refreshed for ${plural(refreshedAgents, 'agent')}, ${plural(
          refreshedProviders,
          'provider',
        )}`
      : 'No model lists refreshed'
  if (failures.length > 0) {
    models += `; ${failures.length} failed: ${failures.join(', ')}`
  }
  sentences.push(`${models}.`)

  if (skipped.length > 0) {
    sentences.push(`Could not use ${skipped.join(', ')}.`)
  }

  const stale = items.filter((item) => item.selectedModelListed === false)
  if (stale.length > 0) {
    sentences.push(
      `Kept the selected model for ${stale
        .map((item) => item.name)
        .join(', ')} (not in latest list).`,
    )
  }

  return {
    title:
      failures.length > 0
        ? 'Scan & refresh finished with errors'
        : 'Scan & refresh complete',
    description: sentences.join(' '),
    tone: failures.length > 0 || skipped.length > 0 ? 'warning' : 'success',
  }
}
