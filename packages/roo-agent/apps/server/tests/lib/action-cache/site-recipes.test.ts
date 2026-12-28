/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { CachedAction } from '@roo/browser-mcp/action-cache/cached-action'
import type { LocatorBundle } from '@roo/browser-mcp/action-cache/locator'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import { createSiteRecipesEffect } from '../../../src/api/services/mcp/effects/site-recipes'
import { ActionCacheRecorder } from '../../../src/lib/action-cache/action-cache-recorder'
import {
  createMemoryActionCacheStore,
  dbActionCacheStore,
} from '../../../src/lib/action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../../../src/lib/action-cache/replay-tool'
import {
  createDbSiteRecipeStore,
  createMemorySiteRecipeStore,
  MAX_RECIPES_PER_ORIGIN,
  recipeScope,
} from '../../../src/lib/action-cache/site-recipe-store'
import {
  isSubmitLikeStep,
  matchScore,
  redactRecipeAction,
  requestKeywords,
  SiteRecipeRecorder,
  valueInRequest,
} from '../../../src/lib/action-cache/site-recipes'
import { closeDb, initializeDb } from '../../../src/lib/db'

const SHOP = 'https://shop.test'
const MAIL = 'https://mail.test'

function locator(over: Partial<LocatorBundle> = {}): LocatorBundle {
  return {
    role: 'button',
    name: 'Search',
    css: '#search',
    urlPattern: `${SHOP}/`,
    ...over,
  }
}

function nav(url: string, page = 1) {
  return {
    toolName: 'mcp__roo__navigate',
    args: { page, url },
    structured: { page, url },
    isError: false,
  }
}

function act(
  args: Record<string, unknown>,
  locators: Record<string, LocatorBundle> = {},
  page = 1,
) {
  return {
    toolName: 'act',
    args: { page, ...args },
    structured: { kind: args.kind, locators },
    isError: false,
  }
}

const searchBox = locator({ role: 'textbox', name: 'Search', css: '#q' })
const searchButton = locator()

/** A clean three-step search on the shop. */
function shopSearch(recorder: SiteRecipeRecorder, conversation: string) {
  recorder.observe(conversation, nav(`${SHOP}/`))
  recorder.observe(
    conversation,
    act({ kind: 'fill', ref: 'e1', value: 'running shoes' }, { e1: searchBox }),
  )
  recorder.observe(
    conversation,
    act({ kind: 'click', ref: 'e2' }, { e2: searchButton }),
  )
}

describe('requestKeywords and matchScore', () => {
  it('keeps content words only, never secrets or digit codes', () => {
    expect(
      requestKeywords('Please search for running shoes on the shop site'),
    ).toEqual(['running', 'search', 'shoe', 'shop'])
    const words = requestKeywords(
      'log in with code 482913 and card 4111 1111 1111 1111 then check orders',
    )
    expect(words.some((word) => /\d{4,}/.test(word))).toBe(false)
    expect(words).toContain('order')
  })

  it('matches similar requests and rejects a single shared word', () => {
    const recipe = requestKeywords('search for running shoes')
    expect(
      matchScore(recipe, requestKeywords('search running shoes in blue')),
    ).toBeGreaterThan(0)
    expect(matchScore(recipe, requestKeywords('search the weather'))).toBe(0)
    expect(matchScore(['inbox'], ['inbox'])).toBe(1)
    expect(matchScore([], ['inbox'])).toBe(0)
  })
})

describe('redactRecipeAction', () => {
  it('drops password values, digit codes and text typed after a sensitive focus', () => {
    expect(
      redactRecipeAction({
        kind: 'fill',
        locator: locator({ role: 'textbox', name: 'Password' }),
        value: 'hunter2',
      }),
    ).toMatchObject({ value: null, secret: true })
    expect(
      redactRecipeAction({
        kind: 'fill',
        locator: locator({ role: 'textbox', name: 'Enter it' }),
        value: '482 913',
      }),
    ).toMatchObject({ value: null, secret: true })
    expect(
      redactRecipeAction(
        { kind: 'type', value: 'plain words' },
        locator({ role: 'textbox', name: 'Card', sensitive: true }),
      ),
    ).toMatchObject({ value: null, secret: true })
  })

  it('keeps ordinary text', () => {
    expect(
      redactRecipeAction({
        kind: 'fill',
        locator: searchBox,
        value: 'running shoes',
      }),
    ).toMatchObject({ value: 'running shoes' })
  })
})

