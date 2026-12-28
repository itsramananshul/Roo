import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { ToolDefinition } from '@roo/browser-mcp/tools/framework'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { buildComputeToolSet } from '../../../src/tools/compute/ai-sdk-tools'
import { codeCheckDescription } from '../../../src/tools/compute/checker'
import {
  type ApprovalCall,
  CodeApproval,
} from '../../../src/tools/compute/code-approval'
import { computeServerToolFactories } from '../../../src/tools/compute/mcp-tools'
import { pythonDescription } from '../../../src/tools/compute/python-tool'
import type { ComputeContext } from '../../../src/tools/compute/result'

let broker: AskUserBroker
let approval: CodeApproval

beforeEach(() => {
  broker = new AskUserBroker()
  approval = new CodeApproval({ broker, confined: false })
})
afterEach(() => approval.close())

const RUN = { action: 'run', code: '1 + 1' }

function call(options: Partial<ApprovalCall> = {}): {
  ran: ComputeContext[]
  result: Promise<{ text: string; isError?: boolean }>
} {
  const ran: ComputeContext[] = []
  const result = (options.approval ?? approval).run(
    { tool: 'python', args: RUN, accessMode: 'auto', ...options },
    { conversationId: 'chat', ...options.ctx },
    async (ctx) => {
      ran.push(ctx)
      return { text: 'ran' }
    },
  )
  return { ran, result }
}

async function answer(approved: boolean, text?: string) {
  await Bun.sleep(5)
  expect(broker.list()).toHaveLength(1)
  const [request] = broker.list()
  expect(request).toMatchObject({ kind: 'approval', conversationId: 'chat' })
  broker.answer(request?.id ?? '', { approved, text })
  return request
}

