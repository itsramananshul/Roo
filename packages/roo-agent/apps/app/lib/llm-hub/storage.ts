import { getRooAdapter } from '@/lib/browser/adapter'
import { BROWSER_PREFS } from '@/lib/browser/prefs'
import { localFaviconUrl } from '@/lib/getFavicons'

/** @public */
export interface LlmHubProvider {
  name: string
  url: string
}

async function readProviders(): Promise<LlmHubProvider[]> {
  const providersPref = await getRooAdapter().getPref(
    BROWSER_PREFS.THIRD_PARTY_LLM_PROVIDERS,
  )
  return (providersPref?.value as LlmHubProvider[]) || []
}

export async function loadProviders(): Promise<LlmHubProvider[]> {
  try {
    return await readProviders()
  } catch {
    return []
  }
}

/** The position the browser's chat panel has selected, when readable. */
export async function loadSelectedProvider(): Promise<number | undefined> {
  try {
    const pref = await getRooAdapter().getPref(
      BROWSER_PREFS.THIRD_PARTY_LLM_SELECTED_PROVIDER,
    )
    return typeof pref?.value === 'number' ? pref.value : undefined
  } catch {
    return undefined
  }
}

/** Moves the browser's selected chat position, keeping the stored list. */
export async function saveSelectedProvider(index: number): Promise<boolean> {
  try {
    return await getRooAdapter().setPref(
      BROWSER_PREFS.THIRD_PARTY_LLM_SELECTED_PROVIDER,
      index,
    )
  } catch {
    return false
  }
}

/**
 * Applies a change to the stored list and returns the list as saved.
 *
 * Throws when the list cannot be read or written. Reading a failure as an empty
 * list here would save the change over every provider the user has.
 */
export async function changeProviders(
  change: (current: LlmHubProvider[]) => LlmHubProvider[],
): Promise<LlmHubProvider[]> {
  const next = change(await readProviders())
  const saved = await getRooAdapter().setPref(
    BROWSER_PREFS.THIRD_PARTY_LLM_PROVIDERS,
    next,
  )
  if (!saved) throw new Error('The browser did not save the chat provider list')
  return next
}

export function getFaviconUrl(url: string, size = 128): string | undefined {
  try {
    const normalized = url.trim()
    if (!normalized) return undefined
    const parsed = new URL(
      normalized.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:/)
        ? normalized
        : `https://${normalized}`,
    )
    return localFaviconUrl(parsed.href, size)
  } catch {
    return undefined
  }
}
