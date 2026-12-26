/**
 * @license
 * Copyright 2026 Roo contributors
 */

import type { CdpConnection } from '@roo/browser-core/core/connection'
import { PageUiTracker } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { createFakeBrowser } from '@roo/browser-mcp/tools/fake-browser.test-support'
import { executeTool, type ToolContext } from '@roo/browser-mcp/tools/framework'
import {
  ActionCacheRecorder,
  playbookScope,
} from '../../../src/lib/action-cache/action-cache-recorder'
import { createMemoryActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../../../src/lib/action-cache/replay-tool'

const PAGE_URL = 'https://shop.example/list'

type Handler = (params: unknown, sessionId: string) => void

/** What a button of the test page does; a confirm() waits for its answer. */
export type OnClick = (
  id: string,
  confirm: (message: string) => Promise<boolean>,
) => Promise<void> | void

/**
 * A page of buttons (id and label) with a playbook that clicks `steps` one
 * after the other, replayed through the real tool, driver and dialog tracker.
 */
export async function replayPage(
  buttons: Record<string, string>,
  steps: string[],
  onClick: OnClick,
) {
  const body = Object.entries(buttons)
    .map(
      ([id, label]) => `<button id="${id}" data-ref="${id}">${label}</button>`,
    )
    .join('')
  const fake = createFakeBrowser({ [PAGE_URL]: body })
  const page = fake.open(PAGE_URL)
  const document = fake.pages.get(page)?.document as Document
  Object.defineProperty(document, 'readyState', { value: 'complete' })

  const handlers = new Map<string, Handler>()
  const connection = {
    connectionEpoch: () => 0,
    onSessionEvent: (event: string, handler: Handler) => {
      handlers.set(event, handler)
      return () => {}
    },
    Target: { on: () => () => {}, setDiscoverTargets: async () => {} },
  } as unknown as CdpConnection
  const pageUi = new PageUiTracker(connection)
  pageUi.bindPage(page, 'S1', 'T1')
  let answer: (accept: boolean) => void = () => {}
  const confirm = (message: string) =>
    new Promise<boolean>((resolve) => {
      answer = (accept) => {
        handlers.get('Page.javascriptDialogClosed')?.({}, 'S1')
        resolve(accept)
      }
      handlers.get('Page.javascriptDialogOpening')?.(
        { type: 'confirm', message, url: PAGE_URL, hasBrowserHandler: false },
        'S1',
      )
    })

  const base = fake.session
  const elementOf = async (backendNodeId: number) => {
    const { session: cdp } = await base.pages.getSession(page)
    const { object } = await cdp.DOM.resolveNode({ backendNodeId })
    const called = await cdp.Runtime.callFunctionOn({
      objectId: object.objectId,
      functionDeclaration: 'function(){return [this.id,this.textContent]}',
      returnByValue: true,
    })
    return called.result.value as [string, string]
  }
  const session = {
    ...base,
    pageUi,
    pages: {
      ...base.pages,
      getSession: async (id: number) => {
        const target = await base.pages.getSession(id)
        const getPartialAXTree = async (args: { backendNodeId: number }) => {
          const [, name] = await elementOf(args.backendNodeId)
          const { backendNodeId } = args
          const role = { value: 'button' }
          return {
            nodes: [
              {
                nodeId: '1',
                backendDOMNodeId: backendNodeId,
                role,
                name: { value: name },
              },
            ],
          }
        }
        const { session: cdp } = target
        const DOM = { ...cdp.DOM, scrollIntoViewIfNeeded: async () => {} }
        const Accessibility = { getPartialAXTree }
        return { ...target, session: { ...cdp, DOM, Accessibility } }
      },
    },
    input: () => ({
      clickBackendNode: async (node: number) => {
        await onClick((await elementOf(node))[0], confirm)
      },
      click: async (ref: string) => {
        await onClick(ref, confirm)
        return { reached: true }
      },
    }),
  } as unknown as BrowserSession

  const store = createMemoryActionCacheStore()
  const recorder = new ActionCacheRecorder(store)
  recorder.start('c1')
  const { scope, version } = playbookScope('pb', '1. Do it')
  await store.replaceScope(
    scope,
    version,
    steps.map((id) => ({
      kind: 'click',
      locator: {
        role: 'button',
        name: buttons[id] ?? id,
        css: `#${id}`,
        urlPattern: PAGE_URL,
      },
    })),
  )
  const playbook = { id: 'pb', name: 'List', steps: '1. Do it' } as never
  const tool = createPlaybookReplayTool(
    { conversationId: 'c1' },
    {
      cache: store,
      recorder,
      playbooks: { findByName: async () => ({ match: 'exact', playbook }) },
    },
  )
  return {
    page,
    session,
    recorder,
    answer: (accept: boolean) => answer(accept),
    replay: async (
      args: Record<string, unknown> = {},
      ctx: Partial<ToolContext> = {},
    ) => {
      const result = await executeTool(
        tool,
        { page, name: 'List', ...args },
        { session, ...ctx },
      )
      const text = result.content
        .map((item) => ('text' in item ? item.text : ''))
        .join('\n')
      return { text, structured: result.structuredContent }
    },
  }
}
