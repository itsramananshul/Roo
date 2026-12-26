import { expect, it, mock } from 'bun:test'
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const unreachable = async () => {
  throw new Error('Failed to fetch')
}
mock.module('./llm-providers.api', () => ({
  deleteProvider: unreachable,
  fetchDefaultProviderId: unreachable,
  listProviders: unreachable,
  putDefaultProvider: unreachable,
  putProvider: unreachable,
}))
mock.module('./llm-providers.revision', () => ({
  watchProviderRevision: () => () => {},
}))
const { useDefaultProviderIdQuery, useLlmProviders } = await import(
  './llm-providers.hooks'
)

// The re-read after a failed save retries for seconds while the server is
// down, and the message to the user waited for it.
it('reports a failed default at once', async () => {
  // What the library does in a page; without a window it does not retry.
  const client = new QueryClient({ defaultOptions: { queries: { retry: 3 } } })
  // The page showing the current default, which the re-read is for.
  const stop = new QueryObserver(client, {
    queryKey: useDefaultProviderIdQuery.getKey(),
    queryFn: unreachable,
    initialData: 'a',
  }).subscribe(() => {})

  let setDefault: ((id: string) => Promise<void>) | undefined
  const Probe = () => {
    setDefault = useLlmProviders().setDefaultProvider
    return null
  }
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(Probe)),
  )
  const outcome = setDefault?.('b').then(
    () => 'saved',
    () => 'failed',
  )
  expect(
    await Promise.race([outcome, Bun.sleep(300).then(() => 'still waiting')]),
  ).toBe('failed')
  expect(client.getQueryData<string>(useDefaultProviderIdQuery.getKey())).toBe(
    'a',
  )
  stop()
  client.clear()
})
