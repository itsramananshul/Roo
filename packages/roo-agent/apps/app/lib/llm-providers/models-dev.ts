import data from './models-dev-data.json'

export type ReasoningControlType = 'effort' | 'toggle' | 'budget_tokens'

export interface ReasoningControl {
  type: ReasoningControlType
  values: string[]
}

export interface ModelsDevModel {
  id: string
  name: string
  contextWindow: number
  maxOutput: number
  supportsImages: boolean
  supportsReasoning: boolean
  supportsToolCall: boolean
  supportsTemperature: boolean
  reasoningControls?: ReasoningControl[]
  inputCost?: number
  outputCost?: number
}

export interface ModelsDevProvider {
  name: string
  api?: string
  doc: string
  models: ModelsDevModel[]
}

const modelsDevData: Record<string, ModelsDevProvider> = data as Record<
  string,
  ModelsDevProvider
>

export function getModelsDevProvider(
  providerId: string,
): ModelsDevProvider | undefined {
  return modelsDevData[providerId]
}

/**
 * Whether the catalog says a model reasons. Unknown/custom models stay unknown:
 * the server still attempts reasoning for them, but never forces it on a model
 * that may refuse it.
 */
export function catalogSupportsReasoning(
  providerId: string,
  modelId: string,
): boolean | undefined {
  return getModelsDevModels(providerId).find((m) => m.id === modelId)
    ?.supportsReasoning
}

export function getModelsDevModels(providerId: string): ModelsDevModel[] {
  return modelsDevData[providerId]?.models ?? []
}
