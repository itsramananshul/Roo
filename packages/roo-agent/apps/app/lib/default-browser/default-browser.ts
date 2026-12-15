/** Mirrors apps/server/src/lib/default-browser/default-browser-service.ts. */
export interface DefaultBrowserStatus {
  supported: boolean
  isDefault: boolean
  currentBrowser?: string
  method: 'system-prompt' | 'system-settings' | 'none'
  reason?: string
}

export interface MakeDefaultResult {
  outcome: 'already-default' | 'asked' | 'opened-settings'
}

async function readError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  return new Error(
    body.error ?? `Request failed with status ${response.status}`,
  )
}

export async function fetchDefaultBrowserStatus(
  baseUrl: string,
): Promise<DefaultBrowserStatus> {
  const response = await fetch(`${baseUrl}/default-browser`)
  if (!response.ok) throw await readError(response)
  return (await response.json()) as DefaultBrowserStatus
}

export async function makeRooDefaultBrowser(
  baseUrl: string,
): Promise<MakeDefaultResult> {
  const response = await fetch(`${baseUrl}/default-browser`, {
    method: 'POST',
  })
  if (!response.ok) throw await readError(response)
  return (await response.json()) as MakeDefaultResult
}
