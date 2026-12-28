/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { CachedAction } from '@roo/browser-mcp/action-cache/cached-action'
import { createCdpReplayDriver } from '@roo/browser-mcp/action-cache/cdp-driver'
import type { LocatorBundle } from '@roo/browser-mcp/action-cache/locator'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import { applyActionCache } from '../../../src/api/services/mcp/effects/action-cache'
import {
  ActionCacheRecorder,
  actionsFromCall,
  beginScheduledActionCache,
  playbookScope,
  redactCachedAction,
} from '../../../src/lib/action-cache/action-cache-recorder'
import {
  createMemoryActionCacheStore,
  dbActionCacheStore,
} from '../../../src/lib/action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../../../src/lib/action-cache/replay-tool'
import { closeDb, initializeDb } from '../../../src/lib/db'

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

  it('adds to a field in the replay when the run added to it', async () => {
    const note = locator({ role: 'textbox', name: 'Note' })
    const steps = [
      { kind: 'fill', ref: 'e2', value: ' milk', clear: false },
      { kind: 'fill', fields: [{ ref: 'e2', value: ' tea' }], clear: false },
      { kind: 'fill', ref: 'e2', value: 'new', clear: true },
    ].flatMap((args) => actionsFromCall(actCall(args, { e2: note })) ?? [])
    let text = 'eggs'
    const texts: string[] = []
    const input = {
      fillBackendNode: async (
        _id: number,
        value: string,
        options?: { clear?: boolean },
      ) => {
        text = options?.clear === false ? text + value : value
        texts.push(text)
      },
    }
    const session = { input: () => input } as unknown as BrowserSession
    const driver = createCdpReplayDriver(session, 1)
    for (const step of steps) await driver.perform(step, 7)
    expect(texts).toEqual(['eggs milk', 'eggs milk tea', 'new'])
  })

  it('focuses the field again when keys were sent to a ref', () => {
    const code = locator({ role: 'textbox', name: 'Search' })
    expect(
      actionsFromCall(
        actCall(
          { kind: 'type', ref: 'e2', text: 'shoes' },
          { e2: code, focused: code },
        ),
      ),
    ).toEqual([
      { kind: 'focus', locator: code, forKeys: true },
      { kind: 'type', value: 'shoes' },
    ])
    // Without a locator the key went to whatever had focus.
    expect(
      actionsFromCall(actCall({ kind: 'press', ref: 'e2', key: 'Enter' }, {})),
    ).toEqual([{ kind: 'press', key: 'Enter' }])
  })

  it('replays keys sent to a wrapper around the field', async () => {
    // <div role=combobox><input></div>: the click put the focus in the input, the
    // ref is the div, and the div itself cannot be focused.
    const steps = actionsFromCall(
      actCall(
        { kind: 'type', ref: 'e1', text: 'hello' },
        {
          e1: locator({ role: 'combobox', name: 'City' }),
          focused: locator({ role: 'textbox', name: 'City' }),
        },
      ),
    ) as CachedAction[]
    const replay = async (takesKeys: 'element' | 'active') => {
      let typed = ''
      const input = {
        focusBackendNode: async () => {
          throw new Error('CDP error: Element is not focusable')
        },
        focusBackendNodeForKeys: async () => takesKeys,
        type: async (text: string) => {
          typed += text
        },
      }
      const session = { input: () => input } as unknown as BrowserSession
      const driver = createCdpReplayDriver(session, 1)
      for (const step of steps) await driver.perform(step, 7)
      return typed
    }
    expect(await replay('element')).toBe('hello')
    // Now the text would land in whatever else has focus.
    await expect(replay('active')).rejects.toThrow('keyboard')
  })

  it('never keeps what is typed into a password field', () => {
    const login = locator({ role: 'textbox', name: 'Login', sensitive: true })
    const secret = { kind: 'type', value: null, secret: true }
    const type = { kind: 'type', text: 'hunter' }
    expect(actionsFromCall(actCall(type, { focused: login }))).toEqual([secret])
    // A wrapper named by the ref does not say what the field in it is, and
    // text meant for a password field is one too, wherever it went.
    const wrapper = locator({ role: 'group', name: 'Login' })
    const withRef = (e2: LocatorBundle, focused?: LocatorBundle) =>
      actionsFromCall(
        actCall({ ...type, ref: 'e2' }, { e2, ...(focused && { focused }) }),
      )
    const focus = { kind: 'focus', locator: wrapper, forKeys: true }
    expect(withRef(wrapper, login)).toEqual([focus, secret])
    expect(withRef(login, wrapper)).toEqual([
      { ...focus, locator: login },
      secret,
    ])
    expect(withRef(wrapper)).toEqual([focus, secret])
    const pin = locator({ role: 'textbox', name: 'Password' })
    expect(actionsFromCall(actCall(type, { focused: pin }))).toEqual([secret])
  })

  it('does not keep text when it is not known where it went', () => {
    expect(actionsFromCall(actCall({ kind: 'type', text: 'hunter' }))).toEqual([
      { kind: 'type', value: null, secret: true },
    ])
  })

  it('keeps no single character pressed in a password field', () => {
    const focused = locator({ role: 'textbox', name: '', sensitive: true })
    const press = (key: string) =>
      actionsFromCall(actCall({ kind: 'press', key }, { focused }))
    expect(press('h')).toEqual([{ kind: 'type', value: null, secret: true }])
    expect(press('Shift+H')).toEqual([
      { kind: 'type', value: null, secret: true },
    ])
    expect(press('Enter')).toEqual([{ kind: 'press', key: 'Enter' }])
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
        readOnly: true,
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

  it('replays an address that is only written differently', () => {
    for (const url of [
      'https://example.com',
      'https://Example.COM/About',
      'https://x.test/my file?q=blue shoes',
      'https://x.test/café',
    ]) {
      expect(redactCachedAction({ kind: 'navigate', url })).toEqual({
        kind: 'navigate',
        url,
      })
    }
  })

  it('still withholds a credential in an address written differently', () => {
    for (const url of [
      'https://Example.com?token=abc123',
      'https://user:abc123@example.com',
      'https://x.test?q=password: abc123xyz',
      'https://x.test?q=sk-ant-api03-abc123aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ]) {
      const out = redactCachedAction({ kind: 'navigate', url })
      expect(out.secret).toBe(true)
      expect(out.url).not.toContain('abc123')
    }
  })
})

describe('ActionCacheRecorder', () => {
  it('replaces the old cache with the steps of a complete run', async () => {
    const store = createMemoryActionCacheStore()
    const scope = playbookScope('pb-1', '1. Save')
    await store.replaceScope(scope.scope, scope.version, [
      { kind: 'press', key: 'Escape' },
    ])
    const recorder = new ActionCacheRecorder(store)
    const recording = recorder.start('c1')
    recording.begin(scope)
    expect(recorder.isRecording('c1')).toBe(true)

    expect(
      recording.observe(
        actCall({ kind: 'click', ref: 'e1' }, { e1: locator() }),
      ),
    ).toEqual([0])
    expect(recording.observe(actCall({ kind: 'press', key: 'Enter' }))).toEqual(
      [1],
    )
    const before = await store.entries(scope.scope, scope.version)
    expect(before.map((entry) => entry.instruction)).toEqual(['Press Escape'])

    await recorder.finish(recording, true)
    expect(recorder.isRecording('c1')).toBe(false)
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
    const recording = recorder.start('c2')
    recording.begin(scope)
    recording.observe(actCall({ kind: 'click', ref: 'e1' }, { e1: locator() }))
    expect(
      recording.observe(actCall({ kind: 'drag_at', startX: 1 })),
    ).toBeNull()
    expect(recorder.isRecording('c2')).toBe(false)
    await recorder.finish(recording, true)
    expect(await store.entries(scope.scope, scope.version)).toEqual([])
  })

  it('keeps no steps of a run that uploaded a file', async () => {
    const store = createMemoryActionCacheStore()
    const scope = playbookScope('pb-5', 'steps')
    const recorder = new ActionCacheRecorder(store)
    const observe = (name: string, args = {}, readOnly = false) =>
      applyActionCache({
        call: {
          tool: { name, annotations: { readOnlyHint: readOnly } },
          args: { page: 4, ...args },
          recording,
        },
        result: { content: [], structuredContent: {} },
      } as unknown as Parameters<typeof applyActionCache>[0])
    const recording = recorder.start('c5')
    recording.begin(scope)

    // The call that started the recording, looks at the page, other work.
    await observe('playbook_run')
    await observe('snapshot', {}, true)
    await observe('dialog', { action: 'list' })
    await observe('python')
    await observe('act', { kind: 'press', key: 'Tab' })
    expect(recorder.isRecording('c5')).toBe(true)

    await observe('upload', { ref: 'e1', paths: ['cv.pdf'] })
    await observe('act', { kind: 'press', key: 'Enter' })
    await recorder.finish(recording, true)
    expect(await store.entries(scope.scope, scope.version)).toEqual([])
  })

  it('abandons when the run changes the page with another tool', () => {
    for (const name of ['evaluate', 'run', 'drop', 'fill_from_document']) {
      expect(
        actionsFromCall({
          toolName: name,
          args: { page: 4 },
          structured: {},
          isError: false,
        }),
      ).toBeNull()
    }
  })

  it('abandons when the run acts on a second page', () => {
    const store = createMemoryActionCacheStore()
    const recorder = new ActionCacheRecorder(store)
    const recording = recorder.start('c3')
    recording.begin(playbookScope('pb-3', 's'))
    recording.observe(actCall({ kind: 'press', key: 'Tab' }))
    recording.observe({
      ...actCall({ kind: 'press', key: 'Tab' }),
      args: { page: 9, kind: 'press', key: 'Tab' },
    })
    expect(recorder.isRecording('c3')).toBe(false)
  })

  it('goes by the tab that opened, not by the page an agent names too', () => {
    const recorder = new ActionCacheRecorder(createMemoryActionCacheStore())
    const opened = {
      toolName: 'tabs',
      args: { action: 'new', url: 'https://x.test/a', page: 4 },
      structured: { page: 9 },
      isError: false,
    }
    // As a second tab it ends the recording.
    const second = recorder.start('c6')
    second.begin(playbookScope('pb-6', 's'))
    second.observe(actCall({ kind: 'press', key: 'Tab' }))
    second.observe(opened)
    expect(second.isRecording).toBe(false)

    // As the run's first tab it is the one the steps after it are for.
    const first = recorder.start('c7')
    first.begin(playbookScope('pb-7', 's'))
    first.observe(opened)
    const key = { page: 9, kind: 'press', key: 'Tab' }
    expect(first.observe({ ...actCall(key), args: key })).toEqual([1])
    expect(first.isRecording).toBe(true)
  })

  it('abandons when the run opens a second tab', () => {
    const store = createMemoryActionCacheStore()
    const recorder = new ActionCacheRecorder(store)
    const recording = recorder.start('c-tabs')
    recording.begin(playbookScope('pb-tabs', 's'))
    const openTab = (page: number, url: string) => ({
      toolName: 'mcp__roo__tabs',
      args: { action: 'new', url },
      structured: { page },
      isError: false,
    })
    expect(recording.observe(openTab(4, 'https://app.example/a'))).toEqual([0])
    expect(recorder.isRecording('c-tabs')).toBe(true)
    // The first tab's page is the run's page, not a second one.
    expect(recording.observe(actCall({ kind: 'press', key: 'Tab' }))).toEqual([
      1,
    ])
    expect(recording.observe(openTab(9, 'https://app.example/b'))).toBeNull()
    expect(recorder.isRecording('c-tabs')).toBe(false)
  })

  it('keeps recording across read-only tabs queries', () => {
    const store = createMemoryActionCacheStore()
    const recorder = new ActionCacheRecorder(store)
    const recording = recorder.start('c-tabs-read')
    recording.begin(playbookScope('pb-tabs-read', 's'))
    expect(recording.observe(actCall({ kind: 'press', key: 'Tab' }))).toEqual([
      0,
    ])
    expect(
      recording.observe({
        toolName: 'mcp__roo__tabs',
        args: { action: 'active' },
        structured: { action: 'active', page: { pageId: 9 } },
        isError: false,
      }),
    ).toBeNull()
    expect(recorder.isRecording('c-tabs-read')).toBe(true)
    expect(recording.observe(actCall({ kind: 'press', key: 'Enter' }))).toEqual(
      [1],
    )
  })

  it('shifts later skipped and rewritten steps after an earlier removal', async () => {
    const store = createMemoryActionCacheStore()
    const scope = playbookScope('pb-remove', 'steps')
    const press = (...keys: string[]): CachedAction[] =>
      keys.map((key) => ({ kind: 'press', key }))
    await store.replaceScope(
      scope.scope,
      scope.version,
      press('A', 'B', 'C', 'D', 'E'),
    )
    const recorder = new ActionCacheRecorder(store)
    const recording = recorder.start('c-remove')
    recording.resumeAt(scope, 1, { skippable: true })
    recording.replay(scope.scope, 2)
    recording.resumeAt(scope, 3, { skippable: true })
    recording.replay(scope.scope, 4)
    recording.resumeAt(scope, 4)
    recording.observe(actCall({ kind: 'press', key: 'X' }))
    await recorder.finish(recording, true)
    const keys = (await store.entries(scope.scope, scope.version)).map(
      (entry) => (entry.action as { key?: string }).key,
    )
    expect(keys).toEqual(['A', 'C', 'X'])
  })

  it('records nothing for failed calls', () => {
    const recorder = new ActionCacheRecorder(createMemoryActionCacheStore())
    const recording = recorder.start('c4')
    recording.begin(playbookScope('pb-4', 's'))
    expect(
      recording.observe({
        ...actCall({ kind: 'press', key: 'Tab' }),
        isError: true,
      }),
    ).toBeNull()
    expect(recorder.isRecording('c4')).toBe(true)
  })
})

describe('writing recorded steps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roo-action-cache-'))
  afterAll(async () => {
    closeDb()
    await rm(dir, { recursive: true, force: true })
  })
  const press = (...keys: string[]): CachedAction[] =>
    keys.map((key) => ({ kind: 'press', key }))

  for (const kind of ['database', 'memory']) {
    it(`replaces from a step on, or that step only (${kind})`, async () => {
      if (kind === 'database') initializeDb({ dbPath: join(dir, 'roo.sqlite') })
      const store =
        kind === 'database'
          ? dbActionCacheStore
          : createMemoryActionCacheStore()
      const keys = async (version = 'v') =>
        (await store.entries('s', version)).map((entry) => entry.action.key)

      await store.replaceScope('s', 'v', press('A', 'B', 'C', 'D'))
      await store.replaceScope('other', 'v', press('O'))
      await store.writeSteps('s', 'v', 1, press('X'), { keepRest: true })
      expect(await keys()).toEqual(['A', 'X', 'C', 'D'])
      await store.writeSteps('s', 'v', 2, press('Y'))
      expect(await keys()).toEqual(['A', 'X', 'Y'])
      expect(await store.entries('other', 'v')).toHaveLength(1)

      // The steps before are gone, or are those of the edited playbook.
      await store.writeSteps('s', 'v', 5, press('Z'))
      expect(await keys()).toEqual(['A', 'X', 'Y'])
      // A stale step is removed and the later steps close the gap.
      await store.removeStep('s', 'v', 1)
      expect(await keys()).toEqual(['A', 'Y'])
      await store.removeStep('s', 'other-version', 0)
      expect(await keys()).toEqual(['A', 'Y'])
      await store.replaceScope('s', 'v2', press('N'))
      await store.writeSteps('s', 'v', 0, press('Z'))
      expect(await keys('v2')).toEqual(['N'])
    })
  }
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
    const recording = recorder.start('run-1')
    recorder.start('run-2')
    expect(
      await beginScheduledActionCache('run-1', 'Check my inbox', {
        store,
        recorder,
      }),
    ).toBeUndefined()
    expect(recorder.isRecording('run-1')).toBe(true)
    recording.observe(actCall({ kind: 'press', key: 'Enter' }))
    await recorder.finish(recording, true)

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
    recorder.start('c9')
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
