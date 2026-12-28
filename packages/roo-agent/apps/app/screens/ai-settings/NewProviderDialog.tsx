import { zodResolver } from '@hookform/resolvers/zod'
import Fuse from 'fuse.js'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  Loader2,
  XCircle,
} from 'lucide-react'
import { type FC, useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Feature } from '@/lib/browser/capabilities'
import {
  getDefaultBaseUrlForProviders,
  getProviderTemplate,
  providerTypeOptions,
} from '@/lib/llm-providers/providerTemplates'
import { type TestResult, testProvider } from '@/lib/llm-providers/testProvider'
import type { LlmProviderConfig, ProviderType } from '@/lib/llm-providers/types'
import { logError } from '@/lib/log-error'
import { cn } from '@/lib/utils'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import { useCapabilities } from '@/modules/browser/capabilities.hooks'
import {
  getIncompleteCatalogHint,
  getModelPickerRows,
} from './model-picker.helpers'
import {
  getModelContextLength,
  getModelsForProvider,
  getReasoningEffortOptions,
  type ModelInfo,
  modelSupportsReasoning,
  thinkingReplacesTemperature,
} from './models'
import { ProviderHeadersFields } from './ProviderHeadersFields'
import {
  isCredentiallessProviderType,
  normalizeProviderFormValues,
  type ProviderFormValues,
  providerFormSchema,
} from './provider-form-schema'

/** Window assumed for any model the bundled catalog cannot size. */
const DEFAULT_CONTEXT_WINDOW = 128000

/** The window filled in for a model the user has not sized by hand. */
function automaticContextWindow(type: ProviderType, modelId: string): number {
  return getModelContextLength(type, modelId) || DEFAULT_CONTEXT_WINDOW
}

/** The window the dialog opens with, and whether the user chose it. */
function openingContextWindow(values: Partial<LlmProviderConfig>) {
  const saved = values.contextWindow || DEFAULT_CONTEXT_WINDOW
  if (!values.modelId) return { value: saved, automatic: true }
  const value = automaticContextWindow(values.type || 'openai', values.modelId)
  if (!values.id) return { value, automatic: true }
  return { value: saved, automatic: saved === value }
}

/**
 * Shown on a credential field when editing a provider that already has one
 * stored. Reads never return the secret, and the server keeps the stored value
 * when the field is submitted blank, so editing does not require re-entering it.
 */
const KEEP_SAVED_PLACEHOLDER = 'Leave blank to keep the saved value'

// Managed-auth (OAuth) providers drop custom headers server-side, so the editor
// is hidden for them rather than letting users save headers that would be
// silently ignored. Keep in sync with the provider factories that omit
// config.headers.
const HEADERLESS_PROVIDER_TYPES = new Set<string>([
  'chatgpt-pro',
  'github-copilot',
  'qwen-code',
])

function headerEntries(headers: LlmProviderConfig['headers']) {
  return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }))
}

/** Stands for "nothing chosen" in the list, which cannot hold an empty value. */
const PROVIDER_DEFAULT = 'default'

/**
 * Empty where nothing is sent until the user chooses: what an
 * OpenAI-compatible server accepts is not known.
 */
function defaultReasoningEffort(type?: ProviderType) {
  if (type === 'openai-compatible') return ''
  return type === 'chatgpt-pro' ? 'medium' : 'high'
}

/**
 * Valid temperature range by provider. models.dev only says whether temperature
 * is supported, not its range, so this encodes the provider-level limits.
 * Anthropic caps at 1.0 (the SDK clamps anything higher); most others accept 0-2.
 */
function getTemperatureRange(type?: ProviderType): {
  min: number
  max: number
} {
  if (type === 'anthropic') return { min: 0, max: 1 }
  return { min: 0, max: 2 }
}

/** Why a temperature has no effect on this model, or null when it has one. */
function temperatureBlockedBy(
  type: ProviderType,
  modelId: string,
  model: ModelInfo | undefined,
): string | null {
  if (model?.supportsTemperature === false) {
    return 'This model does not support temperature'
  }
  if (thinkingReplacesTemperature(type, modelId)) {
    return 'Not used: this model thinks before it answers'
  }
  return null
}

function temperatureNote(temperature: number | null | undefined): string {
  return temperature == null
    ? 'Empty: the provider’s default is used'
    : 'Controls response randomness'
}

