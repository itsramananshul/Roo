const AZURE_OPENAI_HOSTS = [
  '.openai.azure.com',
  '.cognitiveservices.azure.com',
  '.services.ai.azure.com',
]

/**
 * The Azure portal shows a resource's endpoint without a path, but its OpenAI
 * API lives under `/openai` and @ai-sdk/azure only appends `/v1`. Adds the
 * missing part to a bare Azure endpoint; any other URL is used as entered.
 */
export function resolveAzureBaseUrl(baseUrl: string): string {
  if (!URL.canParse(baseUrl)) return baseUrl
  const { origin, hostname, pathname } = new URL(baseUrl)
  const isBareAzureEndpoint =
    pathname === '/' &&
    AZURE_OPENAI_HOSTS.some((suffix) => hostname.endsWith(suffix))
  return isBareAzureEndpoint ? `${origin}/openai` : baseUrl
}