describe('typed text and submit steps', () => {
  it('keeps a typed value only when the request contains it word for word', () => {
    const request = 'search for running shoes, size 42'
    expect(valueInRequest('Running  Shoes', request)).toBe(true)
    expect(valueInRequest('size 42', request)).toBe(true)
    expect(valueInRequest('shoe', request)).toBe(false)
    expect(valueInRequest('hello', request)).toBe(false)
    expect(valueInRequest('', request)).toBe(false)
  })

  it('treats send, pay, order, delete buttons and Enter as submitting', () => {
    const click = (name: string, role = 'button') => ({
      kind: 'click' as const,
      locator: locator({ name, role }),
    })
    expect(isSubmitLikeStep(click('Place order'))).toBe(true)
    expect(isSubmitLikeStep(click('Send'))).toBe(true)
    expect(isSubmitLikeStep(click('Pay now'))).toBe(true)
    expect(isSubmitLikeStep(click('Delete message', 'menuitem'))).toBe(true)
    expect(isSubmitLikeStep(click('Checkout', 'link'))).toBe(true)
    expect(isSubmitLikeStep({ kind: 'press', key: 'Enter' })).toBe(true)
    expect(isSubmitLikeStep(click('Search'))).toBe(false)
    expect(isSubmitLikeStep(click('Orders', 'link'))).toBe(false)
    expect(isSubmitLikeStep(click('Send', 'textbox'))).toBe(false)
    expect(isSubmitLikeStep({ kind: 'press', key: 'Tab' })).toBe(false)
  })

  it('treats a line break typed into a one-line field as submitting', () => {
    expect(isSubmitLikeStep({ kind: 'type', value: 'thanks everyone\n' })).toBe(
      true,
    )
    expect(isSubmitLikeStep({ kind: 'type', value: 'thanks everyone' })).toBe(
      false,
    )
    const field = (tag: string) =>
      locator({ role: 'textbox', name: 'Message', tag })
    expect(
      isSubmitLikeStep({
        kind: 'fill',
        locator: field('input'),
        value: 'thanks everyone\n',
      }),
    ).toBe(true)
    expect(
      isSubmitLikeStep({
        kind: 'fill',
        locator: field('textarea'),
        value: 'line one\nline two',
      }),
    ).toBe(false)
  })
})

describe('submit steps nobody can name', () => {
  it('stops before a button that is only an icon', () => {
    const click = (over: Partial<LocatorBundle>) => ({
      kind: 'click' as const,
      locator: locator({ name: '', ...over }),
    })
    expect(isSubmitLikeStep(click({ tag: 'button' }))).toBe(true)
    expect(isSubmitLikeStep(click({ text: '➤' }))).toBe(true)
    expect(isSubmitLikeStep(click({ text: 'Next' }))).toBe(false)
    expect(isSubmitLikeStep(click({ name: '2', role: 'link' }))).toBe(false)
    expect(isSubmitLikeStep(click({ role: 'textbox', tag: 'input' }))).toBe(
      false,
    )
    expect(isSubmitLikeStep(click({ role: 'checkbox', tag: 'input' }))).toBe(
      false,
    )
  })
})

