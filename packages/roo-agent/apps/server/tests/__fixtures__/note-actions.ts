/**
 * Writes down actions from a process of its own, like a second open Roo.
 * Usage: bun note-actions.ts <ledgerPath> <name> <count>
 */

import { FileActionLedger } from '../../src/lib/action-ledger/action-ledger-store'

const [path, name, count] = process.argv.slice(2)
const ledger = new FileActionLedger(path)
await ledger.find('conversation:c1', 'none')
console.log('ready')
for await (const _ of console) break
for (let i = 0; i < Number(count); i++) {
  await ledger.start({
    callerId: 'conversation:c1',
    key: `${name}${i}`,
    label: 'Place order',
    site: 'https://shop.example',
    kind: 'click',
    startedAt: Date.now(),
  })
}
