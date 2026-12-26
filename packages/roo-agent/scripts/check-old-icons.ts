import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Roo's icon is the panda. The icon it had before that came back once, when a
 * revert restored the old files, and then showed in notifications on macOS.
 * These are the git object ids of every version of those old files.
 */
const OLD_ICON_IDS = new Set([
  '00fc255bd9686734034bf1c1189e3a6c7cccfff4',
  '0696f3bec7123cfbed69f61e2ab2d1b99e208bda',
  '0be957e54f7cc8aeeea4aaa0480b78f133e2b06f',
  '14b7b13e7b427721b96e4dc4fec2d0d87d105e0b',
  '15ce9a3e1908a68783fa89b87bc5243cdde2392d',
  '17dec420414aa0b2153aff1202223cf6988d075b',
  '21ae6a25c62a4a68b2d2cc9a657f4cc6c78bcacf',
  '22e82c22093a6afc0ef729090517188c0eddacb3',
  '353724f511dccbeb1ada407efe4f2a8337601b63',
  '35fc7507f7c6ff29e3ba96a89acfd5231e2fecc5',
  '3672c8e3f4566d8ebd288397f2337ee71e4b37ae',
  '3c6f74eab6858c2988503f8481a3d311179f7377',
  '4ab6aa6068ec96a9cef71d5658415bf37838ee63',
  '5ef4e2c042330ef0bbfe0149c719b2c9098a19f0',
  '5f7bdcfb33dc1a0450042a57a415a1c6cbea2468',
  '68d698a76ec4d6654cebe7f142794863fd15d0a8',
  '69b3b99f4458eb2c7fef7a6d20c6e07f6dbb7e28',
  '73bf47e4d90ee2002a9c1f0e5b0eb2473dc5924f',
  '85275334a259338cc53f740d8caeb454d0033fc5',
  '891c09db9089040ca6a304d4ea02d287ca28bd8f',
  '993fb83184e930df0b34156a21957b03034345bb',
  '9afb7e9cc74108e96ae49fbf2f977e6fd9123c7b',
  '9b1cdff1d901c4965181c2b62a8299b291e518b4',
  'a6fadeb9c38cdb4b8ec7525fa69d86426fee623d',
  'a920ec7f6f4c683b39c0fc5f10a4fd4c93f26787',
  'b513d281a0c0e86cb4b3b0f64da1020946fc37ef',
  'b6252283651c10159c4ef63816fbb6c4b2583a58',
  'c2af20addd8a6d9bbc891e741b52084179229ef2',
  'c840ea1dcfe7d9c5697a6d04aa9959648e0ea903',
  'cd48b8401cc775f8b8399bfa73bf4a4a7fc169c5',
  'd716ea038a3daca58b2f71c15960b2765e181705',
  'e56ef419c6ee7974701b52e5bfc82ad6f30b83f8',
  'eec6fb5884a1461bef6c839c10f33f393d377f9a',
  'f1d8522f75951da802e280796cd5ab0fcf4e7d04',
  'f8daaecb6f0719fe5ec61f3696945506fd1be90d',
  'fa52da09831370e4444e30a6991b82abe7281a63',
  'fbce1d32d27f68533d48aa5b500a565b724eddd8',
])

const root = fileURLToPath(new URL('../../..', import.meta.url))

function git(args: string[], input?: string): string {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0 || !result.stdout) {
    console.error(`Could not check the icons: ${result.stderr}`)
    process.exit(1)
  }
  return result.stdout
}

// The files on disk count, not the committed ones: a build also uses changes
// that are not committed yet.
const files = git([
  'ls-files',
  '-z',
  '--cached',
  '--others',
  '--exclude-standard',
])
  .split('\0')
  .filter(
    (file) =>
      file && lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile(),
  )
const ids = git(
  ['hash-object', '--no-filters', '--stdin-paths'],
  files.join('\n'),
)
  .trimEnd()
  .split('\n')
if (ids.length !== files.length) {
  console.error(`Checked ${ids.length} of ${files.length} files for old icons`)
  process.exit(1)
}

const found = files.filter((_, index) => OLD_ICON_IDS.has(ids[index]))
if (found.length > 0) {
  console.error('These files hold the old icon. Use the panda instead:')
  for (const file of found) console.error(`  ${file}`)
  process.exit(1)
}
