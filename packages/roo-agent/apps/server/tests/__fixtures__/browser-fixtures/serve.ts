import { readEnv } from '@roo/shared/env/roo-env'
import { fixtureRouteList, startBrowserFixtureServer } from './app'

const port = readEnv('ROO_FIXTURE_PORT')
  ? Number(readEnv('ROO_FIXTURE_PORT'))
  : undefined

const server = await startBrowserFixtureServer({ port })

console.log(`Roo tool fixtures: ${server.baseUrl}`)
for (const route of fixtureRouteList) {
  console.log(`- ${route.title}: ${server.url(route.path)}`)
}
console.log('Press Ctrl+C to stop.')

let stopping = false
async function stop(): Promise<void> {
  if (stopping) return
  stopping = true
  await server.stop()
  process.exit(0)
}

process.on('SIGINT', () => {
  stop().catch((err) => {
    console.error(err)
    process.exit(1)
  })
})
process.on('SIGTERM', () => {
  stop().catch((err) => {
    console.error(err)
    process.exit(1)
  })
})

await new Promise(() => {})
