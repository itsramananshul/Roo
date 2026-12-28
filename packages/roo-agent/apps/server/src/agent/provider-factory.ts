import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createAzure } from '@ai-sdk/azure'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
} from '@ai-sdk/provider'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { EXTERNAL_URLS } from '@roo/shared/constants/urls'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { APICallError, type LanguageModel, wrapLanguageModel } from 'ai'
import { resolveAzureBaseUrl } from '../lib/clients/llm/azure-endpoint'
import { resolveProviderHeaders } from '../lib/clients/llm/headers'
import {
  createMockLanguageModel,
  shouldUseMockLLM,
} from '../lib/clients/llm/mock-language-model'
import { createPatientFetch } from '../lib/clients/llm/patient-fetch'
import {
  normalizeProviderAddress,
  resolveAnthropicBaseUrl,
} from '../lib/clients/llm/provider-address'
import {
  CODEX_SDK_BASE_URL,
  createCodexFetch,
} from '../lib/clients/oauth/codex-fetch'
import { createCopilotFetch } from '../lib/clients/oauth/copilot-fetch'
import { createOllamaFetch } from '../lib/ollama-fetch'
import { createOpenRouterCompatibleFetch } from '../lib/openrouter-fetch'
import type { ResolvedAgentConfig } from './types'

type ProviderFactory = (
  config: ResolvedAgentConfig,
) => (modelId: string) => unknown

function createAnthropicFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey) throw new Error('Anthropic provider requires apiKey')
  return createAnthropic({
    ...(config.headers && { headers: config.headers }),
    apiKey: config.apiKey,
    ...(config.baseUrl && {
      baseURL: resolveAnthropicBaseUrl(config.baseUrl),
    }),
    fetch: createPatientFetch(),
  })
}

// The SDK defaults to the Responses API; many OpenAI-shape proxies
// only speak Chat Completions. The `NewProviderDialog` shows a hint
// on the OpenAI Base URL field pointing users at the "OpenAI
// Compatible" provider template for that case, so a proxy that fails
// here has a documented next step. Users who point at a Responses-
// compatible custom endpoint get the direct-forward behavior they
// asked for.
function createOpenAIFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey) throw new Error('OpenAI provider requires apiKey')
  return createOpenAI({
    ...(config.headers && { headers: config.headers }),
    apiKey: config.apiKey,
    ...(config.baseUrl && { baseURL: config.baseUrl }),
    fetch: createPatientFetch(),
  })
}

function createGoogleFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey) throw new Error('Google provider requires apiKey')
  return createGoogleGenerativeAI({
    ...(config.headers && { headers: config.headers }),
    apiKey: config.apiKey,
    ...(config.baseUrl && { baseURL: config.baseUrl }),
    fetch: createPatientFetch(),
  })
}

function createOpenRouterFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey) throw new Error('OpenRouter provider requires apiKey')
  return createOpenRouter({
    ...(config.headers && { headers: config.headers }),
    apiKey: config.apiKey,
    extraBody: { reasoning: {} },
    fetch: createPatientFetch(createOpenRouterCompatibleFetch()),
    ...(config.baseUrl && { baseURL: config.baseUrl }),
  })
}

function createAzureFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  // baseUrl and resourceName are mutually exclusive per the
  // @ai-sdk/azure contract; the SDK ignores resourceName when
  // baseURL is set. Accept either so users of custom Azure OpenAI
  // gateways can point at a full URL directly. The UI copy already
  // says "Overrides resource name if set".
  if (!config.apiKey || (!config.resourceName && !config.baseUrl)) {
    throw new Error(
      'Azure provider requires apiKey and either resourceName or baseUrl',
    )
  }
  return createAzure({
    ...(config.headers && { headers: config.headers }),
    apiKey: config.apiKey,
    ...(config.resourceName && { resourceName: config.resourceName }),
    ...(config.baseUrl && {
      baseURL: resolveAzureBaseUrl(config.baseUrl),
    }),
    fetch: createPatientFetch(),
  })
}

function createLMStudioFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.baseUrl) throw new Error('LMStudio provider requires baseUrl')
  return createOpenAICompatible({
    ...(config.headers && { headers: config.headers }),
    name: 'lmstudio',
    baseURL: config.baseUrl,
    ...(config.apiKey && { apiKey: config.apiKey }),
    fetch: createPatientFetch(),
  })
}

function createOllamaFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.baseUrl) throw new Error('Ollama provider requires baseUrl')
  return createOpenAICompatible({
    ...(config.headers && { headers: config.headers }),
    name: 'ollama',
    baseURL: config.baseUrl,
    ...(config.apiKey && { apiKey: config.apiKey }),
    fetch: createPatientFetch(createOllamaFetch()),
  })
}

function createBedrockFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.accessKeyId || !config.secretAccessKey || !config.region) {
    throw new Error(
      'Bedrock provider requires accessKeyId, secretAccessKey, and region',
    )
  }
  return createAmazonBedrock({
    ...(config.headers && { headers: config.headers }),
    // An empty key stops the SDK from using AWS_BEARER_TOKEN_BEDROCK, which it
    // would prefer over the access keys entered in Roo.
    apiKey: '',
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    fetch: createPatientFetch(),
  })
}

function createOpenAICompatibleFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.baseUrl)
    throw new Error('OpenAI-compatible provider requires baseUrl')
  return createOpenAICompatible({
    ...(config.headers && { headers: config.headers }),
    name: 'openai-compatible',
    baseURL: config.baseUrl,
    ...(config.apiKey && { apiKey: config.apiKey }),
    fetch: createPatientFetch(),
  })
}

function createMoonshotFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.baseUrl) throw new Error('Moonshot provider requires baseUrl')
  if (!config.apiKey) throw new Error('Moonshot provider requires apiKey')
  return createOpenAICompatible({
    ...(config.headers && { headers: config.headers }),
    name: 'moonshot',
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    fetch: createPatientFetch(),
  })
}

function createQwenCodeFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey) throw new Error('Qwen Code requires OAuth authentication')
  // Managed OAuth provider: user custom headers are deliberately not forwarded.
  return createOpenAICompatible({
    name: 'qwen-code',
    baseURL: EXTERNAL_URLS.QWEN_CODE_API,
    apiKey: config.apiKey,
    fetch: createPatientFetch(),
  })
}

function createGitHubCopilotFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey)
    throw new Error('GitHub Copilot requires OAuth authentication')
  // Managed OAuth provider: user custom headers are deliberately not forwarded.
  return createOpenAICompatible({
    name: 'github-copilot',
    baseURL: EXTERNAL_URLS.GITHUB_COPILOT_API,
    apiKey: config.apiKey,
    fetch: createPatientFetch(createCopilotFetch()),
  })
}

function createChatGPTProFactory(
  config: ResolvedAgentConfig,
): (modelId: string) => unknown {
  if (!config.apiKey) throw new Error('ChatGPT requires OAuth authentication')
  // Managed OAuth provider: user custom headers are deliberately not forwarded.
  return createOpenAI({
    apiKey: config.apiKey,
    baseURL: CODEX_SDK_BASE_URL,
    fetch: createPatientFetch(createCodexFetch(config.accountId)),
  }).responses
}

const PROVIDER_FACTORIES: Record<string, ProviderFactory> = {
  [LLM_PROVIDERS.ANTHROPIC]: createAnthropicFactory,
  [LLM_PROVIDERS.OPENAI]: createOpenAIFactory,
  [LLM_PROVIDERS.GOOGLE]: createGoogleFactory,
  [LLM_PROVIDERS.OPENROUTER]: createOpenRouterFactory,
  [LLM_PROVIDERS.AZURE]: createAzureFactory,
  [LLM_PROVIDERS.LMSTUDIO]: createLMStudioFactory,
  [LLM_PROVIDERS.OLLAMA]: createOllamaFactory,
  [LLM_PROVIDERS.BEDROCK]: createBedrockFactory,
  [LLM_PROVIDERS.OPENAI_COMPATIBLE]: createOpenAICompatibleFactory,
  [LLM_PROVIDERS.MOONSHOT]: createMoonshotFactory,
  [LLM_PROVIDERS.CHATGPT_PRO]: createChatGPTProFactory,
  [LLM_PROVIDERS.GITHUB_COPILOT]: createGitHubCopilotFactory,
  [LLM_PROVIDERS.QWEN_CODE]: createQwenCodeFactory,
}

// Providers whose assistant messages are serialized by @ai-sdk/openai-compatible,
// which re-emits a reasoning part as the non-standard `reasoning_content` request
// field. Keep this in sync with the factories above that call
// createOpenAICompatible. OpenRouter is deliberately excluded: it uses its own
// provider, and the native Anthropic/OpenAI/Google/Azure/Bedrock providers carry
// signed or encrypted reasoning that must be replayed, not stripped.
const OPENAI_COMPATIBLE_SERIALIZER_PROVIDERS: ReadonlySet<string> = new Set([
  LLM_PROVIDERS.OPENAI_COMPATIBLE,
  LLM_PROVIDERS.LMSTUDIO,
  LLM_PROVIDERS.OLLAMA,
  LLM_PROVIDERS.MOONSHOT,
  LLM_PROVIDERS.QWEN_CODE,
  LLM_PROVIDERS.GITHUB_COPILOT,
])

