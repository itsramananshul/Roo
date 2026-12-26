export {
  getFaviconUrl,
  type LlmHubProvider,
} from '@/lib/llm-hub/storage'

/** What was typed as the full address to save, or null when it is not one. */
export function toHubUrl(input: string): string | null {
  const typed = input.trim()
  // The scheme is matched whole: "httpbin.org" begins with "http" but has none.
  const url = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`
  if (!URL.canParse(url)) return null
  return url.endsWith('/') ? url.slice(0, -1) : url
}