describe('running code where it is not confined', () => {
  for (const accessMode of ['auto', 'manual'] as const) {
    it(`asks first in ${accessMode}, once for the whole run`, async () => {
      const first = call({ accessMode })
      const second = call({ accessMode, tool: 'plot', args: {} })
      const request = await answer(true)
      expect(request?.question).toContain('your computer')
      expect((await first.result).text).toBe('ran')
      expect((await second.result).text).toBe('ran')

      expect((await call({ accessMode }).result).text).toBe('ran')
      const check = call({ accessMode, tool: 'code_check', args: {} })
      expect((await check.result).text).toBe('ran')
      expect(broker.list()).toEqual([])
    })
  }

  it('asks again once the run has ended', async () => {
    const first = call()
    await answer(true)
    await first.result
    broker.withdrawConversation('chat')
    const next = call()
    await answer(false)
    expect((await next.result).isError).toBe(true)
  })

  for (const accessMode of ['auto', 'manual'] as const) {
    it(`a no holds for the rest of the run in ${accessMode}, and only for that run`, async () => {
      const first = call({ accessMode })
      await answer(false, 'use the web')
      expect(first.ran).toEqual([])
      for (const { ran, result } of [
        first,
        call({ accessMode }),
        call({ accessMode, tool: 'filesystem_bash', args: {} }),
      ]) {
        const refused = await result
        expect(refused.isError).toBe(true)
        expect(refused.text).toContain('said no')
        expect(refused.text).toContain('use the web')
        expect(ran).toEqual([])
      }
      expect(broker.list()).toEqual([])
      // Full access asks nobody, so an earlier no does not count there.
      expect((await call({ accessMode: 'full' }).result).text).toBe('ran')

      broker.withdrawConversation('chat')
      const next = call({ accessMode })
      await answer(true)
      expect((await next.result).text).toBe('ran')
    })
  }

  it('keeps a no that came while no call was waiting', async () => {
    await call({ ctx: { callBudgetMs: 20 } }).result
    const [request] = broker.list()
    broker.answer(request?.id ?? '', { approved: false })
    expect((await call().result).text).toContain('said no')
    expect(broker.list()).toEqual([])
  })

  it('refuses at once when nobody is there to answer', async () => {
    for (const accessMode of ['auto', 'manual'] as const) {
      const { ran, result } = call({ accessMode, attended: false })
      expect((await result).text).toContain('nobody is there to answer')
      expect(ran).toEqual([])
    }
    const full = call({ accessMode: 'full', attended: false })
    expect((await full.result).text).toBe('ran')
    expect(broker.list()).toEqual([])
  })

  it('never asks in Full access, without a mode, or where code is confined', async () => {
    const confined = new CodeApproval({ broker, confined: true })
    for (const options of [
      { accessMode: 'full' as const },
      { accessMode: undefined },
      { approval: confined },
      { args: { action: 'wait' } },
      { args: { action: 'restart' } },
      { tool: 'math', args: {} },
    ]) {
      const { ran, result } = call(options)
      expect((await result).text).toBe('ran')
      expect(ran).toHaveLength(1)
    }
    expect(broker.list()).toEqual([])
    confined.close()
  })

  it('asks for the shell and file changes even where Python is confined', async () => {
    const mac = new CodeApproval({ broker, confined: true })
    for (const tool of [
      'filesystem_bash',
      'filesystem_write',
      'filesystem_edit',
    ]) {
      const changing = { approval: mac, tool, args: {} }
      const asked = call({ ...changing, accessMode: 'manual' })
      await answer(false)
      expect((await asked.result).text).toContain('The user said no')
      expect(asked.ran).toEqual([])
      const full = call({ ...changing, accessMode: 'full' })
      expect((await full.result).text).toBe('ran')
      broker.withdrawConversation('chat')
    }
    mac.close()
  })

  it('switching to Full access lets the waiting call go on, but is no yes for later', async () => {
    const waiting = call()
    await Bun.sleep(5)
    approval.allowForFullAccess('chat')
    expect((await waiting.result).text).toBe('ran')
    expect(broker.list()).toEqual([])

    // The user's own yes stays.
    const own = call()
    await answer(true)
    await own.result
    approval.allowForFullAccess('chat')
    expect((await call().result).text).toBe('ran')
  })

  it('hands back before the client gives up, and keeps a later yes', async () => {
    const early = call({ ctx: { callBudgetMs: 20 } })
    const waiting = await early.result
    const [request] = broker.list()
    expect(waiting.isError).toBe(true)
    expect(waiting.text).toContain(`ask_user_wait with id "${request?.id}"`)
    expect(early.ran).toEqual([])

    broker.answer(request?.id ?? '', { approved: true })
    expect((await call().result).text).toBe('ran')
  })

  it('takes the time spent asking off the call budget', async () => {
    const { ran, result } = call({ ctx: { callBudgetMs: 5_000 } })
    await Bun.sleep(60)
    await answer(true)
    await result
    expect(ran[0]?.callBudgetMs).toBeLessThan(4_960)
    expect(ran[0]?.callBudgetMs).toBeGreaterThan(1_000)
  })

  it('stopping one of two calls leaves the other waiting for the answer', async () => {
    const stop = new AbortController()
    const stopped = call({ ctx: { signal: stop.signal } })
    const other = call()
    await Bun.sleep(5)
    stop.abort()
    expect((await stopped.result).isError).toBe(true)
    await answer(true)
    expect((await other.result).text).toBe('ran')
    expect(stopped.ran).toEqual([])
  })

  it('Stop closes the question and runs nothing', async () => {
    const stop = new AbortController()
    const { ran, result } = call({ ctx: { signal: stop.signal } })
    await Bun.sleep(5)
    stop.abort()
    expect((await result).isError).toBe(true)
    expect(ran).toEqual([])
    expect(broker.list()).toEqual([])
  })
})

describe('the served tools', () => {
  it('ask before the native agent runs Python', async () => {
    const tools = buildComputeToolSet(
      { conversationId: 'chat', accessMode: 'auto' },
      approval,
    )
    const result = tools.python?.execute?.(RUN, {
      toolCallId: '1',
      messages: [],
    } as never) as Promise<{ text: string }>
    await answer(false)
    expect((await result).text).toContain('said no')
  })

  it('ask before a CLI agent runs Python, but not an outside client', () => {
    const python = (getAccessMode?: () => ChatAccessMode) =>
      computeServerToolFactories(approval)
        .map((factory) =>
          factory({ conversationId: 'chat', getAccessMode } as never),
        )
        .find((tool) => tool?.name === 'python') as ToolDefinition
    const run = (tool: ToolDefinition, args: object) =>
      tool.handler(args as never, {} as never, {} as never)
    return (async () => {
      const asked = run(
        python(() => 'manual'),
        RUN,
      )
      await answer(false)
      expect(JSON.stringify(await asked)).toContain('said no')
      await run(python(), { action: 'wait' })
      expect(broker.list()).toEqual([])
    })()
  })
})

describe('what the descriptions promise', () => {
  it('is confinement only where there is some', () => {
    expect(pythonDescription(true)).toContain('no network access')
    expect(codeCheckDescription(true)).toContain('runs confined (no network')
    for (const text of [
      pythonDescription(false),
      codeCheckDescription(false),
    ]) {
      expect(text).toContain('not confined')
      expect(text).not.toMatch(/no network|cannot write|runs confined/)
    }
  })
})