/** Picks a sensible default effort from a model's allowed levels. */
function pickDefaultEffort(options: string[]): string {
  if (options.includes('medium')) return 'medium'
  if (options.includes('high')) return 'high'
  return options[Math.floor(options.length / 2)] ?? 'medium'
}

/** The effort the list shows as selected. */
function shownEffort(
  effort: string | undefined,
  options: string[],
  isOptional: boolean,
): string {
  if (effort && options.includes(effort)) return effort
  return isOptional ? PROVIDER_DEFAULT : pickDefaultEffort(options)
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1000000)
    return `${(tokens / 1000000).toFixed(tokens % 1000000 === 0 ? 0 : 1)}M`
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return `${tokens}`
}

function setupGuideLabel(type: ProviderType, providerName?: string): string {
  if (type === 'moonshot') return 'How to get a Kimi API key'
  return providerName ? `${providerName} setup guide` : 'Provider setup guide'
}

function isProviderTypeOptionSupported(
  value: ProviderType,
  supports: (feature: Feature) => boolean,
): boolean {
  if (value === 'chatgpt-pro') return supports(Feature.CHATGPT_PRO_SUPPORT)
  if (value === 'github-copilot')
    return supports(Feature.GITHUB_COPILOT_SUPPORT)
  if (value === 'qwen-code') return supports(Feature.QWEN_CODE_SUPPORT)
  return true
}

function getVisibleProviderTypeOptions(
  supports: (feature: Feature) => boolean,
) {
  return providerTypeOptions.filter((opt) =>
    isProviderTypeOptionSupported(opt.value, supports),
  )
}

function isProviderTestable(input: {
  type: ProviderType
  modelId: string
  baseUrl?: string
  apiKey?: string
  resourceName?: string
  accessKeyId?: string
  secretAccessKey?: string
  region?: string
  /**
   * Credentials already held by the server for this provider. Reads do not
   * return the values, so editing one leaves the fields blank; a stored
   * credential satisfies the requirement exactly as a typed one does, and
   * leaving it blank keeps what is stored.
   */
  stored?: {
    hasApiKey?: boolean
    hasAccessKeyId?: boolean
    hasSecretAccessKey?: boolean
    hasSessionToken?: boolean
  }
}): boolean {
  if (!input.modelId) return false

  const hasApiKey = Boolean(input.apiKey || input.stored?.hasApiKey)
  const hasAccessKeyId = Boolean(
    input.accessKeyId || input.stored?.hasAccessKeyId,
  )
  const hasSecretAccessKey = Boolean(
    input.secretAccessKey || input.stored?.hasSecretAccessKey,
  )

  if (
    input.type === 'chatgpt-pro' ||
    input.type === 'github-copilot' ||
    input.type === 'qwen-code'
  ) {
    return true
  }

  if (input.type === 'azure') {
    return Boolean((input.resourceName || input.baseUrl) && hasApiKey)
  }
  if (input.type === 'bedrock') {
    return Boolean(hasAccessKeyId && hasSecretAccessKey && input.region)
  }
  if (!input.baseUrl) return false
  if (!['ollama', 'lmstudio'].includes(input.type) && !hasApiKey) {
    return false
  }
  return true
}

export interface NewProviderDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialValues?: Partial<LlmProviderConfig>
  onSave: (provider: LlmProviderConfig) => Promise<void>
}

