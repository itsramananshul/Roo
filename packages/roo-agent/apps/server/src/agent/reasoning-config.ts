import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import type { JSONValue } from 'ai'
import type { ResolvedAgentConfig } from './types'

/** Mirrors the AI SDK's (non-exported) ProviderOptions shape. */
type ProviderOptions = Record<string, Record<string, JSONValue>>

/** AI SDK top-level reasoning setting values. Note there is no 'max'. */
type ReasoningLevel =
  | 'provider-default'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'

/** Google `thinkingLevel` accepts a narrower set than the reasoning setting. */
type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high'

/**
 * A partial `ToolLoopAgent` settings object: the top-level `reasoning` call
 * setting (used by providers that translate it, e.g. Anthropic) and/or
 * `providerOptions` (per-provider namespaces).
 */
export interface AgentReasoningConfig {
  reasoning?: ReasoningLevel
  providerOptions?: ProviderOptions
}

const REASONING_LEVELS = new Set<ReasoningLevel>([
  'provider-default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
])

/** Maps a stored effort (which may include 'max') to the SDK reasoning level. */
function toReasoningLevel(effort: string | undefined): ReasoningLevel {
  if (!effort) return 'medium'
  if (effort === 'max') return 'xhigh'
  return REASONING_LEVELS.has(effort as ReasoningLevel)
    ? (effort as ReasoningLevel)
    : 'medium'
}

/** Maps a stored effort to Google's four-value thinking level. */
function toThinkingLevel(effort: string | undefined): ThinkingLevel {
  switch (effort) {
    case 'none':
    case 'minimal':
      return 'minimal'
    case 'low':
      return 'low'
    case 'high':
    case 'xhigh':
    case 'max':
      return 'high'
    default:
      return 'medium'
  }
}

/** Token budget for providers that take an explicit thinking budget. */
function toThinkingBudget(effort: string | undefined): number {
  switch (effort) {
    case 'none':
      return 0
    case 'minimal':
      return 1024
    case 'low':
      return 4096
    case 'medium':
      return 8192
    case 'high':
      return 24576
    case 'xhigh':
    case 'max':
      return 32000
    default:
      return -1 // dynamic: let the model decide
  }
}

const GEMINI_2_5 = /(^|\/)gemini-2\.5(?:[.-]|$)/i
const GEMINI_3_PLUS = /(^|\/)gemini-(3|[4-9])/i
/** Claude models that use adaptive thinking and accept the max effort. */
const ADAPTIVE_CLAUDE =
  /claude-(?:opus|sonnet|fable)-(?:[5-9]|4-[6-9])(?:-|$|@)/i
/** Latest aliases such as gemini-flash-latest follow the newer thinking level. */
const GEMINI_LATEST = /(^|\/)gemini-(?:[a-z0-9]+-)*latest(?:$|[.-])/i

/**
 * Whether the OpenAI SDK itself treats this model id as a reasoning model.
 * Keep in step with its capability check; a gateway prefix such as
 * `litellm/gpt-5.5` hides the name from it, so the prefix is stripped first.
 */
function openaiReasoningModel(modelId: string): boolean {
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-(.+))?$/.exec(modelId)
  if (gpt) {
    const major = Number(gpt[1])
    const minor = gpt[2] === undefined ? undefined : Number(gpt[2])
    const variant = gpt[3]
    const isChat = minor === undefined && variant?.startsWith('chat')
    return major >= 5 && !isChat
  }
  return /^o\d+(?:-|$)/.test(modelId)
}

/**
 * Builds the per-provider reasoning options attached at the single ToolLoopAgent
 * construction site. Driven by the model's reasoning capability
 * (`cfg.supportsReasoning`) plus provider-specific model gating where sending
 * reasoning to a non-reasoning model would error (Google, Bedrock).
 *
 * OPENAI and CHATGPT_PRO are intentionally two independent cases despite sharing
 * the @ai-sdk/openai Responses adapter: the Codex OAuth backend behind
 * CHATGPT_PRO needs stateless reasoning continuity that plain OPENAI must not
 * inherit.
 */