describe('submit steps that type a line end', () => {
  it('stops before typing that presses Enter', () => {
    const step = (
      kind: 'type' | 'fill',
      value: string | null,
      locator?: LocatorBundle,
    ) => isSubmitLikeStep({ kind, value, ...(locator && { locator }) })
    expect(step('type', 'Happy birthday\n')).toBe(true)
    expect(step('fill', 'Happy birthday\r\n')).toBe(true)
    expect(step('type', 'Happy birthday')).toBe(false)
    expect(step('fill', null)).toBe(false)
  })

  it('replays multi-line text into a textarea or rich-text field', () => {
    const text = 'Line one\nLine two'
    const textarea = locator({
      name: 'Message',
      role: 'textbox',
      tag: 'textarea',
    })
    const editor = locator({ name: 'Note', role: 'textbox', tag: 'div' })
    const input = locator({ name: 'Subject', role: 'textbox', tag: 'input' })
    expect(
      isSubmitLikeStep({ kind: 'fill', value: text, locator: textarea }),
    ).toBe(false)
    expect(
      isSubmitLikeStep({ kind: 'fill', value: text, locator: editor }),
    ).toBe(false)
    expect(
      isSubmitLikeStep({ kind: 'fill', value: text, locator: input }),
    ).toBe(true)
    expect(
      isSubmitLikeStep(
        { kind: 'type', value: text },
        { kind: 'focus', locator: editor, forKeys: true },
      ),
    ).toBe(false)
    expect(
      isSubmitLikeStep(
        { kind: 'type', value: text },
        { kind: 'focus', locator: input, forKeys: true },
      ),
    ).toBe(true)
  })
})

describe('submit steps on sites in any language', () => {
  const click = (name: string, role = 'button') => ({
    kind: 'click' as const,
    locator: locator({ name, role }),
  })

  it('knows every button that sends, buys, deletes or signs up', () => {
    const names = [
      ...['Reply', 'Subscribe', 'Agree and subscribe', 'Sign up', 'Sign-up'],
      ...['Unsubscribe', 'Cancel subscription', 'Complete booking'],
      ...['Complete reservation', 'Place bid', 'Share', 'Comment', 'Discard'],
      ...['Move to trash', 'Empty trash', 'Create account', 'Donate'],
      ...['Enviar', 'Comprar ahora', 'Eliminar', 'Responder', 'Excluir'],
      ...['Senden', 'Jetzt kaufen', 'Löschen', 'Lo\u0308schen', 'Bestätigen'],
      ...['Envoyer', 'Acheter', "S'abonner", 'S’inscrire', 'Répondre'],
      ...['Invia', 'Acquista ora', 'Verzenden', 'Wyślij', 'Gönder'],
      ...['送信', '送信する', '购买', '立即購買', '보내기', '결제하기'],
      ...['Отправить', 'Удалить', 'Надіслати', 'إرسال', 'שליחה', 'भेजें'],
    ]
    expect(names.filter((name) => !isSubmitLikeStep(click(name)))).toEqual([])
  })

  it('still replays the buttons that only look around', () => {
    const names = [
      ...['Search', 'Next', 'Filter', 'Shared with me', 'Comments', 'Replies'],
      ...['Buscar', 'Siguiente', 'Suchen', 'Weiter', 'Rechercher', 'Suivant'],
      ...['Cerca', 'Zoeken', 'Szukaj', 'Ara', '検索', '搜索', '검색', 'Поиск'],
    ]
    expect(names.filter((name) => isSubmitLikeStep(click(name)))).toEqual([])
  })
})