export const NewProviderDialog: FC<NewProviderDialogProps> = ({
  open,
  onOpenChange,
  initialValues,
  onSave,
}) => {
  const [isTesting, setIsTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [modelSearch, setModelSearch] = useState('')
  const modelListRef = useRef<HTMLDivElement>(null)
  const contextIsAutomatic = useRef(true)
  const { supports } = useCapabilities()
  const { baseUrl: agentServerUrl } = useAgentServerUrl()

  const filteredProviderTypeOptions = getVisibleProviderTypeOptions(supports)

  const form = useForm<ProviderFormValues>({
    resolver: zodResolver(providerFormSchema),
    defaultValues: {
      type: initialValues?.type || 'openai',
      name: initialValues?.name || '',
      baseUrl:
        initialValues?.baseUrl || getDefaultBaseUrlForProviders('openai'),
      modelId: initialValues?.modelId || '',
      apiKey: initialValues?.apiKey || '',
      headers: headerEntries(initialValues?.headers),
      supportsImages: initialValues?.supportsImages ?? false,
      contextWindow: initialValues?.contextWindow || DEFAULT_CONTEXT_WINDOW,
      temperature: initialValues?.temperature ?? null,
      resourceName: initialValues?.resourceName || '',
      accessKeyId: initialValues?.accessKeyId || '',
      secretAccessKey: initialValues?.secretAccessKey || '',
      region: initialValues?.region || '',
      sessionToken: initialValues?.sessionToken || '',
      hasApiKey: initialValues?.hasApiKey ?? false,
      hasAccessKeyId: initialValues?.hasAccessKeyId ?? false,
      hasSecretAccessKey: initialValues?.hasSecretAccessKey ?? false,
      originalType: initialValues?.type,
      reasoningEffort:
        initialValues?.reasoningEffort ||
        defaultReasoningEffort(initialValues?.type),
      reasoningSummary: initialValues?.reasoningSummary || 'auto',
    },
  })

  const watchedType = form.watch('type')
  const watchedModelId = form.watch('modelId')

  const watchedTemperature = form.watch('temperature')
  const watchedReasoningEffort = form.watch('reasoningEffort')
  const watchedHeaders = form.watch('headers')
  const watchedApiKey = form.watch('apiKey')
  const watchedBaseUrl = form.watch('baseUrl')
  const watchedResourceName = form.watch('resourceName')
  const watchedAccessKeyId = form.watch('accessKeyId')
  const watchedSecretAccessKey = form.watch('secretAccessKey')
  const watchedRegion = form.watch('region')
  const watchedSessionToken = form.watch('sessionToken')

  // Editing a provider that already has a credential stored: the field is
  // optional (blank keeps the saved value), so drop the required marker and the
  // "enter a key" placeholder that make a saved credential read as missing. The
  // stored credential only applies while the type is unchanged; switching the
  // provider type re-requires the new type's own credential.
  const typeUnchanged = watchedType === initialValues?.type
  const savedApiKey = Boolean(initialValues?.hasApiKey) && typeUnchanged
  const savedAccessKeyId =
    Boolean(initialValues?.hasAccessKeyId) && typeUnchanged
  const savedSecretAccessKey =
    Boolean(initialValues?.hasSecretAccessKey) && typeUnchanged

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional - clear result when anything the test sends changes
  useEffect(() => {
    setTestResult(null)
  }, [
    watchedType,
    watchedModelId,
    watchedApiKey,
    watchedBaseUrl,
    watchedResourceName,
    watchedAccessKeyId,
    watchedSecretAccessKey,
    watchedRegion,
    watchedSessionToken,
    watchedHeaders,
    watchedReasoningEffort,
    watchedTemperature,
  ])

  const modelInfoList = getModelsForProvider(watchedType as ProviderType)
  const selectedModel: ModelInfo | undefined = modelInfoList.find(
    (m) => m.modelId === watchedModelId,
  )
  const showReasoning = modelSupportsReasoning(selectedModel)
  const reasoningEffortOptions = getReasoningEffortOptions(
    selectedModel,
    watchedType as ProviderType,
  )
  const effortIsOptional = watchedType === 'openai-compatible'
  const temperatureBlock = temperatureBlockedBy(
    watchedType as ProviderType,
    watchedModelId,
    selectedModel,
  )
  const temperatureRange = getTemperatureRange(watchedType as ProviderType)

  // Context window guardrails for catalog models with a known window.
  const modelDefaultContext = selectedModel?.contextLength
  const watchedContextWindow = form.watch('contextWindow')
  const contextIsCustom =
    modelDefaultContext !== undefined &&
    watchedContextWindow !== modelDefaultContext
  const contextExceedsMax =
    modelDefaultContext !== undefined &&
    typeof watchedContextWindow === 'number' &&
    watchedContextWindow > modelDefaultContext
  const resetContextWindow = () => {
    if (modelDefaultContext !== undefined) {
      form.setValue('contextWindow', modelDefaultContext)
      contextIsAutomatic.current = true
    }
  }
  const resetContextLink = (
    <button
      type="button"
      onClick={resetContextWindow}
      className="cursor-pointer text-primary hover:underline"
    >
      Reset
    </button>
  )

  const modelFuse = useMemo(
    () =>
      new Fuse(modelInfoList, {
        keys: ['modelId'],
        threshold: 0.4,
        distance: 100,
      }),
    [modelInfoList],
  )

  const { customModelId, models: filteredModels } = getModelPickerRows(
    modelSearch,
    modelInfoList,
    (query) => modelFuse.search(query).map((r) => r.item),
  )

  // An automatic window belongs to the model it was filled in for: kept for a
  // smaller one it blocks Save, or overflows a model outside the catalog on the
  // first long chat. One the user chose stays, unless the new model is known to
  // be smaller.
  const fitContextWindow = (modelId: string) => {
    if (!modelId) return
    const type = watchedType as ProviderType
    const limit = getModelContextLength(type, modelId)
    const tooLarge = !!limit && form.getValues('contextWindow') > limit
    if (!contextIsAutomatic.current && !tooLarge) return
    form.setValue('contextWindow', automaticContextWindow(type, modelId))
    contextIsAutomatic.current = true
  }

  const commitModelId = (modelId: string) => {
    form.setValue('modelId', modelId)
    fitContextWindow(modelId)
    const info = modelInfoList.find((m) => m.modelId === modelId)
    if (info?.supportsImages !== undefined) {
      form.setValue('supportsImages', info.supportsImages)
    }
    // Reset effort to a level this model actually supports.
    form.setValue(
      'reasoningEffort',
      pickDefaultEffort(
        getReasoningEffortOptions(info, watchedType as ProviderType),
      ),
    )
    setModelPickerOpen(false)
    setModelSearch('')
  }

  const handleTypeChange = (newType: ProviderType) => {
    form.setValue('type', newType)
    form.setValue('baseUrl', getDefaultBaseUrlForProviders(newType))
    form.setValue('reasoningEffort', defaultReasoningEffort(newType))
    form.setValue('modelId', '')
  }

  // Runs on every open, not only for new values: editing the same provider again
  // passes the same object, and would otherwise bring back edits that were
  // cancelled, ready to be saved.
  useEffect(() => {
    if (open && initialValues) {
      const contextWindow = openingContextWindow(initialValues)
      contextIsAutomatic.current = contextWindow.automatic
      form.reset({
        type: initialValues.type || 'openai',
        name: initialValues.name || '',
        baseUrl:
          initialValues.baseUrl ||
          getDefaultBaseUrlForProviders(initialValues.type || 'openai'),
        modelId: initialValues.modelId || '',
        apiKey: initialValues.apiKey || '',
        headers: headerEntries(initialValues.headers),
        supportsImages: initialValues.supportsImages ?? false,
        contextWindow: contextWindow.value,
        temperature: initialValues.temperature ?? null,
        resourceName: initialValues.resourceName || '',
        accessKeyId: initialValues.accessKeyId || '',
        secretAccessKey: initialValues.secretAccessKey || '',
        region: initialValues.region || '',
        sessionToken: initialValues.sessionToken || '',
        hasApiKey: initialValues.hasApiKey ?? false,
        hasAccessKeyId: initialValues.hasAccessKeyId ?? false,
        hasSecretAccessKey: initialValues.hasSecretAccessKey ?? false,
        originalType: initialValues.type,
        reasoningEffort:
          initialValues.reasoningEffort ||
          defaultReasoningEffort(initialValues.type),
        reasoningSummary: initialValues.reasoningSummary || 'auto',
      })
    }
  }, [open, initialValues, form])

  useEffect(() => {
    if (open && !initialValues) {
      const defaultType = 'openai'
      contextIsAutomatic.current = true
      form.reset({
        type: defaultType,
        name: '',
        baseUrl: getDefaultBaseUrlForProviders(defaultType),
        modelId: '',
        apiKey: '',
        headers: [],
        supportsImages: false,
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        temperature: null,
        resourceName: '',
        accessKeyId: '',
        secretAccessKey: '',
        region: '',
        sessionToken: '',
        hasApiKey: false,
        hasAccessKeyId: false,
        hasSecretAccessKey: false,
        originalType: undefined,
        reasoningEffort: defaultReasoningEffort(defaultType),
        reasoningSummary: 'auto',
      })
    }
    setTestResult(null)
  }, [open, initialValues, form])

  const onSubmit = async (values: ProviderFormValues) => {
    // The buttons still work while the dialog fades out. A second click there
    // must not save again.
    if (!open) return
    const normalizedValues = normalizeProviderFormValues(values)
    const provider: LlmProviderConfig = {
      id: initialValues?.id || crypto.randomUUID(),
      ...normalizedValues,
      createdAt: initialValues?.createdAt || Date.now(),
      updatedAt: Date.now(),
    }

    try {
      await onSave(provider)
    } catch (error) {
      // A refused save keeps the dialog open with what was typed; say why
      // instead of leaving Save looking like it did nothing.
      toast.error('Couldn’t save the provider', {
        description: error instanceof Error ? error.message : undefined,
      })
      logError(error, { message: 'Failed to save LLM provider' })
      return
    }
    onOpenChange(false)
  }

  const canTest = isProviderTestable({
    type: watchedType as ProviderType,
    modelId: watchedModelId,
    baseUrl: watchedBaseUrl,
    apiKey: watchedApiKey,
    resourceName: watchedResourceName,
    accessKeyId: watchedAccessKeyId,
    secretAccessKey: watchedSecretAccessKey,
    region: watchedRegion,
    // A saved credential only counts while the type is unchanged; after a type
    // switch the Test needs the new type's own credential entered.
    stored: typeUnchanged ? initialValues : undefined,
  })

  const handleTest = async () => {
    if (!(await form.trigger('headers'))) return
    if (!agentServerUrl) {
      setTestResult({
        success: false,
        message: 'Server URL not available',
      })
      return
    }

    setIsTesting(true)
    setTestResult(null)

    try {
      const values = normalizeProviderFormValues(form.getValues())

      const result = await testProvider(
        {
          // The real id (when editing) lets the server fill a blank key from
          // the saved credential; a new provider has no saved row to reuse.
          id: initialValues?.id ?? 'test',
          type: values.type,
          name: values.name || 'Test',
          baseUrl: values.baseUrl,
          headers: values.headers,
          modelId: values.modelId,
          apiKey: values.apiKey,
          supportsImages: values.supportsImages,
          contextWindow: values.contextWindow,
          temperature: values.temperature,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          resourceName: values.resourceName,
          accessKeyId: values.accessKeyId,
          secretAccessKey: values.secretAccessKey,
          region: values.region,
          sessionToken: values.sessionToken,
          reasoningEffort: values.reasoningEffort,
          reasoningSummary: values.reasoningSummary,
        },
        agentServerUrl,
      )

      setTestResult(result)
    } catch (error) {
      setTestResult({
        success: false,
        message: error instanceof Error ? error.message : 'Test failed',
      })
    } finally {
      setIsTesting(false)
    }
  }

  const providerTemplate = getProviderTemplate(watchedType as ProviderType)
  const setupGuideUrl = providerTemplate?.setupGuideUrl
  const providerName = providerTemplate?.name
  const setupGuideText = setupGuideLabel(
    watchedType as ProviderType,
    providerName,
  )
  const modelCatalogHint = getIncompleteCatalogHint(
    watchedType as ProviderType,
    modelInfoList.length,
    providerName,
  )

  const handleSetupGuideClick = (e: React.MouseEvent) => {
    e.preventDefault()
    if (setupGuideUrl) chrome.tabs.create({ url: setupGuideUrl })
  }

  // Reasoning summaries are an OpenAI-family concept; other providers stream
  // reasoning text without a separate summary control.
  const showReasoningSummary =
    watchedType === 'openai' ||
    watchedType === 'azure' ||
    watchedType === 'chatgpt-pro'

  const renderReasoningControls = () => (
    <div className="space-y-4 border-border border-t pt-4">
      <h4 className="font-medium text-sm">Reasoning</h4>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField
          control={form.control}
          name="reasoningEffort"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Reasoning Effort</FormLabel>
              <Select
                onValueChange={(value) =>
                  field.onChange(value === PROVIDER_DEFAULT ? '' : value)
                }
                value={shownEffort(
                  field.value,
                  reasoningEffortOptions,
                  effortIsOptional,
                )}
              >
                <FormControl>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {effortIsOptional && (
                    <SelectItem value={PROVIDER_DEFAULT}>
                      Provider default
                    </SelectItem>
                  )}
                  {reasoningEffortOptions.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value.charAt(0).toUpperCase() + value.slice(1)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormDescription>
                How much the model thinks before responding
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        {showReasoningSummary && (
          <FormField
            control={form.control}
            name="reasoningSummary"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Reasoning Summary</FormLabel>
                <Select
                  onValueChange={field.onChange}
                  value={field.value || 'auto'}
                >
                  <FormControl>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    <SelectItem value="auto">Auto</SelectItem>
                    <SelectItem value="concise">Concise</SelectItem>
                    <SelectItem value="detailed">Detailed</SelectItem>
                  </SelectContent>
                </Select>
                <FormDescription>
                  Detail level of visible thinking steps
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
      </div>
    </div>
  )

  const renderProviderSpecificFields = () => {
    if (
      isCredentiallessProviderType(watchedType) &&
      watchedType !== 'chatgpt-pro'
    ) {
      const name = watchedType === 'github-copilot' ? 'GitHub' : 'Qwen Code'
      return (
        <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-green-700 text-sm dark:border-green-800 dark:bg-green-950 dark:text-green-300">
          Credentials are managed via {name} OAuth. No API key needed.
        </div>
      )
    }

    if (watchedType === 'chatgpt-pro') {
      return (
        <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-green-700 text-sm dark:border-green-800 dark:bg-green-950 dark:text-green-300">
          Credentials are managed via OAuth. No API key needed.
        </div>
      )
    }

    if (watchedType === 'azure') {
      return (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              control={form.control}
              name="resourceName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Resource Name *</FormLabel>
                  <FormControl>
                    <Input placeholder="your-resource-name" {...field} />
                  </FormControl>
                  <FormDescription>Azure OpenAI resource name</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="baseUrl"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Base URL Override</FormLabel>
                  <FormControl>
                    <Input placeholder="Optional custom URL" {...field} />
                  </FormControl>
                  <FormDescription>
                    Overrides resource name if set
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          <FormField
            control={form.control}
            name="apiKey"
            render={({ field }) => (
              <FormItem>
                <FormLabel>API Key{savedApiKey ? '' : ' *'}</FormLabel>
                <FormControl>
                  <Input
                    type="password"
                    placeholder={
                      savedApiKey
                        ? KEEP_SAVED_PLACEHOLDER
                        : 'Enter your Azure API key'
                    }
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </>
      )
    }

    if (watchedType === 'bedrock') {
      return (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              control={form.control}
              name="accessKeyId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    Access Key ID{savedAccessKeyId ? '' : ' *'}
                  </FormLabel>
                  <FormControl>
                    <Input
                      placeholder={
                        savedAccessKeyId ? KEEP_SAVED_PLACEHOLDER : 'AKIA...'
                      }
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="secretAccessKey"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    Secret Access Key{savedSecretAccessKey ? '' : ' *'}
                  </FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      placeholder={
                        savedSecretAccessKey
                          ? KEEP_SAVED_PLACEHOLDER
                          : 'Enter your secret access key'
                      }
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              control={form.control}
              name="region"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Region *</FormLabel>
                  <FormControl>
                    <Input placeholder="us-east-1" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="sessionToken"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Session Token</FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      placeholder="Optional (for STS credentials)"
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>
                    Required for temporary credentials
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
        </>
      )
    }

    return (
      <>
        <FormField
          control={form.control}
          name="baseUrl"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Base URL *</FormLabel>
              <FormControl>
                <Input placeholder="https://api.openai.com/v1" {...field} />
              </FormControl>
              {watchedType === 'openai' && (
                <FormDescription>
                  If your custom endpoint doesn't work with OpenAI, try the
                  OpenAI Compatible provider template instead.
                </FormDescription>
              )}
              {watchedType === 'openai-compatible' && (
                <FormDescription>
                  <code>/chat/completions</code> is appended automatically, so
                  enter only the base URL (e.g.{' '}
                  <code>https://opencode.ai/zen/go/v1</code>), not the full
                  endpoint.
                </FormDescription>
              )}
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="apiKey"
          render={({ field }) => {
            const isApiKeyOptional = ['ollama', 'lmstudio'].includes(
              watchedType,
            )
            return (
              <FormItem>
                <FormLabel>
                  API Key{isApiKeyOptional || savedApiKey ? '' : ' *'}
                </FormLabel>
                <FormControl>
                  <Input
                    type="password"
                    placeholder={
                      savedApiKey
                        ? KEEP_SAVED_PLACEHOLDER
                        : isApiKeyOptional
                          ? 'Enter your API key (optional)'
                          : 'Enter your API key'
                    }
                    {...field}
                  />
                </FormControl>
                <FormDescription>
                  Your API key is encrypted and stored locally.{' '}
                  {setupGuideUrl && (
                    <a
                      href={setupGuideUrl}
                      onClick={handleSetupGuideClick}
                      className="inline-flex cursor-pointer items-center gap-1 text-primary hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {setupGuideText}
                    </a>
                  )}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )
          }}
        />
      </>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {initialValues?.id ? 'Edit Provider' : 'Configure New Provider'}
          </DialogTitle>
          <DialogDescription>
            {initialValues?.id
              ? 'Update your LLM provider configuration.'
              : 'Add a new LLM provider configuration with API key and model settings.'}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="type"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Provider Type *</FormLabel>
                    <Select
                      onValueChange={(v) => handleTypeChange(v as ProviderType)}
                      value={field.value}
                    >
                      <FormControl>
                        <SelectTrigger className="w-full">
                          <SelectValue placeholder="Select provider type" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {filteredProviderTypeOptions.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Provider Name *</FormLabel>
                    <FormControl>
                      <Input placeholder="e.g., Work OpenAI" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            {renderProviderSpecificFields()}

            <FormField
              control={form.control}
              name="modelId"
              render={({ field }) => (
                <FormItem className="flex flex-col">
                  <FormLabel>Model *</FormLabel>
                  {modelInfoList.length === 0 ? (
                    <FormControl>
                      <Input
                        placeholder={
                          watchedType === 'azure'
                            ? 'Enter your deployment name'
                            : watchedType === 'bedrock'
                              ? 'e.g., anthropic.claude-3-5-sonnet-20241022-v2:0'
                              : 'Enter model ID'
                        }
                        {...field}
                        onChange={(e) => {
                          field.onChange(e)
                          fitContextWindow(e.target.value)
                        }}
                      />
                    </FormControl>
                  ) : (
                    <Popover
                      // modal makes this popover own the scroll lock while open.
                      // Without it the Dialog's react-remove-scroll blocks wheel
                      // events over the body-portaled list, so it cannot scroll
                      // past its max height (only search could reach lower rows).
                      modal
                      open={modelPickerOpen}
                      onOpenChange={(isOpen) => {
                        setModelPickerOpen(isOpen)
                        if (!isOpen) setModelSearch('')
                      }}
                    >
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className={cn(
                            'flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs',
                            field.value
                              ? 'text-foreground'
                              : 'text-muted-foreground',
                          )}
                        >
                          <span className="truncate">
                            {field.value || 'Select or paste a model ID'}
                          </span>
                          <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        className="w-[var(--radix-popover-trigger-width)] p-0"
                        align="start"
                      >
                        <Command shouldFilter={false}>
                          <CommandInput
                            placeholder="Search or paste a model ID..."
                            value={modelSearch}
                            onValueChange={(v) => {
                              setModelSearch(v)
                              requestAnimationFrame(() => {
                                modelListRef.current?.scrollTo(0, 0)
                              })
                            }}
                          />
                          <CommandList ref={modelListRef}>
                            {customModelId !== null && (
                              <CommandGroup forceMount>
                                <CommandItem
                                  forceMount
                                  value={`custom:${customModelId}`}
                                  onSelect={() => commitModelId(customModelId)}
                                >
                                  <span className="flex-1 truncate">
                                    Use &quot;{customModelId}&quot;
                                  </span>
                                  <span className="ml-2 shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground uppercase tracking-wide">
                                    Custom
                                  </span>
                                  {field.value === customModelId && (
                                    <Check className="ml-2 h-4 w-4 shrink-0" />
                                  )}
                                </CommandItem>
                              </CommandGroup>
                            )}
                            {filteredModels.length > 0 && (
                              <CommandGroup>
                                {filteredModels.map((model) => (
                                  <CommandItem
                                    key={model.modelId}
                                    value={model.modelId}
                                    onSelect={() =>
                                      commitModelId(model.modelId)
                                    }
                                  >
                                    <span className="flex-1 truncate">
                                      {model.modelId}
                                    </span>
                                    {model.contextLength > 0 && (
                                      <span className="ml-2 shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                        {formatContextWindow(
                                          model.contextLength,
                                        )}
                                      </span>
                                    )}
                                    {field.value === model.modelId && (
                                      <Check className="ml-2 h-4 w-4 shrink-0" />
                                    )}
                                  </CommandItem>
                                ))}
                              </CommandGroup>
                            )}
                          </CommandList>
                          {/* cmdk re-selects the first item on every
                                keystroke, so the free-form row above is what
                                Enter commits until the user arrows away. */}
                          <p className="border-border border-t px-3 py-2 text-[11px] text-muted-foreground">
                            Model not listed? Type or paste its exact ID, then
                            press Enter.
                          </p>
                        </Command>
                      </PopoverContent>
                    </Popover>
                  )}
                  {modelCatalogHint && (
                    <FormDescription>{modelCatalogHint}</FormDescription>
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />

            {showReasoning && renderReasoningControls()}

            <div className="space-y-4 border-border border-t pt-4">
              <h4 className="font-medium text-sm">Model Configuration</h4>
              <FormField
                control={form.control}
                name="supportsImages"
                render={({ field }) => (
                  <FormItem className="flex items-center gap-2 space-y-0">
                    <FormControl>
                      <Checkbox
                        checked={field.value}
                        onCheckedChange={field.onChange}
                      />
                    </FormControl>
                    <FormLabel className="font-normal">
                      Supports Images
                    </FormLabel>
                  </FormItem>
                )}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField
                  control={form.control}
                  name="contextWindow"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Context Window Size</FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          aria-invalid={contextExceedsMax}
                          {...field}
                          onChange={(e) => {
                            field.onChange(Number(e.target.value))
                            contextIsAutomatic.current = e.target.value === ''
                          }}
                        />
                      </FormControl>
                      {contextExceedsMax && (
                        <p className="text-destructive text-sm">
                          Context window cannot exceed{' '}
                          {formatContextWindow(modelDefaultContext ?? 0)}.{' '}
                          {resetContextLink}
                        </p>
                      )}
                      {!contextExceedsMax && contextIsCustom && (
                        <FormDescription>
                          Custom value added. {resetContextLink}
                        </FormDescription>
                      )}
                      {!contextExceedsMax && !contextIsCustom && (
                        <FormDescription>
                          Auto-filled based on model
                        </FormDescription>
                      )}
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="temperature"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>
                        Temperature ({temperatureRange.min}-
                        {temperatureRange.max})
                      </FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          step="0.1"
                          min={temperatureRange.min}
                          max={temperatureRange.max}
                          placeholder="Provider default"
                          disabled={temperatureBlock !== null}
                          {...field}
                          value={temperatureBlock ? '' : (field.value ?? '')}
                          onChange={(e) =>
                            field.onChange(
                              e.target.value === ''
                                ? null
                                : Number(e.target.value),
                            )
                          }
                        />
                      </FormControl>
                      <FormDescription>
                        {temperatureBlock ??
                          temperatureNote(watchedTemperature)}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
            </div>

            {!HEADERLESS_PROVIDER_TYPES.has(watchedType) && (
              <ProviderHeadersFields />
            )}

            {testResult && (
              <div
                className={`flex items-center gap-2 rounded-lg border p-3 text-sm ${
                  testResult.waiting
                    ? 'border-border bg-muted text-muted-foreground'
                    : testResult.success
                      ? 'border-green-200 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-950 dark:text-green-300'
                      : 'border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-300'
                }`}
              >
                {testResult.waiting ? (
                  <Clock className="h-4 w-4 shrink-0" />
                ) : testResult.success ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0" />
                )}
                <span className="flex-1">{testResult.message}</span>
                {testResult.responseTime && (
                  <span className="text-xs opacity-70">
                    {testResult.responseTime}ms
                  </span>
                )}
              </div>
            )}

            <DialogFooter className="gap-3">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={handleTest}
                disabled={!canTest || isTesting}
              >
                {isTesting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {isTesting ? 'Testing...' : 'Test'}
              </Button>
              <Button
                type="submit"
                disabled={
                  isTesting || contextExceedsMax || form.formState.isSubmitting
                }
              >
                {initialValues?.id ? 'Update' : 'Save'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
