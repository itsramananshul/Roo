import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import type { UIMessage } from 'ai'
import { createMemoryRoutes } from '../../../src/api/routes/memory'
import { createPlaybookRoutes } from '../../../src/api/routes/playbooks'
import {
  ActionCacheRecorder,
  playbookScope,
} from '../../../src/lib/action-cache/action-cache-recorder'
import { dbActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../../../src/lib/action-cache/replay-tool'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbMemoryStore } from '../../../src/lib/memory/memory-store'
import { dbPlaybookStore } from '../../../src/lib/playbooks/playbook-store'
import {
  createPlaybookRunTool,
  createPlaybookSaveTool,
  createSiteNotesTool,
} from '../../../src/lib/playbooks/playbook-tools'

const tempDirs: string[] = []

afterEach(async () => {
  closeDb()
  await Promise.all(
    tempDirs.map((dir) =>
      rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  )
  tempDirs.length = 0
})

function useTempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'roo-playbook-routes-'))
  tempDirs.push(dir)
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
}

const MESSAGES = [
  {
    id: 'u1',
    role: 'user',
    parts: [{ type: 'text', text: 'Check my GitHub notifications' }],
  },
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      {
        type: 'tool-navigate',
        toolCallId: 't1',
        state: 'output-available',
        input: { page: 1, url: 'https://github.com/notifications' },
        output: { content: [{ type: 'text', text: 'ok' }] },
      },
      { type: 'text', text: 'You have 3 notifications.' },
    ],
  },
] as unknown as UIMessage[]

const conversations = {
  get: async (id: string) =>
    id === 'conv-1'
      ? ({
          id,
          messages: MESSAGES,
          targetType: 'browseros',
          lastMessagedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        } as const)
      : null,
}

