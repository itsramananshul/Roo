/**
 * Adds two-factor keys from a process of its own, like a second open Roo.
 * Usage: bun add-totp-keys.ts <vaultDir> <name> <count>
 */

import { fileKeyProvider, SecretVault } from '../../src/lib/vault/secret-vault'
import { TotpStore } from '../../src/lib/vault/totp-store'

const [dir, name, count] = process.argv.slice(2)
const store = new TotpStore(dir, new SecretVault(fileKeyProvider(dir)))
store.settings()
console.log('ready')
for await (const _ of console) break
for (let i = 0; i < Number(count); i++) {
  await store.add({ site: `${name}${i}.test`, key: 'GEZDGNBVGY3TQOJQ' })
}