export function buildAgentReasoningConfig(
  cfg: ResolvedAgentConfig,
): AgentReasoningConfig {
  // The catalog says this model does not reason: never request reasoning.
  if (cfg.supportsReasoning === false) return {}

  // cfg.provider directly: the one config that reported a different upstream
  // was the hosted gateway, and CHATGPT_PRO is handled as its own case below
  // rather than collapsed into its openai upstream.
  const provider = cfg.provider
  const effort = cfg.reasoningEffort
  const summary = cfg.reasoningSummary || 'auto'
  const model = cfg.model.toLowerCase()

  switch (provider) {
    case LLM_PROVIDERS.OPENAI: {
      const baseModel = model.slice(model.lastIndexOf('/') + 1)
      const forceReasoning =
        baseModel !== model && openaiReasoningModel(baseModel)
      return {
        providerOptions: {
          openai: {
            reasoningSummary: summary,
            ...(effort ? { reasoningEffort: effort } : {}),
            ...(forceReasoning ? { forceReasoning: true } : {}),
          },
        },
      }
    }

    case LLM_PROVIDERS.CHATGPT_PRO:
      return {
        providerOptions: {
          openai: {
            store: false,
            reasoningEffort: effort || 'medium',
            reasoningSummary: summary,
            include: ['reasoning.encrypted_content'],
          },
        },
      }

    case LLM_PROVIDERS.AZURE:
      return {
        providerOptions: {
          azure: {
            reasoningEffort: effort || 'medium',
            reasoningSummary: summary,
            // Only force reasoning when the catalog confirms a reasoning model:
            // detection otherwise keys off the user-named Azure deployment.
            ...(cfg.supportsReasoning === true ? { forceReasoning: true } : {}),
          },
        },
      }

    case LLM_PROVIDERS.GOOGLE: {
      if (GEMINI_2_5.test(model)) {
        return {
          providerOptions: {
            google: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: toThinkingBudget(effort),
              },
            },
          },
        }
      }
      if (GEMINI_3_PLUS.test(model) || GEMINI_LATEST.test(model)) {
        return {
          providerOptions: {
            google: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingLevel: toThinkingLevel(effort),
              },
            },
          },
        }
      }
      // Non-thinking Gemini (2.0, gemma): sending thinkingConfig is a 400.
      return {}
    }

    case LLM_PROVIDERS.ANTHROPIC:
      // The top-level reasoning setting has no 'max'. Models with adaptive
      // thinking accept it directly; older ones keep the top-level setting.
      if (effort === 'max' && ADAPTIVE_CLAUDE.test(model)) {
        return {
          providerOptions: {
            anthropic: {
              effort: 'max',
              thinking: { type: 'adaptive', display: 'summarized' },
            },
          },
        }
      }
      // The Anthropic provider maps the top-level reasoning setting to adaptive
      // display:'summarized' (or an enabled thinking budget) per model.
      return { reasoning: toReasoningLevel(effort) }

    case LLM_PROVIDERS.BEDROCK:
      // Extended thinking on Bedrock is Anthropic-only.
      if (!model.includes('anthropic')) return {}
      // As for Anthropic above: the SDK asks newer Claude models for adaptive
      // thinking, because they refuse a token budget, and gives older ones one.
      return { reasoning: toReasoningLevel(effort) }

    case LLM_PROVIDERS.OLLAMA:
    case LLM_PROVIDERS.LMSTUDIO:
    case LLM_PROVIDERS.OPENAI_COMPATIBLE:
      // OpenAI-compatible servers take reasoning_effort ("none" turns a
      // thinking model's reasoning off). Unset leaves the model's own default.
      // The options key is the provider name given in provider-factory.ts.
      return effort
        ? { providerOptions: { [provider]: { reasoningEffort: effort } } }
        : {}

    case LLM_PROVIDERS.OPENROUTER:
      // Replaces the empty `reasoning` the factory's extraBody sends. OpenRouter
      // takes every level the catalog lists and maps it for each model. Unset
      // leaves the model's own default.
      return effort
        ? { providerOptions: { openrouter: { reasoning: { effort } } } }
        : {}

    case LLM_PROVIDERS.MOONSHOT:
      // OpenAI-compatible providers send reasoning_effort under their options key.
      return effort
        ? { providerOptions: { moonshot: { reasoningEffort: effort } } }
        : {}

    case LLM_PROVIDERS.GITHUB_COPILOT:
      return effort
        ? { providerOptions: { githubCopilot: { reasoningEffort: effort } } }
        : {}

    default:
      return {}
  }
}