describe('SiteRecipeRecorder', () => {
  it('saves typed text the request did not ask for as a placeholder', async () => {
    const cache = createMemoryActionCacheStore()
    const store = createMemorySiteRecipeStore(cache)
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('t1', 'reply to the landlord on the shop messages')
    recorder.observe('t1', nav(`${SHOP}/messages`))
    recorder.observe(
      't1',
      act(
        { kind: 'fill', ref: 'e1', value: 'I will pay on Friday, sorry' },
        { e1: searchBox },
      ),
    )
    recorder.observe(
      't1',
      act({ kind: 'click', ref: 'e2' }, { e2: locator({ name: 'Send' }) }),
    )
    const [recipe] = await recorder.finish('t1', true)
    if (!recipe) throw new Error('expected a recipe')
    const steps = await store.steps(recipe.id)
    expect(steps[1]).toMatchObject({ kind: 'fill', value: null })
    expect(steps[1]?.secret).toBeUndefined()
    expect(JSON.stringify(steps)).not.toContain('Friday')
    expect(recipe.summary).not.toContain('Friday')
    expect(recipe.summary).toContain('[value needed]')
    expect(recipe.summary).toContain('replay stops before it')
  })

  it('saves a completed run per origin, keyed by the request keywords', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c1', 'search for running shoes')
    shopSearch(recorder, 'c1')
    // Another site in the same run is its own segment.
    recorder.observe('c1', nav(`${MAIL}/inbox`))
    recorder.observe(
      'c1',
      act(
        { kind: 'click', ref: 'e3' },
        {
          e3: locator({ name: 'Compose', urlPattern: `${MAIL}/inbox` }),
        },
      ),
    )
    const saved = await recorder.finish('c1', true)
    expect(saved.map((recipe) => recipe.origin).sort()).toEqual([MAIL, SHOP])
    const shop = saved.find((recipe) => recipe.origin === SHOP)
    expect(shop).toMatchObject({
      requestKey: 'running search shoe',
      stepCount: 3,
    })
    expect(shop?.summary).toContain('Click button "Search"')
    // The search term was in the request, so it is kept.
    expect(shop?.summary).toContain('Type "running shoes" into')
    expect(recorder.isActive('c1')).toBe(false)
  })

  it('saves nothing for a stopped or failed run', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c2', 'search for running shoes')
    shopSearch(recorder, 'c2')
    expect(await recorder.finish('c2', false)).toEqual([])
    expect(store.recipes.size).toBe(0)
  })

  it('needs two steps including an element-level one', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c3', 'search for running shoes')
    recorder.observe('c3', nav(`${SHOP}/`))
    recorder.observe('c3', act({ kind: 'press', key: 'Enter' }))
    recorder.observe('c3', nav(`${MAIL}/`))
    recorder.observe(
      'c3',
      act({ kind: 'click', ref: 'e1' }, { e1: locator({ urlPattern: MAIL }) }),
    )
    // shop: navigate + press (no element); mail: navigate + click (saved).
    const saved = await recorder.finish('c3', true)
    expect(saved.map((recipe) => recipe.origin)).toEqual([MAIL])
  })

  it('drops only the segment a coordinate step or mark tainted', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c4', 'search for running shoes')
    shopSearch(recorder, 'c4')
    recorder.observe('c4', act({ kind: 'click_at', x: 4, y: 9 }))
    recorder.observe(
      'c4',
      act({ kind: 'click', ref: 'e5' }, { e5: locator({ name: 'Buy' }) }),
    )
    // Navigating gives a known state again: a clean segment starts.
    recorder.observe('c4', nav(`${MAIL}/`))
    recorder.observe(
      'c4',
      act({ kind: 'click', ref: 'e1' }, { e1: locator({ urlPattern: MAIL }) }),
    )
    const saved = await recorder.finish('c4', true)
    expect(saved.map((recipe) => recipe.origin)).toEqual([MAIL])
  })

  it('treats a playbook replay or a script on the page as untracked', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c5', 'search for running shoes')
    shopSearch(recorder, 'c5')
    recorder.observe('c5', {
      toolName: 'evaluate',
      args: { page: 1, expression: 'x()' },
      structured: {},
      isError: false,
    })
    expect(await recorder.finish('c5', true)).toEqual([])

    recorder.begin('c6', 'search for running shoes')
    shopSearch(recorder, 'c6')
    // Read-only tools change nothing.
    recorder.observe('c6', {
      toolName: 'snapshot',
      args: { page: 1 },
      structured: {},
      isError: false,
      readOnly: true,
    })
    expect(await recorder.finish('c6', true)).toHaveLength(1)
  })

  it('records nothing for a conversation that never began', async () => {
    const recorder = new SiteRecipeRecorder(createMemorySiteRecipeStore())
    shopSearch(recorder, 'nobody')
    expect(await recorder.finish('nobody', true)).toEqual([])
  })

  it('hints matching recipes once per origin, and drops failing ones', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c7', 'search for running shoes')
    shopSearch(recorder, 'c7')
    const [recipe] = await recorder.finish('c7', true)
    if (!recipe) throw new Error('expected a recipe')

    recorder.begin('c8', 'search running shoes in blue')
    expect(await recorder.hint('c8', 'act', `${SHOP}/`)).toBeUndefined()
    const hint = await recorder.hint('c8', 'navigate', `${SHOP}/x`)
    expect(hint?.recipes.map((each) => each.id)).toEqual([recipe.id])
    expect(hint?.text).toContain('playbook_replay with recipe=<id>')
    expect(hint?.text).toContain(recipe.id)
    expect(await recorder.hint('c8', 'snapshot', `${SHOP}/`)).toBeUndefined()

    recorder.begin('c9', 'check the weather forecast')
    expect(await recorder.hint('c9', 'navigate', `${SHOP}/`)).toBeUndefined()

    // Every step is listed, one per line, not cut to one summary.
    expect(hint?.text).toContain('1. Go to https://shop.test/')
    expect(hint?.text).toContain('3. Click button "Search"')

    await store.recordOutcome(recipe.id, 'failure')
    await store.recordOutcome(recipe.id, 'failure')
    recorder.begin('c10', 'search running shoes')
    expect(await recorder.hint('c10', 'navigate', `${SHOP}/`)).toBeUndefined()
  })
})

