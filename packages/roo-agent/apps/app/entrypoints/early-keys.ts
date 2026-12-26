import { watchEarlyKeys } from '@/lib/voice/earlyKeys'

/** Loaded by the side panel ahead of the app itself. */
export default defineUnlistedScript(() => watchEarlyKeys(window))
