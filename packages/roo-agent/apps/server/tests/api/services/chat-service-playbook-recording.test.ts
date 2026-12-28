/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which steps a playbook keeps from a chat. The chat service, its runs, the
 * tool dispatcher, the playbook tools and the database are the real ones;
 * only the agent's turn and the page are scripted.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CachedAction } from '@roo/browser-mcp/action-cache/cached-action'
import {
  defineTool,
  type ToolDefinition,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import type { UIMessageChunk } from 'ai'
import { z } from 'zod/v4'
import {
  clearGoal,
  finishGoal,
  getGoal,
  setGoal,
} from '../../../src/agent/goals'
import { ChatService } from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import { dispatchBrowserTool } from '../../../src/api/services/mcp/browser-tool-dispatch'
import type { HydratedChatRequest } from '../../../src/api/types'
import {
  playbookScope,
  type RecordingScope,
} from '../../../src/lib/action-cache/action-cache-recorder'
import { dbActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../../../src/lib/action-cache/replay-tool'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbPlaybookStore } from '../../../src/lib/playbooks/playbook-store'
import { createPlaybookRunTool } from '../../../src/lib/playbooks/playbook-tools'

const act = defineTool({
  name: 'act',
  description: 'A browser step.',
  input: z.object({
    page: z.number(),
    kind: z.string(),
    key: z.string().optional(),
  }),
  handler: async () => textResult('done'),
})

interface Turn {
  message: string
  signal: AbortSignal
  /** playbook_run, as the agent calls it. */
  run(name?: string): Promise<unknown>
  /** playbook_replay, as the agent calls it. */
  replay(resumeFrom?: number): Promise<unknown>
  /** One browser step the agent does itself. */
  press(key: string): Promise<unknown>
  /** A step a replay cannot repeat. */
  drag(): Promise<unknown>
}

/** What one turn does; the returned text is its reply. */
type Script = (turn: Turn) => Promise<string | UIMessageChunk[]>

/**
 * How a turn ends when an external agent refuses to go on or reaches its turn
 * limit: the provider has no reason of its own for either.
 */
const GAVE_UP: UIMessageChunk[] = [{ type: 'finish', finishReason: 'other' }]

describe('the steps a playbook keeps', () => {
  let dir: string
  let conversationId: string
  let runs: ConversationRuns
  let service: ChatService
  let script: Script[]
  let scope: RecordingScope
  /** Keys the page got from a replay, and how it answers one. */
  let replayed: string[]
  let onKey: (key: string) => void | Promise<void>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-playbook-recording-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    conversationId = crypto.randomUUID()
    script = []
    replayed = []
    onKey = () => {}
    const playbook = await dbPlaybookStore.create({
      name: 'Report',
      kind: 'skill',
      steps: '1. Make the report',
    })
    scope = playbookScope(playbook.id, playbook.steps)
    runs = new ConversationRuns()
    service = new ChatService({
      conversationRuns: runs,
      browser: { listPages: async () => [] },
      browserMcp: {},
      sessionStore: { get: () => undefined },
    } as never)
    const internals = service as unknown as { runTurn: unknown }
    internals.runTurn = async (
      request: HydratedChatRequest,
      _isAcp: boolean,
      signal: AbortSignal,
    ) => {
      const next = script.shift()
      if (!next) throw new Error(`no turn for "${request.message}"`)
      return new ReadableStream<UIMessageChunk>({
        start(controller) {
          const work = async () => {
            controller.enqueue({
              type: 'start',
              messageId: crypto.randomUUID(),
            })
            const reply = await next(turnFor(request.message, signal))
            const chunks: UIMessageChunk[] =
              typeof reply === 'string'
                ? [
                    { type: 'text-start', id: 't' },
                    { type: 'text-delta', id: 't', delta: reply },
                    { type: 'text-end', id: 't' },
                    { type: 'finish', finishReason: 'stop' },
                  ]
                : reply
            for (const chunk of chunks) controller.enqueue(chunk)
            controller.close()
          }
          // A stopped turn's stream is already closed.
          void work().catch(() => undefined)
        },
      })
    }
  })

  afterEach(async () => {
    await service.stop(conversationId)
    if (getGoal(conversationId)) {
      clearGoal(conversationId)
      await settled()
    }
    closeDb()
    await rm(dir, { recursive: true, force: true })
  })

  const page = {
    pages: {
      getInfo: () => ({ url: 'https://site.test/' }),
      getTabId: () => undefined,
      getSession: async () => ({
        session: {
          Runtime: {
            evaluate: async () => ({
              result: {
                value: { readyState: 'complete', url: 'https://site.test/' },
              },
            }),
          },
        },
      }),
    },
    input: () => ({
      press: async (key: string) => {
        await onKey(key)
        replayed.push(key)
      },
    }),
  }

  function turnFor(message: string, signal: AbortSignal): Turn {
    const call = (tool: ToolDefinition, args: Record<string, unknown>) =>
      dispatchBrowserTool({
        tool,
        args,
        context: { session: page as never, signal },
        lease: { conversationId } as never,
        run: runs.activeRun(conversationId),
        readOnly: false,
        source: 'chat',
        tabGroups: { addCreatedPages: () => {} } as never,
      })
    return {
      message,
      signal,
      run: (name = 'Report') =>
        call(createPlaybookRunTool({ conversationId } as never), { name }),
      replay: (resumeFrom) =>
        call(createPlaybookReplayTool({ conversationId }), {
          page: 1,
          name: 'Report',
          ...(resumeFrom && { resumeFrom }),
        }),
      press: (key) => call(act, { page: 1, kind: 'press', key }),
      drag: () => call(act, { page: 1, kind: 'drag_at' }),
    }
  }

  /** Sends a message and waits for the run to be over. */
  async function send(message: string, ...turns: Script[]): Promise<void> {
    script.push(...turns)
    const response = await service.processMessage(
      {
        conversationId,
        message,
        target: { type: 'browseros', providerId: 'openai' },
        provider: 'openai',
        model: 'gpt-5',
        persist: false,
        memoryEnabled: false,
      } as unknown as HydratedChatRequest,
      new AbortController().signal,
    )
    expect(response.status).toBe(200)
    await response.text()
    await settled()
  }

  /** The run settles right after its stream closes. */
  const settled = () => Bun.sleep(20)

  const save = (...keys: string[]) =>
    dbActionCacheStore.replaceScope(
      scope.scope,
      scope.version,
      keys.map((key): CachedAction => ({ kind: 'press', key })),
    )
  const saved = async (of = scope) =>
    (await dbActionCacheStore.entries(of.scope, of.version)).map(
      (entry) => entry.action.key ?? '[secret]',
    )

  /** The agent's part of a run it does itself, step by step. */
  const steps =
    (...keys: string[]): Script =>
    async (turn) => {
      for (const key of keys) await turn.press(key)
      return 'Done.'
    }
  const firstRun =
    (reply: string | UIMessageChunk[], ...keys: string[]): Script =>
    async (turn) => {
      await turn.run()
      await steps(...keys)(turn)
      return reply
    }

  it('are those of its run, not of the next request', async () => {
    await send('run Report', firstRun('Done.', 'A', 'B'))
    expect(await saved()).toEqual(['A', 'B'])
    await send('now delete that mail', steps('Delete'))
    expect(await saved()).toEqual(['A', 'B'])
  })

  for (const stopAt of ['A', 'B', 'C']) {
    it(`do not change when the replay is stopped at ${stopAt}`, async () => {
      await save('A', 'B', 'C', 'D')
      let stopping: Promise<boolean> | undefined
      let ended: Promise<unknown> | undefined
      onKey = (key) => {
        if (key === stopAt) stopping = service.stop(conversationId)
      }
      await send('run Report', async (turn) => {
        await turn.run()
        // The call itself is given up at once; the replay unwinds after it.
        ended = turn.replay().catch(() => undefined)
        await ended
        return 'Done.'
      })
      await stopping
      await ended
      await Bun.sleep(300)
      expect(replayed.at(-1)).toBe(stopAt)

      await send('now delete that mail', steps('Delete'))
      expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
    })
  }

  it('do not come from a playbook_run that ends after Stop', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const recordUse = dbPlaybookStore.recordUse
    let late: Promise<unknown> | undefined
    dbPlaybookStore.recordUse = async (id) => {
      await held
      return recordUse(id)
    }
    try {
      const sending = send('run Report', async (turn) => {
        late = turn.run().catch(() => undefined)
        await late
        return 'Done.'
      })
      await Bun.sleep(20)
      await service.stop(conversationId)
      await sending
      await send('now delete that mail', async (turn) => {
        release()
        await late
        await settled()
        await turn.press('Delete')
        return 'Done.'
      })
    } finally {
      dbPlaybookStore.recordUse = recordUse
    }
    expect(await saved()).toEqual([])
  })

  describe('after a first run that was cut off', () => {
    const failed: UIMessageChunk[] = [{ type: 'error', errorText: 'no credit' }]
    const cutShort: UIMessageChunk[] = [
      { type: 'finish', finishReason: 'length' },
    ]
    const endings: Array<[string, string | UIMessageChunk[]]> = [
      ['a failure', failed],
      ['the length limit', cutShort],
      ['a refusal or turn limit', GAVE_UP],
      ['a question', 'Which month should I use?'],
      ['a question with options', 'Which month?\n\n- May\n- June'],
      ['a question in Japanese', 'どの月ですか？'],
    ]
    for (const [name, ending] of endings) {
      it(`are none after ${name}, and the next full run is kept`, async () => {
        await send('run Report', firstRun(ending, 'A', 'B'))
        expect(await saved()).toEqual([])
        // The rest alone is not the playbook either, asked for again or not.
        await send('go on', firstRun('Done.', 'C', 'D'))
        expect(await saved()).toEqual([])
        await send('run Report', firstRun('Done.', 'A', 'B', 'C', 'D'))
        expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
      })
    }

    it('are none after Stop', async () => {
      await send('run Report', async (turn) => {
        await firstRun('', 'A', 'B')(turn)
        void service.stop(conversationId)
        return 'Done.'
      })
      expect(await saved()).toEqual([])
    })

    it('are none when the goal could not be reached', async () => {
      setGoal(conversationId, 'run Report')
      await send('go', async (turn) => {
        await firstRun('', 'A', 'B')(turn)
        finishGoal(conversationId, 'blocked', 'The site is down')
        return 'The site is down.'
      })
      expect(await saved()).toEqual([])
    })
  })

  it('are kept when a reply only mentions a question mark', async () => {
    const reply = 'Saved https://site.test/?month=5 and "Ready?" is archived.'
    await send('run Report', firstRun(reply, 'A', 'B'))
    expect(await saved()).toEqual(['A', 'B'])
  })

  it('are kept across the turns of one goal', async () => {
    setGoal(conversationId, 'run Report')
    await send('go', firstRun('More to do.', 'A', 'B'), async (turn) => {
      await steps('C', 'D')(turn)
      finishGoal(conversationId, 'complete')
      return 'Done.'
    })
    expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
  })

  it('end where a message queued for the next turn begins', async () => {
    await send(
      'run Report',
      async (turn) => {
        await turn.run()
        runs.enqueueSteer(conversationId, 'then delete that mail')
        return steps('A', 'B')(turn)
      },
      steps('Delete'),
    )
    expect(await saved()).toEqual(['A', 'B'])
  })

  it('are none when a queued message joins the running turn', async () => {
    await send('run Report', async (turn) => {
      await firstRun('', 'A')(turn)
      runs.enqueueSteer(conversationId, 'and delete that mail')
      const drain = service as unknown as {
        drainSteers(run: { conversationId: string }): string[]
      }
      expect(drain.drainSteers({ conversationId })).toHaveLength(1)
      return steps('B', 'Delete')(turn)
    })
    expect(await saved()).toEqual([])
  })

  it('are none when "steer now" cuts the turn short', async () => {
    await send(
      'run Report',
      async (turn) => {
        await firstRun('', 'A')(turn)
        const steer = runs.enqueueSteer(conversationId, 'stop that, delete it')
        expect(runs.steerNow(conversationId, steer?.id ?? '')).toMatchObject({
          interrupted: true,
        })
        return 'Done.'
      },
      steps('Delete'),
    )
    expect(await saved()).toEqual([])
  })

  it('are none when the playbook is asked for again halfway', async () => {
    await send('run Report', async (turn) => {
      await firstRun('', 'A', 'B')(turn)
      return firstRun('Done.', 'C', 'D')(turn)
    })
    expect(await saved()).toEqual([])
  })

  it('are kept for each of two playbooks in one request', async () => {
    const other = await dbPlaybookStore.create({
      name: 'Backup',
      kind: 'skill',
      steps: '1. Back up',
    })
    await send('run Report, then Backup', async (turn) => {
      await firstRun('', 'A', 'B')(turn)
      await turn.run('Backup')
      return steps('C')(turn)
    })
    expect(await saved()).toEqual(['A', 'B'])
    expect(await saved(playbookScope(other.id, other.steps))).toEqual(['C'])
  })

  it('are none once the playbook is deleted during its run', async () => {
    const id = scope.scope.slice('playbook:'.length)
    await send('run Report', async (turn) => {
      await firstRun('', 'A')(turn)
      await dbPlaybookStore.delete(id)
      return steps('B', 'C')(turn)
    })
    expect(await saved()).toEqual([])
  })

  describe('after a replay stopped at a step', () => {
    beforeEach(async () => {
      await save('A', 'B', 'C', 'D')
      onKey = (key) => {
        if (key === 'B') throw new Error('the page did not answer')
      }
    })
    const replayThen =
      (reply: string | UIMessageChunk[], ...keys: string[]): Script =>
      async (turn) => {
        await turn.run()
        await turn.replay()
        await steps(...keys)(turn)
        return reply
      }

    it('are the new ones from there once the run is complete', async () => {
      await send('run Report', replayThen('Done.', 'X', 'Y'))
      expect(await saved()).toEqual(['A', 'X', 'Y'])
    })

    it('stay as they were when the run then fails', async () => {
      const failed: UIMessageChunk[] = [{ type: 'error', errorText: 'offline' }]
      await send('run Report', replayThen(failed, 'B'))
      expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
      // The next run still does all of them.
      onKey = () => {}
      replayed = []
      await send('run Report', replayThen('Done.'))
      expect(replayed).toEqual(['A', 'B', 'C', 'D'])
    })

    it('stay as they were when the agent then refuses to go on', async () => {
      await send('run Report', replayThen(GAVE_UP, 'B'))
      expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
    })

    it('stay as they were when the run is stopped or asks something', async () => {
      await send('run Report', replayThen('Shall I go on?', 'B'))
      expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
      await send('run Report', async (turn) => {
        await replayThen('', 'B')(turn)
        void service.stop(conversationId)
        return 'Done.'
      })
      expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
    })

    it('change only there when the replay goes on after it', async () => {
      await send('run Report', async (turn) => {
        await replayThen('', 'X')(turn)
        await turn.replay(3)
        return 'Done.'
      })
      expect(replayed).toEqual(['A', 'C', 'D'])
      expect(await saved()).toEqual(['A', 'X', 'C', 'D'])
    })

    it('go when the new way cannot be replayed', async () => {
      const dragged =
        (reply: string | UIMessageChunk[]): Script =>
        async (turn) => {
          await replayThen('')(turn)
          await turn.drag()
          return reply
        }
      const failed: UIMessageChunk[] = [{ type: 'error', errorText: 'offline' }]
      await send('run Report', dragged(failed))
      expect(await saved()).toEqual(['A', 'B', 'C', 'D'])
      await send('run Report', dragged('Done.'))
      expect(await saved()).toEqual([])
    })
  })

  it('keep the rest when the agent only does a password step', async () => {
    const secret: CachedAction = { kind: 'type', value: null, secret: true }
    const keys = ['C', 'D'].map((key): CachedAction => ({ kind: 'press', key }))
    await dbActionCacheStore.replaceScope(scope.scope, scope.version, [
      secret,
      ...keys,
    ])
    await send('run Report', async (turn) => {
      await turn.replay()
      await turn.press('X')
      await turn.replay(2)
      return 'Done.'
    })
    expect(replayed).toEqual(['C', 'D'])
    expect(await saved()).toEqual(['X', 'C', 'D'])
  })
})
