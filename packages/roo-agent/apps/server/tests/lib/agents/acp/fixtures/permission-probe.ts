/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Runs the real AcpAgentRuntime, the real acpx and the real question broker
 * against asking-acp-agent.ts, with a scripted user, and prints what happened
 * as one JSON line. Its own process, because other test files replace
 * `acpx/runtime` for the whole `bun test` run.
 *
 * Usage: bun permission-probe.ts, with a PermissionPlan as JSON on stdin.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { answerForFullAccess } from '../../../../../src/api/services/access-mode-change'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import { openCodeAsking } from '../../../../../src/lib/agents/acp/opencode-asking'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'
import { deriveAcpSessionKey } from '../../../../../src/lib/agents/storage/acp-agent-store'
import { askUserBroker } from '../../../../../src/lib/ask-user/ask-user-broker'
import type { Step } from './asking-acp-agent'

/** What the user does with each question, in order. */
export type UserAction = 'yes' | 'no' | 'full' | 'stop' | 'wait-then-yes'

export interface PermissionPlan {
  agent?: 'claude' | 'codex' | 'custom'
  command?: string
  /** The ids a custom agent has for its unattended mode. */
  fullAccessModes?: string[]
  /** The CLI's modes in which a `change` step asks. */
  modesThatAsk?: string[]
  turns: {
    accessMode: ChatAccessMode
    steps: Step[]
    user?: UserAction[]
    /** Stop after this long, whether or not a question is open. */
    stopAfterMs?: number
    unattended?: boolean
    /** Project files that are there from this turn on. */
    adds?: Record<string, string>
    /** What happened since the turn before. */
    after?: 'restart' | 'idle-close' | 'agent-died' | 'stop'
  }[]
  /** A message the agent answers with an error. */
  refuses?: 'session/set_mode' | 'session/load'
  /** Why the agent does not come back once it was closed. */
  failsAgain?: 'signed-out' | 'crash'
  /**
   * Whether the agent loads the plugin Roo gives OpenCode, as the real one
   * does; a list says so for each start.
   */
  loadsPlugin?: boolean | boolean[]
  /** An OpenCode of an earlier Roo said that it asks. */
  hasOldProof?: boolean
  /** What the agent calls itself when it starts. */
  agentName?: string
  stallMs?: number
  /** Files of the folder the agent works in, by their path. */
  project?: Record<string, string>
}

export interface PermissionResult {
  turns: { reply: string; questions: string[]; ms: number; ended: boolean }[]
  /** Every line the agent logged: its start, messages and answers. */
  agent: {
    started?: { codexMode?: string; openCode?: string }
    method?: string
    mode?: string
    settings?: Record<string, unknown>
    capabilities?: { fs?: Record<string, boolean>; terminal?: boolean }
    answer?: string
  }[]
  openQuestions: number
  /** Files in which an OpenCode said that it asks, once all is over. */
  proofs: string[]
}

const plan = JSON.parse(await Bun.stdin.text()) as PermissionPlan
const dir = mkdtempSync(join(tmpdir(), 'roo-permission-probe-'))
const log = join(dir, 'agent.log')
const project = join(dir, 'project')

function addToProject(files: Record<string, string> = {}): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true })
    writeFileSync(join(project, path), text)
  }
}

addToProject(plan.project)
const IDLE_MS = 300
const startRoo = () =>
  new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    stallTimeoutMs: plan.stallMs ?? 60_000,
    cancelGraceMs: 1_000,
    ...(plan.turns.some(({ after }) => after === 'idle-close') && {
      idleTimeoutMs: IDLE_MS,
    }),
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        // Never the real CLI: only what Roo would have handed it.
        agentRegistryOverrides: {
          [settings.agent]: [
            process.execPath,
            join(import.meta.dir, 'asking-acp-agent.ts'),
          ],
        },
        agentProcessEnv: {
          ...launchEnv(settings.agentRegistryOverrides?.[settings.agent]),
          ...settings.agentProcessEnv,
          ASKING_STEPS: JSON.stringify(plan.turns.map(({ steps }) => steps)),
          ASKING_LOG: log,
          ASKING_MODES_ASK: (plan.modesThatAsk ?? []).join(),
          ASKING_LOADS_PLUGIN: JSON.stringify([plan.loadsPlugin ?? []].flat()),
          ...(plan.refuses && { ASKING_REFUSES: plan.refuses }),
          ...(plan.failsAgain && { ASKING_FAILS_AGAIN: plan.failsAgain }),
          ...(plan.agentName && { ASKING_NAME: plan.agentName }),
        },
      }),
  })