function json(body: unknown) {
  return {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

describe('playbook routes', () => {
  test('CRUD with conflict, domain and secret checks', async () => {
    useTempDb()
    const app = createPlaybookRoutes()

    const created = await app.request('/', {
      method: 'POST',
      ...json({ name: 'Expenses', steps: '1. Open the page' }),
    })
    expect(created.status).toBe(201)
    const playbook = (await created.json()) as { id: string; kind: string }
    expect(playbook.kind).toBe('skill')

    const duplicate = await app.request('/', {
      method: 'POST',
      ...json({ name: 'expenses', steps: '1.' }),
    })
    expect(duplicate.status).toBe(409)

    const noDomain = await app.request('/', {
      method: 'POST',
      ...json({ name: 'Rules', kind: 'site', steps: '1.' }),
    })
    expect(noDomain.status).toBe(400)

    const secret = await app.request('/', {
      method: 'POST',
      ...json({ name: 'Login', steps: '1. Type password: hunter2!' }),
    })
    expect(secret.status).toBe(422)

    const patched = await app.request(`/${playbook.id}`, {
      method: 'PATCH',
      ...json({ steps: '1. Edited' }),
    })
    expect(((await patched.json()) as { steps: string }).steps).toBe(
      '1. Edited',
    )

    const listed = await app.request('/?kind=skill')
    expect(
      ((await listed.json()) as { playbooks: unknown[] }).playbooks,
    ).toHaveLength(1)

    expect(
      (await app.request(`/${playbook.id}`, { method: 'DELETE' })).status,
    ).toBe(200)
    expect(
      (await app.request(`/${playbook.id}`, { method: 'DELETE' })).status,
    ).toBe(404)
  })

  test('records a playbook from a stored conversation', async () => {
    useTempDb()
    const app = createPlaybookRoutes({ recorder: { conversations } })

    const first = await app.request('/from-conversation', {
      method: 'POST',
      ...json({ conversationId: 'conv-1', messageId: 'a1' }),
    })
    expect(first.status).toBe(201)
    const recorded = (await first.json()) as {
      name: string
      steps: string
      sourceConversationId: string
    }
    expect(recorded.name).toBe('Check my GitHub notifications')
    expect(recorded.sourceConversationId).toBe('conv-1')
    expect(recorded.steps).toContain('1. Open https://github.com/notifications')

    // Saving twice keeps both under distinct names.
    const second = await app.request('/from-conversation', {
      method: 'POST',
      ...json({ conversationId: 'conv-1' }),
    })
    expect(((await second.json()) as { name: string }).name).toBe(
      'Check my GitHub notifications (2)',
    )

    const missing = await app.request('/from-conversation', {
      method: 'POST',
      ...json({ conversationId: 'nope' }),
    })
    expect(missing.status).toBe(404)
  })
})

describe('playbook from a live conversation', () => {
  const LIVE: UIMessage[] = [
    ...MESSAGES,
    {
      id: 'u2',
      role: 'user',
      parts: [{ type: 'text', text: 'Now open my pull requests' }],
    },
    {
      id: 'a2',
      role: 'assistant',
      parts: [
        {
          type: 'tool-navigate',
          toolCallId: 't2',
          state: 'output-available',
          input: { page: 1, url: 'https://github.com/pulls' },
          output: { content: [{ type: 'text', text: 'ok' }] },
        },
        { type: 'text', text: 'Here are your pull requests.' },
      ],
    },
  ] as unknown as UIMessage[]
  const live = {
    get: async (id: string) =>
      id === 'conv-live'
        ? ({
            id,
            messages: LIVE,
            targetType: 'browseros',
            lastMessagedAt: 1,
            createdAt: 1,
            updatedAt: 1,
          } as const)
        : null,
  }

  test('stops at a message known by a client id, via the fork hint', async () => {
    useTempDb()
    const app = createPlaybookRoutes({ recorder: { conversations: live } })

    const saved = await app.request('/from-conversation', {
      method: 'POST',
      ...json({
        conversationId: 'conv-live',
        messageId: 'client-generated-id',
        hint: {
          role: 'assistant',
          text: 'You have 3 notifications.',
          occurrence: 0,
        },
      }),
    })
    expect(saved.status).toBe(201)
    const { steps } = (await saved.json()) as { steps: string }
    expect(steps).toContain('https://github.com/notifications')
    expect(steps).not.toContain('https://github.com/pulls')
  })

  test('refuses an anchor it cannot resolve instead of recording everything', async () => {
    useTempDb()
    const app = createPlaybookRoutes({ recorder: { conversations: live } })

    const noHint = await app.request('/from-conversation', {
      method: 'POST',
      ...json({ conversationId: 'conv-live', messageId: 'client-only' }),
    })
    expect(noHint.status).toBe(404)

    const wrongText = await app.request('/from-conversation', {
      method: 'POST',
      ...json({
        conversationId: 'conv-live',
        messageId: 'client-only',
        hint: { role: 'assistant', text: 'Something else', occurrence: 0 },
      }),
    })
    expect(wrongText.status).toBe(404)
    expect(((await wrongText.json()) as { error: string }).error).toContain(
      'message is not saved',
    )
  })
})

describe('memory routes', () => {
  test('accept kind and scope and refuse secrets', async () => {
    useTempDb()
    const app = createMemoryRoutes()

    const rule = await app.request('/notes', {
      method: 'POST',
      ...json({
        text: 'Open PRs in the Files tab',
        kind: 'site_rule',
        scope: 'https://www.github.com/pulls',
      }),
    })
    expect(rule.status).toBe(201)
    const note = (await rule.json()) as { id: string; scope: string }
    expect(note.scope).toBe('github.com')

    const unscoped = await app.request('/notes', {
      method: 'POST',
      ...json({ text: 'Sort by newest', kind: 'site_rule' }),
    })
    expect(unscoped.status).toBe(400)

    const secret = await app.request('/notes', {
      method: 'POST',
      ...json({ text: 'My verification code is 482913' }),
    })
    expect(secret.status).toBe(422)
    expect(((await secret.json()) as { error: string }).error).toContain(
      'one-time',
    )

    const clearScope = await app.request(`/notes/${note.id}`, {
      method: 'PATCH',
      ...json({ scope: null }),
    })
    expect(clearScope.status).toBe(400)

    const person = await app.request('/notes', {
      method: 'POST',
      ...json({ text: 'Maya Chen is my design lead', kind: 'person' }),
    })
    expect(person.status).toBe(201)

    const byKind = await app.request('/notes?kind=person')
    const listed = (await byKind.json()) as { notes: Array<{ kind: string }> }
    expect(listed.notes.map((n) => n.kind)).toEqual(['person'])
  })
})

describe('playbook agent tools', () => {
  const ctx = {} as never
  const response = {} as never

  test('save, run and site_notes work against the stores', async () => {
    useTempDb()
    const scope = {
      conversationId: 'conv-1',
      getBrowserContext: () => ({
        activeTab: { id: 1, url: 'https://docs.github.com/en/actions' },
      }),
    }

    const save = createPlaybookSaveTool(scope)
    const saved = await save.handler(
      {
        name: 'GitHub docs tips',
        steps: '1. Use the version picker',
        kind: 'site',
      },
      ctx,
      response,
    )
    expect(saved?.isError).toBeUndefined()
    expect(JSON.stringify(saved)).toContain('docs.github.com')

    const refused = await save.handler(
      { name: 'Login', steps: 'password: hunter2!', kind: 'skill' },
      ctx,
      response,
    )
    expect(refused?.isError).toBe(true)

    await dbMemoryStore.addNote({
      text: 'Prefer the dark theme docs',
      kind: 'site_rule',
      scope: 'github.com',
    })
    const notes = await createSiteNotesTool(scope).handler({}, ctx, response)
    const text = JSON.stringify(notes)
    expect(text).toContain('Prefer the dark theme docs')
    expect(text).toContain('Use the version picker')

    const run = createPlaybookRunTool(scope)
    const ran = await run.handler({ name: 'github docs' }, ctx, response)
    expect(JSON.stringify(ran)).toContain('Use the version picker')
    const unknown = await run.handler({ name: 'order pizza' }, ctx, response)
    expect(unknown?.isError).toBe(true)
  })

  test('a site playbook never leads to replaying a skill', async () => {
    useTempDb()
    const recorder = new ActionCacheRecorder(dbActionCacheStore)
    const scope = { conversationId: 'c', getBrowserContext: () => undefined }
    const run = createPlaybookRunTool(scope, { recorder })
    const site = await dbPlaybookStore.create({
      name: 'GitHub',
      kind: 'site',
      domain: 'github.com',
      steps: '1. Open PRs as drafts',
    })
    const skill = await dbPlaybookStore.create({
      name: 'Delete old GitHub branches',
      kind: 'skill',
      steps: '1. Delete them',
    })
    const cached = playbookScope(skill.id, skill.steps)
    await dbActionCacheStore.replaceScope(cached.scope, cached.version, [
      { kind: 'press', key: 'Delete' },
    ])

    recorder.start('c')
    await run.handler({ name: 'GitHub' }, ctx, response)
    expect(recorder.isRecording('c')).toBe(false)

    // Steps an older version saved for the site playbook are not offered.
    const old = playbookScope(site.id, site.steps)
    await dbActionCacheStore.replaceScope(old.scope, old.version, [
      { kind: 'navigate', url: 'https://github.com/' },
    ])
    const again = await run.handler({ name: 'GitHub' }, ctx, response)
    expect(JSON.stringify(again)).not.toContain('playbook_replay')

    const pressed: string[] = []
    const page = {
      Runtime: { evaluate: async () => ({ result: { value: '' } }) },
    }
    const session = {
      pages: {
        getSession: async () => ({ session: page }),
        getInfo: () => undefined,
      },
      input: () => ({ press: async (key: string) => pressed.push(key) }),
    } as unknown as BrowserSession
    const replayed = await executeTool(
      createPlaybookReplayTool(scope, { recorder }),
      { page: 1, name: 'GitHub' },
      { session },
    )
    expect(replayed.isError).toBe(true)
    expect(pressed).toEqual([])
  })

  test('site_notes gives no rules when the chat or settings turn memory off', async () => {
    useTempDb()
    const scope = {
      conversationId: 'conv-1',
      getBrowserContext: () => ({
        activeTab: { id: 1, url: 'https://github.com/org/repo' },
      }),
    }
    await createPlaybookSaveTool(scope).handler(
      { name: 'GitHub', steps: '1. Open the PR', kind: 'site' },
      ctx,
      response,
    )
    await dbMemoryStore.addNote({
      text: 'Open pull requests as drafts',
      kind: 'site_rule',
      scope: 'github.com',
    })
    await dbMemoryStore.addNote({
      text: 'When a click fails, stop and tell me',
      kind: 'site_rule',
      scope: 'github.com',
    })

    const off = await createSiteNotesTool({
      ...scope,
      memoryAllowed: false,
    }).handler({}, ctx, response)
    expect(JSON.stringify(off)).toContain('Open the PR')
    expect(JSON.stringify(off)).not.toContain('Open pull requests as drafts')
    expect(JSON.stringify(off)).not.toContain('stop and tell me')

    const on = await createSiteNotesTool({
      ...scope,
      memoryAllowed: true,
    }).handler({}, ctx, response)
    expect(JSON.stringify(on)).toContain('Open pull requests as drafts')
    expect(JSON.stringify(on)).not.toContain('stop and tell me')

    await dbMemoryStore.updateSettings({ notesEnabled: false })
    const settingsOff = await createSiteNotesTool({
      ...scope,
      memoryAllowed: true,
    }).handler({}, ctx, response)
    expect(JSON.stringify(settingsOff)).toContain('Open the PR')
    expect(JSON.stringify(settingsOff)).not.toContain(
      'Open pull requests as drafts',
    )
  })

  test('replacing a playbook without a domain keeps its site', async () => {
    useTempDb()
    const scope = {
      conversationId: 'conv-1',
      getBrowserContext: () => ({
        activeTab: { id: 1, url: 'https://news.example.org/x' },
      }),
    }
    const save = createPlaybookSaveTool(scope)
    await save.handler(
      {
        name: 'GitHub reviews',
        steps: '1. Open the PRs',
        kind: 'site',
        domain: 'github.com',
      },
      ctx,
      response,
    )
    const replaced = await save.handler(
      {
        name: 'GitHub reviews',
        steps: '1. Open the PRs as drafts',
        kind: 'site',
        replace: true,
      },
      ctx,
      response,
    )
    expect(replaced?.isError).toBeUndefined()
    expect(JSON.stringify(replaced)).toContain('github.com')
    expect(JSON.stringify(replaced)).not.toContain('news.example.org')
    const site = await dbPlaybookStore.findByName('GitHub reviews', 'site')
    expect(site?.playbook.domain).toBe('github.com')

    await save.handler(
      {
        name: 'GitHub reviews',
        steps: '1. Open the PRs as drafts',
        kind: 'site',
        domain: '',
        replace: true,
      },
      ctx,
      response,
    )
    expect(
      (await dbPlaybookStore.findByName('GitHub reviews', 'site'))?.playbook
        .domain,
    ).toBe('github.com')

    await dbPlaybookStore.create({
      name: 'Skill with site',
      kind: 'skill',
      domain: 'github.com',
      steps: '1. Check the PRs',
    })
    await save.handler(
      {
        name: 'Skill with site',
        steps: '1. Check the open PRs',
        kind: 'skill',
        replace: true,
      },
      ctx,
      response,
    )
    const skill = await dbPlaybookStore.findByName('Skill with site', 'skill')
    expect(skill?.playbook.domain).toBe('github.com')
  })
})
