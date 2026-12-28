import { describe, expect, it } from 'bun:test'
import {
  formatScanRefreshSummary,
  type ScanRefreshModelItem,
} from './scan-refresh.helpers'

const ok = <T>(data: T) => ({ ok: true as const, data })

function item(
  name: string,
  status: ScanRefreshModelItem['status'],
  extra: Partial<ScanRefreshModelItem> = {},
): ScanRefreshModelItem {
  return { name, status, selectedModelListed: null, ...extra }
}

describe('formatScanRefreshSummary', () => {
  it('summarises new agents, refreshed counts and a failure', () => {
    const summary = formatScanRefreshSummary({
      scan: ok({
        found: [],
        added: [{ kind: 'gemini', name: 'Gemini CLI', agentId: 'a' }],
        failed: [],
      }),
      agents: ok({
        agents: [
          item('Claude Code', 'refreshed'),
          item('Codex', 'refreshed'),
          item('Gemini CLI', 'refreshed'),
        ],
      }),
      providers: ok({
        providers: [
          item('OpenAI', 'refreshed'),
          item('OpenRouter', 'refreshed'),
          item('Ollama', 'failed', { error: 'connection refused' }),
          item('ChatGPT', 'catalog'),
        ],
      }),
    })
    expect(summary.description).toBe(
      'Found 1 new agent (Gemini CLI). Models refreshed for 3 agents, 2 providers; 1 failed: Ollama (connection refused).',
    )
    expect(summary.tone).toBe('warning')
  })

  it('reads cleanly when nothing new was found and all succeeded', () => {
    const summary = formatScanRefreshSummary({
      scan: ok({ found: [], added: [], failed: [] }),
      agents: ok({ agents: [item('Codex', 'refreshed')] }),
      providers: ok({ providers: [] }),
    })
    expect(summary).toEqual({
      title: 'Scan & refresh complete',
      description:
        'No new agents found. Models refreshed for 1 agent, 0 providers.',
      tone: 'success',
    })
  })

  it('reports an installed CLI that was found but cannot be used', () => {
    const summary = formatScanRefreshSummary({
      scan: ok({
        found: [
          {
            kind: 'opencode',
            name: 'OpenCode',
            alreadyConfigured: false,
            unavailableReason: '`opencode --help` lists no ACP mode',
          },
        ],
        added: [],
        failed: [],
      }),
      agents: ok({ agents: [] }),
      providers: ok({ providers: [] }),
    })
    expect(summary.description).toBe(
      'No new agents found. No model lists refreshed. Could not use OpenCode (`opencode --help` lists no ACP mode).',
    )
    expect(summary.tone).toBe('warning')
  })

  it('does not complain about a CLI that is set up or was deleted', () => {
    const cli = {
      kind: 'opencode',
      name: 'OpenCode',
      unavailableReason: '`opencode --help` lists no ACP mode',
    }
    const summary = formatScanRefreshSummary({
      scan: ok({
        found: [
          { ...cli, alreadyConfigured: true },
          { ...cli, alreadyConfigured: false, removedByUser: true },
        ],
        added: [],
        failed: [],
      }),
      agents: ok({ agents: [] }),
      providers: ok({ providers: [] }),
    })
    expect(summary.description).not.toContain('OpenCode')
    expect(summary.tone).toBe('success')
  })

  it('reports a kept model that left its list, and step failures', () => {
    const summary = formatScanRefreshSummary({
      scan: { ok: false, error: 'Request failed with status 500\nstack' },
      agents: ok({
        agents: [item('OpenCode', 'refreshed', { selectedModelListed: false })],
      }),
      providers: { ok: false, error: 'offline' },
    })
    expect(summary.description).toBe(
      'Models refreshed for 1 agent, 0 providers; 2 failed: agent scan (Request failed with status 500), provider models (offline). Kept the selected model for OpenCode (not in latest list).',
    )
    expect(summary.title).toBe('Scan & refresh finished with errors')
  })

  it('pluralises several new agents and truncates long errors', () => {
    const summary = formatScanRefreshSummary({
      scan: ok({
        found: [],
        added: [
          { kind: 'goose', name: 'Goose', agentId: 'g' },
          { kind: 'kimi', name: 'Kimi CLI', agentId: 'k' },
        ],
        failed: [{ kind: 'qwen', name: 'Qwen Code', error: 'x'.repeat(200) }],
      }),
      agents: ok({ agents: [] }),
      providers: ok({ providers: [] }),
    })
    expect(summary.description).toStartWith(
      'Found 2 new agents (Goose, Kimi CLI). No model lists refreshed; 1 failed: adding Qwen Code (',
    )
    expect(summary.description).toContain('…)')
  })
})
