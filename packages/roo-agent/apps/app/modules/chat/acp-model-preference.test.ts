import { describe, expect, it } from 'bun:test'
import {
  persistAcpModelChoice,
  resolveAcpModelOverride,
  sanitizeAcpModelPreferences,
  withAcpModelPreference,
} from './acp-model-preference'

describe('withAcpModelPreference', () => {
  it('sets the chosen model for one agent and leaves the others', () => {
    expect(
      withAcpModelPreference({ other: 'gpt-6' }, 'opencode', 'deepseek'),
    ).toEqual({ other: 'gpt-6', opencode: 'deepseek' })
  })

  it('clears only this agent when the user picks Agent default', () => {
    expect(
      withAcpModelPreference(
        { other: 'gpt-6', opencode: 'deepseek' },
        'opencode',
        undefined,
      ),
    ).toEqual({ other: 'gpt-6' })
  })

  it('treats a blank id as clearing', () => {
    expect(withAcpModelPreference({ a: 'x' }, 'a', '  ')).toEqual({})
  })
})

describe('resolveAcpModelOverride', () => {
  const preferences = { opencode: 'deepseek' }

  it('prefers the model pinned on the conversation', () => {
    expect(resolveAcpModelOverride('pinned', preferences, 'opencode')).toBe(
      'pinned',
    )
  })

  it('falls back to the sticky choice for the agent', () => {
    expect(resolveAcpModelOverride(undefined, preferences, 'opencode')).toBe(
      'deepseek',
    )
  })

  it('sends nothing without either, so the configured default applies', () => {
    expect(resolveAcpModelOverride(undefined, preferences, 'claude')).toBe(
      undefined,
    )
    expect(resolveAcpModelOverride(undefined, {}, undefined)).toBe(undefined)
  })
})

describe('sanitizeAcpModelPreferences', () => {
  it('drops malformed entries', () => {
    expect(
      sanitizeAcpModelPreferences({ a: 'x', b: 3, c: '', d: null }),
    ).toEqual({ a: 'x' })
    expect(sanitizeAcpModelPreferences(['x'])).toEqual({})
    expect(sanitizeAcpModelPreferences(null)).toEqual({})
  })
})

describe('persistAcpModelChoice', () => {
  function recorder() {
    const pins: Array<{ modelId: string } | null> = []
    const preferences: Array<[string, string | undefined]> = []
    return {
      pins,
      preferences,
      persistence: {
        pinConversation: async (pin: { modelId: string } | null) => {
          pins.push(pin)
        },
        savePreference: async (agentId: string, modelId?: string) => {
          preferences.push([agentId, modelId])
        },
      },
    }
  }

  // The regression: choosing "Agent default" used to PUT `modelId: null` on
  // the agent, wiping the default configured in agent settings. The only
  // writes now are the conversation pin and the sticky preference.
  it('choosing Agent default unpins the conversation and clears only the sticky choice', async () => {
    const { pins, preferences, persistence } = recorder()

    const failures = await persistAcpModelChoice(
      'opencode',
      undefined,
      persistence,
    )

    expect(failures).toEqual([])
    expect(pins).toEqual([null])
    expect(preferences).toEqual([['opencode', undefined]])
  })

  it('choosing a model pins it and makes it sticky for the agent', async () => {
    const { pins, preferences, persistence } = recorder()

    await persistAcpModelChoice('opencode', 'deepseek', persistence)

    expect(pins).toEqual([{ modelId: 'deepseek' }])
    expect(preferences).toEqual([['opencode', 'deepseek']])
  })

  it('still saves the sticky choice when the conversation pin fails', async () => {
    const { preferences, persistence } = recorder()
    const failure = new Error('not pinned')

    const failures = await persistAcpModelChoice('opencode', 'deepseek', {
      ...persistence,
      pinConversation: async () => {
        throw failure
      },
    })

    expect(failures).toEqual([failure])
    expect(preferences).toEqual([['opencode', 'deepseek']])
  })
})
