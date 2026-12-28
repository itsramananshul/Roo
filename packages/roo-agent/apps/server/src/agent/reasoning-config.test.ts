import { describe, expect, test } from 'bun:test'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { buildAgentReasoningConfig } from './reasoning-config'
import type { ResolvedAgentConfig } from './types'

function cfg(
  overrides: Partial<ResolvedAgentConfig> = {},
): ResolvedAgentConfig {
  return {
    conversationId: 'c1',
    provider: LLM_PROVIDERS.OPENAI,
    model: 'gpt-5',
    ...overrides,
  }
}

describe('buildAgentReasoningConfig', () => {
  test('OLLAMA and LMSTUDIO forward a configured effort, including none', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.OLLAMA,
          model: 'qwen3.5:9b',
          reasoningEffort: 'none',
        }),
      ),
    ).toEqual({ providerOptions: { ollama: { reasoningEffort: 'none' } } })
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.LMSTUDIO,
          model: 'x',
          reasoningEffort: 'high',
        }),
      ),
    ).toEqual({ providerOptions: { lmstudio: { reasoningEffort: 'high' } } })
  })

  test('OLLAMA without an effort leaves the model default', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({ provider: LLM_PROVIDERS.OLLAMA, model: 'x' }),
      ),
    ).toEqual({})
  })

  test('OPENAI requests a summary without store/include', () => {
    const out = buildAgentReasoningConfig(
      cfg({ provider: LLM_PROVIDERS.OPENAI }),
    )
    expect(out).toEqual({
      providerOptions: { openai: { reasoningSummary: 'auto' } },
    })
  })

  test('OPENAI forwards a configured effort', () => {
    const out = buildAgentReasoningConfig(
      cfg({ provider: LLM_PROVIDERS.OPENAI, reasoningEffort: 'high' }),
    )
    expect(out.providerOptions?.openai).toEqual({
      reasoningSummary: 'auto',
      reasoningEffort: 'high',
    })
  })

  test('CHATGPT_PRO keeps its own decoupled block with store:false + encrypted include', () => {
    const out = buildAgentReasoningConfig(
      cfg({ provider: LLM_PROVIDERS.CHATGPT_PRO }),
    )
    expect(out.providerOptions?.openai).toEqual({
      store: false,
      reasoningEffort: 'medium',
      reasoningSummary: 'auto',
      include: ['reasoning.encrypted_content'],
    })
  })

  test('AZURE uses the azure namespace and forces reasoning only when confirmed', () => {
    const confirmed = buildAgentReasoningConfig(
      cfg({
        provider: LLM_PROVIDERS.AZURE,
        supportsReasoning: true,
        model: 'o3',
      }),
    )
    expect(confirmed.providerOptions?.azure).toEqual({
      reasoningEffort: 'medium',
      reasoningSummary: 'auto',
      forceReasoning: true,
    })

    const unknown = buildAgentReasoningConfig(
      cfg({ provider: LLM_PROVIDERS.AZURE, model: 'my-deployment' }),
    )
    expect(unknown.providerOptions?.azure).toEqual({
      reasoningEffort: 'medium',
      reasoningSummary: 'auto',
    })
  })

  test('GOOGLE gemini-2.5 sends a thinking budget, gemini-3+ sends a level', () => {
    const g25 = buildAgentReasoningConfig(
      cfg({
        provider: LLM_PROVIDERS.GOOGLE,
        model: 'gemini-2.5-pro',
        reasoningEffort: 'high',
      }),
    )
    expect(g25.providerOptions?.google).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingBudget: 24576 },
    })

    const g3 = buildAgentReasoningConfig(
      cfg({
        provider: LLM_PROVIDERS.GOOGLE,
        model: 'gemini-3.5-flash',
        reasoningEffort: 'low',
      }),
    )
    expect(g3.providerOptions?.google).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'low' },
    })
  })

  test('GOOGLE latest flash aliases send a thinking level', () => {
    const flash = buildAgentReasoningConfig(
      cfg({
        provider: LLM_PROVIDERS.GOOGLE,
        model: 'gemini-flash-latest',
        reasoningEffort: 'low',
      }),
    )
    expect(flash.providerOptions?.google).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'low' },
    })
    const lite = buildAgentReasoningConfig(
      cfg({
        provider: LLM_PROVIDERS.GOOGLE,
        model: 'gemini-flash-lite-latest',
        reasoningEffort: 'high',
      }),
    )
    expect(lite.providerOptions?.google).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' },
    })
  })

  test('GOOGLE non-thinking model gets no reasoning options', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({ provider: LLM_PROVIDERS.GOOGLE, model: 'gemini-2.0-flash' }),
      ),
    ).toEqual({})
  })

  test('ANTHROPIC uses the top-level reasoning setting and sends max as max', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({ provider: LLM_PROVIDERS.ANTHROPIC, model: 'claude-opus-4-8' }),
      ),
    ).toEqual({ reasoning: 'medium' })
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.ANTHROPIC,
          reasoningEffort: 'xhigh',
        }),
      ),
    ).toEqual({ reasoning: 'xhigh' })

    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.ANTHROPIC,
          model: 'claude-opus-5-5',
          reasoningEffort: 'max',
        }),
      ),
    ).toEqual({
      providerOptions: {
        anthropic: {
          effort: 'max',
          thinking: { type: 'adaptive', display: 'summarized' },
        },
      },
    })
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.ANTHROPIC,
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'max',
        }),
      ),
    ).toEqual({ reasoning: 'xhigh' })
  })

  test('BEDROCK enables thinking only for anthropic models', () => {
    const claude = buildAgentReasoningConfig(
      cfg({
        provider: LLM_PROVIDERS.BEDROCK,
        model: 'us.anthropic.claude-sonnet-4-5-20250101-v1:0',
        reasoningEffort: 'medium',
      }),
    )
    expect(claude).toEqual({ reasoning: 'medium' })

    expect(
      buildAgentReasoningConfig(
        cfg({ provider: LLM_PROVIDERS.BEDROCK, model: 'amazon.nova-pro-v1:0' }),
      ),
    ).toEqual({})
  })

  test('OPENROUTER forwards a configured effort', () => {
    for (const reasoningEffort of ['none', 'minimal', 'high', 'max']) {
      expect(
        buildAgentReasoningConfig(
          cfg({ provider: LLM_PROVIDERS.OPENROUTER, reasoningEffort }),
        ),
      ).toEqual({
        providerOptions: {
          openrouter: { reasoning: { effort: reasoningEffort } },
        },
      })
    }
  })

  test('OPENROUTER without an effort leaves the model default', () => {
    expect(
      buildAgentReasoningConfig(cfg({ provider: LLM_PROVIDERS.OPENROUTER })),
    ).toEqual({})
  })

  test('MOONSHOT and GITHUB_COPILOT forward a configured effort', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.MOONSHOT,
          model: 'kimi-k3',
          reasoningEffort: 'max',
        }),
      ),
    ).toEqual({
      providerOptions: { moonshot: { reasoningEffort: 'max' } },
    })
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.GITHUB_COPILOT,
          model: 'gpt-5.5',
          reasoningEffort: 'xhigh',
        }),
      ),
    ).toEqual({
      providerOptions: { githubCopilot: { reasoningEffort: 'xhigh' } },
    })
  })

  test('MOONSHOT and GITHUB_COPILOT without an effort leave the model default', () => {
    for (const provider of [
      LLM_PROVIDERS.MOONSHOT,
      LLM_PROVIDERS.GITHUB_COPILOT,
    ]) {
      expect(buildAgentReasoningConfig(cfg({ provider }))).toEqual({})
    }
  })

  test('openai-compatible gets no agent-level reasoning options without effort', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({ provider: LLM_PROVIDERS.OPENAI_COMPATIBLE }),
      ),
    ).toEqual({})
  })

  test('openai-compatible forwards a configured effort', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.OPENAI_COMPATIBLE,
          model: 'gpt-5.5',
          reasoningEffort: 'high',
        }),
      ),
    ).toEqual({
      providerOptions: {
        'openai-compatible': { reasoningEffort: 'high' },
      },
    })
  })

  test('OPENAI forces reasoning for a prefixed reasoning model only', () => {
    expect(
      buildAgentReasoningConfig(
        cfg({
          provider: LLM_PROVIDERS.OPENAI,
          model: 'litellm/gpt-5.5',
          reasoningEffort: 'high',
        }),
      ).providerOptions?.openai,
    ).toEqual({
      reasoningSummary: 'auto',
      reasoningEffort: 'high',
      forceReasoning: true,
    })
    expect(
      buildAgentReasoningConfig(
        cfg({ provider: LLM_PROVIDERS.OPENAI, model: 'openai/gpt-4o' }),
      ).providerOptions?.openai,
    ).toEqual({ reasoningSummary: 'auto' })
  })

  test('a non-reasoning model is skipped for every provider', () => {
    for (const provider of [
      LLM_PROVIDERS.OPENAI,
      LLM_PROVIDERS.AZURE,
      LLM_PROVIDERS.GOOGLE,
      LLM_PROVIDERS.ANTHROPIC,
      LLM_PROVIDERS.BEDROCK,
      LLM_PROVIDERS.OPENROUTER,
    ]) {
      expect(
        buildAgentReasoningConfig(
          cfg({
            provider,
            supportsReasoning: false,
            model: 'gpt-5',
            reasoningEffort: 'high',
          }),
        ),
      ).toEqual({})
    }
  })
})