describe('site recipe store', () => {
  it('replaces the recipe for the same request and caps each origin', async () => {
    const cache = createMemoryActionCacheStore()
    const store = createMemorySiteRecipeStore(cache)
    const actions: CachedAction[] = [
      { kind: 'navigate', url: `${SHOP}/` },
      { kind: 'click', locator: locator() },
    ]
    const first = await store.save({
      origin: SHOP,
      requestKey: 'shoe',
      summary: 's',
      actions,
    })
    const again = await store.save({
      origin: SHOP,
      requestKey: 'shoe',
      summary: 's2',
      actions: [...actions, { kind: 'press', key: 'Enter' }],
    })
    expect(again.id).toBe(first.id)
    expect(again.stepCount).toBe(3)
    expect(await cache.entries(recipeScope(first.id), '')).toHaveLength(3)

    for (let i = 0; i < MAX_RECIPES_PER_ORIGIN + 2; i++) {
      await store.save({
        origin: SHOP,
        requestKey: `key${i}`,
        summary: 's',
        actions,
      })
    }
    expect(await store.forOrigin(SHOP)).toHaveLength(MAX_RECIPES_PER_ORIGIN)
    // The oldest went first, with its cached steps.
    expect(await store.get(first.id)).toBeUndefined()
    expect(await cache.entries(recipeScope(first.id), '')).toHaveLength(0)
  })
})

/** A page that is always at `url` and has no elements. */
function fakeSession(url: string): BrowserSession {
  const runtime = {
    evaluate: async ({ expression }: { expression: string }) =>
      expression === 'location.href' ? { result: { value: url } } : {},
    getProperties: async () => ({ result: [] }),
    releaseObjectGroup: async () => ({}),
  }
  return {
    pages: {
      getSession: async () => ({ session: { Runtime: runtime } }),
      getInfo: () => ({ url }),
    },
  } as unknown as BrowserSession
}

