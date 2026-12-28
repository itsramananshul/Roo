export {
  getFaviconUrl,
  type LlmHubProvider,
} from '@/lib/llm-hub/storage'

const LOCAL_IPV4 =
  /^(?:0\.0\.0\.0|127(?:\.\d+){3}|10(?:\.\d+){3}|192\.168(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2})$/

/** Whether a host names this computer or a machine in the home network. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return (
    host === '[::1]' ||
    LOCAL_IPV4.test(host) ||
    /\.(?:localhost|local)$/.test(host) ||
    // A name without a dot ("localhost", "nas") cannot be a public site.
    /^[^.:]+$/.test(host)
  )
}

/** What was typed as the full address to save, or null when it is not one. */
export function toHubUrl(input: string): string | null {
  const typed = input.trim()
  // The scheme is matched whole: "httpbin.org" begins with "http" but has none.
  if (/^https?:\/\//i.test(typed)) {
    if (!URL.canParse(typed)) return null
    return typed.endsWith('/') ? typed.slice(0, -1) : typed
  }
  let hostname: string
  try {
    hostname = new URL(`http://${typed}`).hostname
  } catch {
    return null
  }
  // A local AI usually serves plain http; a bare "localhost:3000" saved as
  // https fails its TLS handshake.
  const url = `${isLocalHost(hostname) ? 'http' : 'https'}://${typed}`
  if (!URL.canParse(url)) return null
  return url.endsWith('/') ? url.slice(0, -1) : url
}
