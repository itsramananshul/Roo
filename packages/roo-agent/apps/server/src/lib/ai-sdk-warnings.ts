import { logger } from './logger'

interface AiSdkWarnings {
  warnings: ReadonlyArray<{ type?: string; setting?: string; message?: string }>
  provider?: string
  model?: string
}

type WarningSink = (text: string) => void

/**
 * Logs each distinct AI SDK warning once. By default the SDK prints a process
 * warning every time, and some fire on every streamed chunk or every turn
 * (a deprecated field on saved tool-error parts produced 85k lines in one
 * day), which buried real errors in the log.
 */
export function createAiSdkWarningLogger(sink: WarningSink) {
  const seen = new Set<string>()
  return (options: AiSdkWarnings) => {
    for (const warning of options.warnings) {
      const text = [
        warning.type,
        warning.setting,
        warning.message,
        options.provider,
        options.model,
      ]
        .filter(Boolean)
        .join(' | ')
      if (seen.has(text)) continue
      if (seen.size > 500) seen.clear()
      seen.add(text)
      sink(text)
    }
  }
}

export function installAiSdkWarningLogger(): void {
  ;(globalThis as { AI_SDK_LOG_WARNINGS?: unknown }).AI_SDK_LOG_WARNINGS =
    createAiSdkWarningLogger((text) =>
      logger.warn('AI SDK warning', { warning: text }),
    )
}