describe('playbook_replay with a site recipe', () => {
  async function setup() {
    const cache = createMemoryActionCacheStore()
    const recipes = createMemorySiteRecipeStore(cache)
    const recipe = await recipes.save({
      origin: SHOP,
      requestKey: 'running search shoe',
      summary: 's',
      actions: [
        { kind: 'click', locator: locator() },
        { kind: 'press', key: 'Enter' },
      ],
    })
    const tool = createPlaybookReplayTool(
      { conversationId: 'chat-1' },
      {
        cache,
        recipes,
        recorder: new ActionCacheRecorder(cache),
      },
    )
    return { cache, recipes, recipe, tool }
  }

  it('works outside a scheduled run and stops cleanly on a missing target', async () => {
    const { recipes, recipe, tool } = await setup()
    const result = await executeTool(
      tool,
      { page: 1, recipe: recipe.id },
      { session: fakeSession(`${SHOP}/`) },
    )
    expect(result.isError).toBeUndefined()
    const text = JSON.stringify(result.content)
    expect(text).toContain('Reused steps from a previous visit')
    expect(text).toContain('continue the task with the normal browser tools')
    expect(result.structuredContent).toMatchObject({
      replay: {
        source: 'site_recipe',
        recipe: recipe.id,
        completed: false,
        stoppedAt: { step: 1, reason: 'needs_model' },
      },
    })
    expect((await recipes.get(recipe.id))?.failureCount).toBe(1)
  })

  it('stops before a submitting step and lists what remains', async () => {
    const { cache, recipes } = await setup()
    const recipe = await recipes.save({
      origin: SHOP,
      requestKey: 'order shoe',
      summary: 's',
      actions: [
        { kind: 'click', locator: locator({ name: 'Place order' }) },
        { kind: 'press', key: 'Enter' },
      ],
    })
    const tool = createPlaybookReplayTool(
      { conversationId: 'chat-2' },
      { cache, recipes, recorder: new ActionCacheRecorder(cache) },
    )
    const result = await executeTool(
      tool,
      { page: 1, recipe: recipe.id },
      { session: fakeSession(`${SHOP}/`) },
    )
    expect(result.isError).toBeUndefined()
    const text = JSON.stringify(result.content)
    expect(text).toContain('Stopped before step 1')
    expect(text).toContain('otherwise ask the user first')
    expect(text).toContain('1. Click button \\"Place order\\"')
    expect(text).toContain('2. Press Enter')
    expect(result.structuredContent).toMatchObject({
      replay: {
        completed: false,
        steps: [],
        stoppedAt: { step: 1, reason: 'needs_confirmation' },
      },
    })
    // Held back is not a failure; the recipe stays on offer.
    expect(await recipes.get(recipe.id)).toMatchObject({
      failureCount: 0,
      offered: true,
    })

    // Resuming at the submitting step does not perform it either.
    const resumed = await executeTool(
      tool,
      { page: 1, recipe: recipe.id, resumeFrom: 2 },
      { session: fakeSession(`${SHOP}/`) },
    )
    expect(resumed.structuredContent).toMatchObject({
      replay: { stoppedAt: { step: 2, reason: 'needs_confirmation' } },
    })

    // In Full access it decides for itself instead of asking the user.
    const full = await executeTool(
      tool,
      { page: 1, recipe: recipe.id },
      { session: fakeSession(`${SHOP}/`), fullAccess: true },
    )
    const fullText = JSON.stringify(full.content)
    expect(fullText).not.toMatch(/ask the user/i)
    expect(fullText).toContain('decide yourself')
  })

  it('stops at typed text the recipe did not keep', async () => {
    const { cache, recipes } = await setup()
    const recipe = await recipes.save({
      origin: SHOP,
      requestKey: 'message landlord',
      summary: 's',
      actions: [
        { kind: 'fill', locator: searchBox, value: null },
        { kind: 'click', locator: locator({ name: 'Send' }) },
      ],
    })
    const tool = createPlaybookReplayTool(
      { conversationId: 'chat-3' },
      { cache, recipes, recorder: new ActionCacheRecorder(cache) },
    )
    const result = await executeTool(
      tool,
      { page: 1, recipe: recipe.id },
      { session: fakeSession(`${SHOP}/`) },
    )
    const text = JSON.stringify(result.content)
    expect(text).toContain('was not saved with the recipe')
    expect(text).toContain('1. Type \\"[value needed]\\" into textbox')
    expect(result.structuredContent).toMatchObject({
      replay: { stoppedAt: { step: 1, reason: 'needs_value' } },
    })

    const full = await executeTool(
      tool,
      { page: 1, recipe: recipe.id },
      { session: fakeSession(`${SHOP}/`), fullAccess: true },
    )
    const fullText = JSON.stringify(full.content)
    expect(fullText).not.toMatch(/ask the user/i)
    expect(fullText).toContain('value this request gives')
  })

  it('refuses a page on another site and an unknown recipe', async () => {
    const { recipe, tool } = await setup()
    const elsewhere = await executeTool(
      tool,
      { page: 1, recipe: recipe.id },
      { session: fakeSession(`${MAIL}/`) },
    )
    expect(elsewhere.isError).toBe(true)
    expect(JSON.stringify(elsewhere.content)).toContain(SHOP)
    const unknown = await executeTool(
      tool,
      { page: 1, recipe: 'r-missing' },
      { session: fakeSession(`${SHOP}/`) },
    )
    expect(unknown.isError).toBe(true)
  })
})

