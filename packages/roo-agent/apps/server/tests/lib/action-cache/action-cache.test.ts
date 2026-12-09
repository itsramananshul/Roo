/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { LocatorBundle } from '@roo/browser-mcp/action-cache/locator'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import {
  ActionCacheRecorder,
  actionsFromCall,
  beginScheduledActionCache,
  playbookScope,
  redactCachedAction,
} from '../../../src/lib/action-cache/action-cache-recorder'
import { createMemoryActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../../../src/lib/action-cache/replay-tool'

const URL_PATTERN = 'https://app.example/settings'

function locator(over: Partial<LocatorBundle> = {}): LocatorBundle {
  return {
    role: 'button',
    name: 'Save',
    css: '#save',
    urlPattern: URL_PATTERN,
    ...over,
  }
}

function actCall(args: Record<string, unknown>, locators = {}) {
  return {
    toolName: 'mcp__roo__act',
    args: { page: 4, ...args },
    structured: { kind: args.kind, locators },
    isError: false,
  }
}

describe('actionsFromCall', () => {
  it('turns act calls with recorded locators into cache steps', () => {
    expect(
      actionsFromCall(actCall({ kind: 'click', ref: 'e1' }, { e1: locator() })),
    ).toEqual([{ kind: 'click', locator: locator() }])
    const email = locator({ role: 'textbox', name: 'Email' })
    const name = locator({ role: 'textbox', name: 'Name' })
    expect(
      actionsFromCall(
        actCall(
          {
            kind: 'fill',
            fields: [
              { ref: 'e2', value: 'a@b.co' },
              { ref: 'e3', value: 'Ann' },
            ],
          },
          { e2: email, e3: name },
        ),
      ),
    ).toEqual([
      { kind: 'fill', locator: email, value: 'a@b.co' },
      { kind: 'fill', locator: name, value: 'Ann' },
    ])
    expect(actionsFromCall(actCall({ kind: 'press', key: 'Enter' }))).toEqual([
      { kind: 'press', key: 'Enter' },
    ])
  })

  it('records navigation and the run tab opened at a URL', () => {
    expect(
      actionsFromCall({
        toolName: 'navigate',
        args: { page: 1, url: 'https://x.test/' },
        structured: {},
        isError: false,
      }),
    ).toEqual([{ kind: 'navigate', url: 'https://x.test/' }])
    expect(
      actionsFromCall({
        toolName: 'tabs',
        args: { action: 'new', url: 'https://x.test/a' },
        structured: {},
        isError: false,
      }),
    ).toEqual([{ kind: 'navigate', url: 'https://x.test/a' }])
  })

  it('ignores look-only calls and refuses steps it cannot replay', () => {
    expect(
      actionsFromCall({
        toolName: 'snapshot',
        args: { page: 1 },
        structured: {},
        isError: false,
      }),
    ).toEqual([])
    expect(actionsFromCall(actCall({ kind: 'scroll' }))).toEqual([])
    expect(
      actionsFromCall(actCall({ kind: 'click_at', x: 1, y: 2 })),
    ).toBeNull()
    expect(actionsFromCall(actCall({ kind: 'click', ref: 'e9' }))).toBeNull()
    expect(
      actionsFromCall(
        actCall(
          { kind: 'click', ref: 'e1', button: 'right' },
          { e1: locator() },
        ),
      ),
    ).toBeNull()
  })
})

describe('redactCachedAction', () => {
  it('never keeps a value typed into a password field', () => {
    const out = redactCachedAction({
      kind: 'fill',
      locator: locator({ role: 'textbox', name: 'Login', sensitive: true }),
      value: 'hunter2',
    })
    expect(out.value).toBeNull()
    expect(out.secret).toBe(true)
  })

  it('drops values for fields labelled as codes or keys, and secret-shaped values', () => {
    expect(
      redactCachedAction({
        kind: 'fill',
        locator: locator({ role: 'textbox', name: 'Verification code' }),
        value: '123456',
      }).secret,
    ).toBe(true)
    expect(
      redactCachedAction({
        kind: 'type',
        value: 'sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }).secret,
    ).toBe(true)
  })

  it('keeps ordinary values and blanks credential URL parameters', () => {
    const fill = redactCachedAction({
      kind: 'fill',
      locator: locator({ role: 'textbox', name: 'City' }),
      value: 'Cincinnati',
    })
    expect(fill.value).toBe('Cincinnati')
    expect(fill.secret).toBeUndefined()
    const nav = redactCachedAction({
      kind: 'navigate',
      url: 'https://x.test/reset?token=abc123',
    })
    expect(nav.secret).toBe(true)
    expect(nav.url).not.toContain('abc123')
  })
})

describe('ActionCacheRecorder', () => {
  it('records a run step by step, replacing the old cache on the first step', async () => {
    const store = createMemoryActionCacheStore()
    const scope = playbookScope('pb-1', '1. Save')
    await store.replaceScope(scope.scope, scope.version, [
      { kind: 'press', key: 'Escape' },
    ])
    const recorder = new ActionCacheRecorder(store)
    recorder.begin('c1', scope)
    expect(recorder.isRecording('c1')).toBe(true)

    expect(
      await recorder.observe(
        'c1',
        actCall({ kind: 'click', ref: 'e1' }, { e1: locator() }),
      ),
    ).toEqual([0])
    expect(
      await recorder.observe('c1', actCall({ kind: 'press', key: 'Enter' })),
    ).toEqual([1])
    const entries = await store.entries(scope.scope, scope.version)
    expect(entries.map((entry) => entry.instruction)).toEqual([
      'Click button "Save"',
      'Press Enter',
    ])
    expect(entries.every((entry) => entry.lastStatus === 'model')).toBe(true)
  })

  it('abandons the recording and drops the scope on a step it cannot replay', async () => {
    const store = createMemoryActionCacheStore()
    const scope = playbookScope('pb-2', 'steps')
    const recorder = new ActionCacheRecorder(store)
    recorder.begin('c2', scope)
    await recorder.observe(
      'c2',
      actCall({ kind: 'click', ref: 'e1' }, { e1: locator() }),
    )
    expect(
      await recorder.observe('c2', actCall({ kind: 'drag_at', startX: 1 })),
    ).toBeNull()
    expect(recorder.isRecording('c2')).toBe(false)
    expect(await store.entries(scope.scope, scope.version)).toEqual([])
  })

  it('abandons when the run acts on a second page', async () => {
    const store = createMemoryActionCacheStore()
    const recorder = new ActionCacheRecorder(store)
    recorder.begin('c3', playbookScope('pb-3', 's'))
    await recorder.observe('c3', actCall({ kind: 'press', key: 'Tab' }))
    await recorder.observe('c3', {
      ...actCall({ kind: 'press', key: 'Tab' }),
      args: { page: 9, kind: 'press', key: 'Tab' },
    })
    expect(recorder.isRecording('c3')).toBe(false)
  })

  it('records nothing for failed calls', async () => {
    const recorder = new ActionCacheRecorder(createMemoryActionCacheStore())
    recorder.begin('c4', playbookScope('pb-4', 's'))
    expect(
      await recorder.observe('c4', {
        ...actCall({ kind: 'press', key: 'Tab' }),
        isError: true,
      }),
    ).toBeNull()
    expect(recorder.isRecording('c4')).toBe(true)
  })
})

describe('cache invalidation', () => {
  it('drops a scope recorded against older playbook text', async () => {
    const store = createMemoryActionCacheStore()
    const before = playbookScope('pb-5', '1. Click Save')
    const after = playbookScope('pb-5', '1. Click Publish')
    expect(after.scope).toBe(before.scope)
    await store.replaceScope(before.scope, before.version, [
      { kind: 'click', locator: locator() },
    ])
    expect(await store.entries(before.scope, before.version)).toHaveLength(1)
    expect(await store.entries(after.scope, after.version)).toEqual([])
    // Dropped for good: the old version no longer finds it either.
    expect(await store.entries(before.scope, before.version)).toEqual([])
  })

  it('counts hits and heals per step', async () => {
    const store = createMemoryActionCacheStore()
    await store.replaceScope('s', 'v', [{ kind: 'click', locator: locator() }])
    await store.markStatus('s', 0, 'hit')
    await store.putStep(
      's',
      'v',
      0,
      { kind: 'click', locator: locator({ css: '#x' }) },
      'healed',
    )
    const [entry] = await store.entries('s', 'v')
    expect(entry).toMatchObject({
      hitCount: 1,
      healCount: 1,
      lastStatus: 'healed',
    })
    expect(entry?.action.locator?.css).toBe('#x')
  })
})

describe('scheduled runs', () => {
  it('records a first run and tells a later run to replay', async () => {
    const store = createMemoryActionCacheStore()
    const recorder = new ActionCacheRecorder(store)
    expect(
      await beginScheduledActionCache('run-1', 'Check my inbox', {
        store,
        recorder,
      }),
    ).toBeUndefined()
    expect(recorder.isRecording('run-1')).toBe(true)
    await recorder.observe('run-1', actCall({ kind: 'press', key: 'Enter' }))

    const hint = await beginScheduledActionCache('run-2', 'Check my inbox', {
      store,
      recorder,
    })
    expect(hint).toContain('playbook_replay')
    expect(recorder.isRecording('run-2')).toBe(false)
    expect(recorder.scheduledScope('run-2')?.scope).toBe(
      recorder.scheduledScope('run-1')?.scope,
    )
  })
})

describe('playbook_replay', () => {
  const session = { pages: {} } as unknown as BrowserSession

  it('starts recording when a playbook has no cache yet', async () => {
    const store = createMemoryActionCacheStore()
    const recorder = new ActionCacheRecorder(store)
    const tool = createPlaybookReplayTool(
      { conversationId: 'c9' },
      {
        cache: store,
        recorder,
        playbooks: {
          findByName: async () => ({
            match: 'exact',
            playbook: {
              id: 'pb-9',
              name: 'Weekly report',
              steps: '1. Open',
            } as never,
          }),
        },
      },
    )
    const result = await executeTool(
      tool,
      { page: 1, name: 'Weekly report' },
      { session },
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.stringify(result.content)).toContain('No cached actions')
    expect(result.structuredContent).toMatchObject({
      replay: { status: 'no_cache' },
    })
    expect(recorder.isRecording('c9')).toBe(true)
  })

  it('needs a name outside a scheduled run', async () => {
    const tool = createPlaybookReplayTool(
      { conversationId: 'c10' },
      {
        cache: createMemoryActionCacheStore(),
        recorder: new ActionCacheRecorder(createMemoryActionCacheStore()),
      },
    )
    const result = await executeTool(tool, { page: 1 }, { session })
    expect(result.isError).toBe(true)
  })
})
