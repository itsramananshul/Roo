/**
 * Saves the server's small state files over and over until it is killed.
 * Usage: bun keep-saving.ts <dataDir>
 */

import { KlavisApiKeyStore } from '../../src/api/services/klavis/api-key-store'
import { FileConnectedAppsStore } from '../../src/api/services/klavis/connected-apps-store'
import { writeServerConfig } from '../../src/lib/data-dir'
import { SiteApiStore } from '../../src/lib/site-api/site-api-store'

const [dataDir] = process.argv.slice(2)
process.env.ROO_DIR = dataDir

const key = new KlavisApiKeyStore({ dataDir: () => dataDir, env: {} })
const apps = new FileConnectedAppsStore({ dataDir: () => dataDir })
const sites = new SiteApiStore(`${dataDir}/site-apis`)

for (let round = 0; ; round++) {
  await key.save('fake-key-for-a-test')
  await apps.write(['Gmail', 'Notion'])
  await sites.save('example.com', {
    name: 'list_items',
    description: 'x'.repeat(4000),
    method: 'GET',
    urlTemplate: 'https://example.com/api/items',
    params: [],
    hasBody: false,
  })
  await writeServerConfig({
    server_port: 1,
    url: 'http://127.0.0.1:1',
    server_version: '0.0.0',
  })
  if (round === 0) console.log('saved')
}