describe('site recipes dispatch effect', () => {
  it('records steps and appends the hint to the first navigate result', async () => {
    const store = createMemorySiteRecipeStore()
    const recorder = new SiteRecipeRecorder(store)
    recorder.begin('c11', 'search for running shoes')
    shopSearch(recorder, 'c11')
    await recorder.finish('c11', true)

    recorder.begin('c12', 'search running shoes')
    const effect = createSiteRecipesEffect(recorder)
    const result = await effect({
      call: {
        tool: { name: 'navigate', annotations: {} },
        args: { page: 2, url: `${SHOP}/` },
        context: { session: fakeSession(`${SHOP}/`) },
        lease: { conversationId: 'c12' },
      } as never,
      result: {
        content: [{ type: 'text', text: 'navigated' }],
        structuredContent: { page: 2, url: `${SHOP}/` },
      },
      durationMs: 1,
    })
    expect(JSON.stringify(result?.content)).toContain('[site recipes]')
    expect(result?.structuredContent).toMatchObject({
      url: `${SHOP}/`,
      siteRecipes: [{ stepCount: 3 }],
    })

    recorder.begin('c13', 'search running shoes')
    const full = await effect({
      call: {
        tool: { name: 'navigate', annotations: {} },
        args: { page: 2, url: `${SHOP}/` },
        context: { session: fakeSession(`${SHOP}/`), fullAccess: true },
        lease: { conversationId: 'c13' },
      } as never,
      result: {
        content: [{ type: 'text', text: 'navigated' }],
        structuredContent: { page: 2, url: `${SHOP}/` },
      },
      durationMs: 1,
    })
    const fullHint = JSON.stringify(full?.content)
    expect(fullHint).toContain('[site recipes]')
    expect(fullHint).not.toMatch(/ask the user/i)
  })
})

describe('site recipe store on SQLite', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  it('clears every recipe with its steps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-site-recipes-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const store = createDbSiteRecipeStore(dbActionCacheStore)
    const actions: CachedAction[] = [
      { kind: 'navigate', url: `${SHOP}/` },
      { kind: 'click', locator: locator() },
    ]
    const one = await store.save({
      origin: SHOP,
      requestKey: 'running shoe',
      summary: 's',
      actions,
    })
    await store.save({
      origin: MAIL,
      requestKey: 'inbox',
      summary: 's',
      actions,
    })
    expect(await store.count()).toBe(2)
    expect(await store.steps(one.id)).toHaveLength(2)

    expect(await store.clearAll()).toBe(2)
    expect(await store.count()).toBe(0)
    expect(await store.steps(one.id)).toEqual([])
  })

  it('saves, counts outcomes, replaces by request and deletes with its steps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-site-recipes-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const store = createDbSiteRecipeStore(dbActionCacheStore)
    const actions: CachedAction[] = [
      { kind: 'navigate', url: `${SHOP}/` },
      { kind: 'click', locator: locator() },
    ]
    const saved = await store.save({
      origin: SHOP,
      requestKey: 'running shoe',
      summary: 'Go → Click',
      actions,
    })
    expect(saved).toMatchObject({ origin: SHOP, stepCount: 2, offered: true })
    expect(
      await dbActionCacheStore.entries(recipeScope(saved.id), ''),
    ).toHaveLength(2)

    await store.recordOutcome(saved.id, 'success')
    await store.recordOutcome(saved.id, 'failure')
    await store.recordOutcome(saved.id, 'failure')
    expect(await store.get(saved.id)).toMatchObject({
      successCount: 1,
      failureCount: 2,
      offered: false,
    })

    // A fresh recording of the same request starts over.
    const again = await store.save({
      origin: SHOP,
      requestKey: 'running shoe',
      summary: 'Go → Click',
      actions,
    })
    expect(again).toMatchObject({
      id: saved.id,
      failureCount: 0,
      offered: true,
    })
    expect(await store.forOrigin(SHOP)).toHaveLength(1)

    await store.delete(saved.id)
    expect(await store.forOrigin(SHOP)).toHaveLength(0)
    expect(
      await dbActionCacheStore.entries(recipeScope(saved.id), ''),
    ).toHaveLength(0)
  })
})