/**
 * Whether this provider serializes assistant reasoning as a top-level
 * `reasoning_content` request field. Strict OpenAI-compatible gateways reject a
 * replayed `reasoning_content`, so the agent loop strips reasoning from replayed
 * history for these providers.
 */
export function serializesReasoningContent(provider: string): boolean {
  return OPENAI_COMPATIBLE_SERIALIZER_PROVIDERS.has(provider)
}

export interface LanguageModelWithCleanup {
  model: LanguageModel
}

export async function createLanguageModel(
  config: ResolvedAgentConfig,
): Promise<LanguageModelWithCleanup> {
  if (shouldUseMockLLM()) {
    return { model: createMockLanguageModel() }
  }
  const provider = config.provider as string
  const factory = PROVIDER_FACTORIES[provider]
  if (!factory) throw new Error(`Unknown provider: ${provider}`)
  const rawModel = factory({
    ...normalizeProviderAddress(config),
    headers: resolveProviderHeaders(config.headers, config.conversationId),
  })(config.model) as LanguageModel
  return {
    model: withOptionalSettings(
      rawModel as LanguageModelV4,
      config.temperature,
    ),
  }
}

type CallOptions = LanguageModelV4CallOptions

interface OptionalSetting {
  isSent: (params: CallOptions) => boolean
  /** How a refusal names it. */
  name: RegExp
  leaveOut: (params: CallOptions) => CallOptions
}

const OPTIONAL_SETTINGS: OptionalSetting[] = [
  {
    isSent: (params) => params.temperature !== undefined,
    name: /temperature/i,
    leaveOut: (params) => ({ ...params, temperature: undefined }),
  },
  {
    // Some providers get it as their own option, some as the general setting.
    isSent: (params) =>
      params.reasoning !== undefined ||
      Object.values(params.providerOptions ?? {}).some(
        (options) =>
          options.reasoningEffort !== undefined ||
          options.reasoning !== undefined,
      ),
    name: /reasoning[._ ]?effort|['"`]reasoning['"`]|reasoning is not supported|(?:not support|unsupported)[^.]{0,20}thinking|thinking[^.]{0,20}not supported/i,
    // Without forceReasoning too, or an OpenAI model behind a gateway would
    // still be asked for a reasoning summary.
    leaveOut: (params) => ({
      ...params,
      reasoning: undefined,
      providerOptions: Object.fromEntries(
        Object.entries(params.providerOptions ?? {}).map(
          ([
            provider,
            {
              reasoningEffort: _,
              forceReasoning: __,
              reasoning: ___,
              ...options
            },
          ]) => [provider, options],
        ),
      ),
    }),
  },
]

/**
 * Sends the provider's saved temperature with every call through this model.
 * Some models take no temperature or no reasoning effort and refuse the whole
 * request. Which ones is not known here, so such a request is repeated without
 * the setting the refusal names, and so are all later ones.
 */
function withOptionalSettings(
  model: LanguageModelV4,
  temperature: number | undefined,
): LanguageModel {
  const refused = new Set<OptionalSetting>()
  const send = async <T>(
    params: CallOptions,
    call: (params: CallOptions) => PromiseLike<T>,
  ): Promise<T> => {
    const leftOut = new Set(refused)
    let refusal: unknown
    while (true) {
      try {
        const answer = await call(
          [...leftOut].reduce((rest, each) => each.leaveOut(rest), params),
        )
        for (const setting of leftOut) refused.add(setting)
        return answer
      } catch (error) {
        if (!isBadRequest(error)) throw error
        // Servers word this differently, and some repeat the whole request in
        // any error. Only an answer without it shows it was the setting.
        refusal ??= error
        const named = OPTIONAL_SETTINGS.filter(
          (setting) =>
            !leftOut.has(setting) &&
            setting.isSent(params) &&
            setting.name.test(`${error.message} ${error.responseBody ?? ''}`),
        )
        if (named.length === 0) throw refusal
        for (const setting of named) leftOut.add(setting)
      }
    }
  }
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) =>
        temperature === undefined ? params : { ...params, temperature },
      wrapGenerate: ({ params }) =>
        send(params, (rest) => model.doGenerate(rest)),
      wrapStream: ({ params }) => send(params, (rest) => model.doStream(rest)),
    },
  })
}

function isBadRequest(error: unknown): error is APICallError {
  return (
    APICallError.isInstance(error) &&
    (error.statusCode === 400 || error.statusCode === 422)
  )
}