let runtime = startRoo()
const proofs = openCodeAsking({
  env: {},
  rooDir: dir,
  sessionKey: deriveAcpSessionKey('asking', 'c1'),
  servers: [],
  isOpenCode: true,
}).ready
if (plan.hasOldProof) {
  mkdirSync(proofs, { recursive: true })
  writeFileSync(join(proofs, 'old'), '')
}

/** Variables Roo puts before the CLI's command (`env A=b npx ...`). */
function launchEnv(command: string | string[] | undefined) {
  const words = Array.isArray(command) ? command : []
  return Object.fromEntries(
    words
      .filter((word) => /^INITIAL_AGENT_MODE=/.test(word))
      .map((word) => word.split('=') as [string, string]),
  )
}

const agent = {
  id: 'asking',
  name: 'Asking',
  type: plan.agent ?? 'custom',
  ...((plan.agent ?? 'custom') === 'custom' && {
    customConfig: {
      command: plan.command ?? 'asking',
      ...(plan.fullAccessModes && { fullAccessModes: plan.fullAccessModes }),
    },
  }),
  ...(plan.project && { workingDirectory: project }),
  createdAt: 1,
  updatedAt: 1,
} as AcpAgentDefinition

async function runTurn({
  accessMode,
  user = [],
  stopAfterMs,
  unattended,
  adds,
  after,
}: PermissionPlan['turns'][number]): Promise<PermissionResult['turns'][0]> {
  if (after === 'restart') {
    await runtime.closeAllForAgent('asking')
    runtime = startRoo()
  } else if (after === 'stop') {
    // What the chat service does once a stopped turn has ended.
    runtime.endAfterStop('asking', 'c1')
  } else if (after) {
    await Bun.sleep(IDLE_MS * 4)
  }
  addToProject(adds)
  const conversationId = 'c1'
  let mode = accessMode
  const stop = new AbortController()
  const questions: string[] = []
  const actions = [...user]
  const seen = new Set<string>()
  const unsubscribe = askUserBroker.subscribe((pending) => {
    for (const { id, question } of pending) {
      if (seen.has(id)) continue
      seen.add(id)
      questions.push(question)
      const action = actions.shift()
      const act = () => {
        if (action === 'stop') stop.abort()
        else if (action === 'full') {
          mode = 'full'
          answerForFullAccess(askUserBroker, conversationId)
        } else if (action) {
          askUserBroker.answer(id, { approved: action !== 'no' })
        }
      }
      setTimeout(act, action === 'wait-then-yes' ? 3_000 : 20)
    }
  })
  if (stopAfterMs) setTimeout(() => stop.abort(), stopAfterMs)
  const started = Date.now()
  let reply = ''
  const read = (async () => {
    const stream = await runtime.stream({
      agent,
      conversationId,
      browserToolLeaseToken: 'lease',
      readOnly: false,
      accessMode,
      permissions: { runId: 'run', accessMode: () => mode, unattended },
      messages: [
        {
          id: crypto.randomUUID(),
          role: 'user',
          parts: [{ type: 'text', text: 'go' }],
        },
      ],
      abortSignal: stop.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') reply += chunk.delta
      if (chunk.type === 'error') reply += `error:${chunk.errorText}`
    }
    return true
  })().catch((error: unknown) => {
    reply += `failed:${error instanceof Error ? error.message : String(error)}`
    return true
  })
  const ended = await Promise.race([read, Bun.sleep(20_000).then(() => false)])
  // Whatever the agent still asks once it was stopped.
  if (stopAfterMs) await Bun.sleep(500)
  unsubscribe()
  return { reply, questions, ms: Date.now() - started, ended }
}

const turns: PermissionResult['turns'] = []
for (const turn of plan.turns) turns.push(await runTurn(turn))
const openQuestions = askUserBroker.list().length
await runtime.closeAllForAgent('asking')
const result: PermissionResult = {
  turns,
  agent: readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line)),
  openQuestions,
  proofs: existsSync(proofs) ? readdirSync(proofs) : [],
}
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`\nRESULT ${JSON.stringify(result)}\n`)
process.exit(0)
