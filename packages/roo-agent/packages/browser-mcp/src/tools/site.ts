/** Second-level names under which countries hand out domains (co.uk). */
const SHARED_SECOND_LEVEL = /^(ac|co|com|edu|gov|net|org)$/

/**
 * What two tabs of one site have in common: the domain without its
 * subdomains, as a sign-in often has its own. An address without a domain
 * (localhost, an IP) counts with its port. A wrong guess costs one look.
 */
export function siteOf(url: string | undefined): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url ?? '')
  } catch {
    return undefined
  }
  if (!/^https?:$/.test(parsed.protocol)) return undefined
  const labels = parsed.hostname.split('.')
  if (labels.length < 2 || /^[\d.]+$|:/.test(parsed.hostname))
    return parsed.host
  const short =
    labels.length > 2 && SHARED_SECOND_LEVEL.test(labels.at(-2) ?? '')
  return labels.slice(short ? -3 : -2).join('.')
}
