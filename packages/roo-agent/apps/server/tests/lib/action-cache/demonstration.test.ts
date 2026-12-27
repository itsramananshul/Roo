/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  appendDemoStep,
  type DemoStep,
} from '@roo/browser-mcp/action-cache/demo-recorder'
import type { LocatorBundle } from '@roo/browser-mcp/action-cache/locator'
import { createDemoRecordingRoutes } from '../../../src/api/routes/demo-recording'
import { playbookScope } from '../../../src/lib/action-cache/action-cache-recorder'
import { createMemoryActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import {
  DemonstrationSecretError,
  saveDemonstration,
} from '../../../src/lib/action-cache/demonstration'
import type {
  CreatePlaybookInput,
  Playbook,
  PlaybookStore,
} from '../../../src/lib/playbooks/playbook-store'

const PATTERN = 'https://app.example/login'

function field(name: string, over: Partial<LocatorBundle> = {}): LocatorBundle {
  return {
    role: 'textbox',
    name,
    css: `#${name}`,
    urlPattern: PATTERN,
    ...over,
  }
}

function fakePlaybooks() {
  const created: Playbook[] = []
  return {
    created,
    store: {
      uniqueName: async (base: string) => base,
      create: async (input: CreatePlaybookInput) => {
        const playbook: Playbook = {
          id: `pb-${created.length + 1}`,
          name: input.name,
          kind: input.kind ?? 'skill',
          domain: null,
          description: input.description ?? '',
          steps: input.steps,
          sourceConversationId: null,
          useCount: 0,
          lastUsedAt: null,
          createdAt: 1,
          updatedAt: 1,
        }
        created.push(playbook)
        return playbook
      },
    },
  }
}

describe('saveDemonstration', () => {
  it('saves reviewed steps as Markdown and the matching action cache', async () => {
    const playbooks = fakePlaybooks()
    const cache = createMemoryActionCacheStore()
    const playbook = await saveDemonstration(
      {
        name: 'Log in',
        steps: [
          { action: { kind: 'navigate', url: 'https://app.example/login' } },
          {
            label: 'Type "ann@example.com" into textbox "Email"',
            action: {
              kind: 'fill',
              locator: field('Email'),
              value: 'ann@example.com',
            },
          },
          {
            label: 'Click the big blue Sign in button',
            action: {
              kind: 'click',
              locator: { role: 'button', name: 'Sign in', urlPattern: PATTERN },
            },
          },
        ],
      },
      { playbooks: playbooks.store, cache },
    )
    expect(playbook.steps).toBe(
      [
        'Recorded from a demonstration on app.example.',
        '',
        '1. Go to https://app.example/login',
        '2. Type "ann@example.com" into textbox "Email"',
        '3. Click the big blue Sign in button',
      ].join('\n'),
    )
    const scope = playbookScope(playbook.id, playbook.steps)
    const entries = await cache.entries(scope.scope, scope.version)
    expect(entries.map((entry) => entry.action.kind)).toEqual([
      'navigate',
      'fill',
      'click',
    ])
  })

  it('never stores a typed password, whatever the client sent', async () => {
    const playbooks = fakePlaybooks()
    const cache = createMemoryActionCacheStore()
    const playbook = await saveDemonstration(
      {
        name: 'Log in',
        steps: [
          {
            label: 'Type "hunter2!x9" into textbox "Password"',
            action: {
              kind: 'fill',
              locator: field('Password', { sensitive: true }),
              value: 'hunter2!x9',
            },
          },
        ],
      },
      { playbooks: playbooks.store, cache },
    )
    expect(playbook.steps).not.toContain('hunter2')
    expect(playbook.steps).toContain('[ask the user]')
    const scope = playbookScope(playbook.id, playbook.steps)
    const [entry] = await cache.entries(scope.scope, scope.version)
    expect(entry?.action).toMatchObject({ value: null, secret: true })
    expect(JSON.stringify([...cache.rows.values()])).not.toContain('hunter2')
  })

  it('refuses a step label that carries a secret', async () => {
    const playbooks = fakePlaybooks()
    await expect(
      saveDemonstration(
        {
          name: 'Deploy',
          steps: [
            {
              label:
                'Paste sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              action: { kind: 'press', key: 'Enter' },
            },
          ],
        },
        { playbooks: playbooks.store, cache: createMemoryActionCacheStore() },
      ),
    ).rejects.toBeInstanceOf(DemonstrationSecretError)
    expect(playbooks.created).toHaveLength(0)
  })
})

describe('saving a recording', () => {
  it('reports the running recording so the page can show it again', async () => {
    let binding = ''
    const session = {
      Runtime: {
        enable: async () => {},
        addBinding: async ({ name }: { name: string }) => {
          binding = name
        },
        removeBinding: async () => {},
        evaluate: async ({ expression }: { expression: string }) =>
          expression === 'location.href'
            ? { result: { value: PATTERN } }
            : { result: { objectId: 'el' } },
        releaseObject: async () => ({}),
      },
      DOM: { describeNode: async () => ({ node: { backendNodeId: 7 } }) },
      Accessibility: {
        getPartialAXTree: async () => ({
          nodes: [
            {
              backendNodeId: 7,
              role: { value: 'button' },
              name: { value: 'Sign in' },
            },
          ],
        }),
      },
      Page: {
        addScriptToEvaluateOnNewDocument: async () => ({ identifier: 's' }),
        removeScriptToEvaluateOnNewDocument: async () => ({}),
      },
    }
    const browser = {
      pages: {
        getSession: async () => ({ session }),
        resolveTabIds: async (tabIds: number[]) =>
          new Map(tabIds.map((tabId) => [tabId, tabId + 4])),
      },
      pageUi: { onPageEvent: () => () => {} },
    } as unknown as BrowserSession
    const playbooks = fakePlaybooks()
    const app = createDemoRecordingRoutes({
      browserSession: browser,
      playbooks: playbooks.store as unknown as PlaybookStore,
      cache: createMemoryActionCacheStore(),
    })

    const idle = await app.request('/active')
    expect(idle.status).toBe(200)
    expect(await idle.json()).toBeNull()
    const started = await app.request('/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tabId: 3 }),
    })
    expect(started.status).toBe(201)
    const { recordingId } = (await started.json()) as { recordingId: string }
    expect(binding.length).toBeGreaterThan(0)

    const active = await app.request('/active')
    expect(active.status).toBe(200)
    expect(await active.json()).toMatchObject({
      recordingId,
      tabId: 3,
      startUrl: PATTERN,
    })

    await app.request(`/${recordingId}/stop`, { method: 'POST' })
    const stopped = await app.request('/active')
    expect(stopped.status).toBe(200)
    expect(await stopped.json()).toBeNull()
  })

  it('keeps a long address, typed text and element name whole', async () => {
    const url = `https://shop.example/search?q=${'a'.repeat(2500)}`
    const value = 'Hello there. '.repeat(300).trim()
    const name = 'n'.repeat(250)
    const steps: DemoStep[] = []
    appendDemoStep(steps, { kind: 'navigate', url })
    appendDemoStep(steps, { kind: 'fill', locator: field('Message'), value })
    appendDemoStep(steps, {
      kind: 'click',
      locator: field(name, { role: 'link' }),
    })
    const playbooks = fakePlaybooks()
    const cache = createMemoryActionCacheStore()
    const app = createDemoRecordingRoutes({
      browserSession: {} as BrowserSession,
      playbooks: playbooks.store as unknown as PlaybookStore,
      cache,
    })
    const response = await app.request('/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Shop', steps }),
    })
    expect(response.status).toBe(201)
    const [playbook] = playbooks.created
    expect(playbook?.steps).toContain(url)
    expect(playbook?.steps).toContain(value)
    const scope = playbookScope(playbook?.id ?? '', playbook?.steps ?? '')
    const entries = await cache.entries(scope.scope, scope.version)
    expect(entries.map((entry) => entry.action)).toEqual(
      steps.map((step) => step.action),
    )
  })
})
