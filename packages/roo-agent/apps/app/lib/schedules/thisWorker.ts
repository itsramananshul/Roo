import { storage } from '@wxt-dev/storage'
import { mcpServerStorage } from '@/lib/mcp/mcpServerStorage'
import { personalizationStorage } from '../personalization/personalizationStorage'

const profileIdStorage = storage.defineItem<string | null>(
  'local:browser-profile-id',
  { fallback: null },
)

/** New for every start of the background worker, unlike the profile's id. */
const workerId = crypto.randomUUID()

let creating: Promise<string> | undefined

/** Stable for this browser profile; other profiles have their own. */
export async function browserProfileId(): Promise<string> {
  const known = await profileIdStorage.getValue()
  if (known) return known
  creating ??= (async () => {
    await profileIdStorage.setValue(crypto.randomUUID())
    // Read back: another page of this profile may have written one as well.
    return (await profileIdStorage.getValue()) as string
  })().finally(() => {
    creating = undefined
  })
  return creating
}

export interface ThisWorker {
  profileId: string
  workerId: string
  /** Whether a task would get apps or personalization from this profile. */
  ownSetup: boolean
}

/** How this background worker introduces itself to the shared server. */
export async function thisWorker(): Promise<ThisWorker> {
  const servers = (await mcpServerStorage.getValue()) ?? []
  const personalization = (await personalizationStorage.getValue()) ?? ''
  return {
    profileId: await browserProfileId(),
    workerId,
    ownSetup: servers.length > 0 || personalization.trim() !== '',
  }
}
