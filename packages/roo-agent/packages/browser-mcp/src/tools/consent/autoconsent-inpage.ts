// fallow-ignore-file unused-file
/**
 * In-page entry bundled (at build time, by autoconsent-bundle.macro.ts) into a
 * self-contained script for Runtime.evaluate. It runs DuckDuckGo autoconsent
 * (MPL-2.0, used unmodified as a dependency) in the page's main world with an
 * in-memory message sink the tool polls; nothing is sent anywhere else.
 */
import AutoConsent, { filterCompactRules } from '@duckduckgo/autoconsent'
import compactRules from '@duckduckgo/autoconsent/rules/compact-rules.json'

interface RunnerState {
  messages: { type: string; [key: string]: unknown }[]
  lifecycle?: string
  detectedCmps: string[]
  clicks: number
}

type RunnerWindow = Window & {
  __rooAutoconsent?: {
    state: RunnerState
    start(options: { detectRetries: number }): void
    stop(): void
  }
}

const target = window as RunnerWindow
if (!target.__rooAutoconsent) {
  const state: RunnerState = { messages: [], detectedCmps: [], clicks: 0 }
  let active: { running: boolean } | null = null
  const stop = () => {
    if (active) active.running = false
    active = null
  }
  target.__rooAutoconsent = {
    state,
    stop,
    start(options) {
      stop()
      state.messages = []
      state.detectedCmps = []
      state.clicks = 0
      delete state.lifecycle
      const run = { running: true }
      active = run
      const instance = new AutoConsent(async (message) => {
        if (!run.running) return
        const record = message as unknown as {
          type: string
          state?: {
            lifecycle?: string
            detectedCmps?: string[]
            clicks?: number
          }
          [key: string]: unknown
        }
        if (record.type === 'report' && record.state) {
          state.lifecycle = record.state.lifecycle
          state.detectedCmps = record.state.detectedCmps ?? state.detectedCmps
          state.clicks = record.state.clicks ?? state.clicks
          return
        }
        if (record.type === 'eval') return
        if (state.messages.length < 50) state.messages.push(record)
      })
      const actions = instance.domActions as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >
      for (const name of ['click', 'clickElement', 'waitForThenClick']) {
        const original = actions[name]
        if (typeof original !== 'function') continue
        actions[name] = async (...args: unknown[]) => {
          if (!run.running) return false
          return original.apply(actions, args)
        }
      }
      for (const name of ['doOptOut', 'doOptIn']) {
        const original = (instance as unknown as Record<string, unknown>)[name]
        if (typeof original !== 'function') continue
        ;(instance as unknown as Record<string, unknown>)[name] = async (
          ...args: unknown[]
        ) => {
          if (!run.running) return false
          return (original as (...a: unknown[]) => unknown).apply(
            instance,
            args,
          )
        }
      }
      instance.initialize(
        {
          enabled: true,
          autoAction: 'optOut',
          isMainWorld: true,
          enablePrehide: false,
          enableCosmeticRules: true,
          enableGeneratedRules: true,
          enableHeuristicDetection: true,
          // 'tier1' and 'tier2' click OK or Accept when no refusal is found.
          heuristicMode: 'reject',
          detectRetries: options.detectRetries,
          logs: {
            lifecycle: false,
            rulesteps: false,
            detectionsteps: false,
            evals: false,
            errors: false,
            messages: false,
            waits: false,
          },
        },
        {
          autoconsent: [],
          compact: filterCompactRules(
            compactRules as Parameters<typeof filterCompactRules>[0],
            { url: window.location.href, mainFrame: window.top === window },
          ),
        },
      )
    },
  }
}
