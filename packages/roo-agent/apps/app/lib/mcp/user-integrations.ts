export interface UserMCPIntegrationsList {
  integrations: {
    name: string
    is_authenticated: boolean
  }[]
  count: number
}

/**
 * Managed apps whose sign-in state allows sending them as connected apps.
 * Apps are kept when the state is unknown (the service could not be asked),
 * and dropped only when a successful answer shows they are not signed in.
 */
export function filterSignedInManagedServers(
  names: readonly string[],
  integrations: UserMCPIntegrationsList | undefined,
): string[] {
  if (!integrations) return [...names]
  const signedIn = new Set(
    (integrations.integrations ?? [])
      .filter((integration) => integration.is_authenticated)
      .map((integration) => integration.name),
  )
  return names.filter((name) => signedIn.has(name))
}
