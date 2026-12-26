import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/download.js', import.meta.url), 'utf8')
const asset = (name) => ({ name, browser_download_url: `https://files.test/${name}` })

const both = {
  tag_name: 'v1.0.0',
  assets: [asset('Roo-1.0.0-arm64.dmg'), asset('Roo-1.0.0-x64-setup.exe')],
}
const windowsOnly = { tag_name: 'v1.0.1', assets: [asset('Roo-1.0.1-x64-setup.exe')] }

/** Runs the page script against made-up releases and returns what it changed. */
async function run(userAgent, releases) {
  const element = () => ({ href: 'releases-page', textContent: '' })
  const page = {
    '[data-dl="mac"]': element(),
    '[data-dl="win"]': element(),
    '[data-dl-primary]': element(),
    '[data-dl-primary-label]': element(),
    '[data-dl-version]': element(),
    '[data-release-label]': element(),
  }
  vm.runInNewContext(source, {
    navigator: { userAgent },
    document: {
      querySelector: (selector) => page[selector] ?? null,
      querySelectorAll: (selector) => (page[selector] ? [page[selector]] : []),
    },
    fetch: async () => ({ ok: true, json: async () => releases }),
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  return page
}

test('a release for Windows only leaves the Mac button on the last Mac file', async () => {
  const page = await run('Macintosh; Intel Mac OS X', [windowsOnly, both])
  assert.match(page['[data-dl="mac"]'].href, /Roo-1\.0\.0-arm64\.dmg$/)
  assert.match(page['[data-dl="win"]'].href, /Roo-1\.0\.1-x64-setup\.exe$/)
  assert.match(page['[data-dl-primary]'].href, /Roo-1\.0\.0-arm64\.dmg$/)
  assert.equal(page['[data-dl-version]'].textContent, 'Version 1.0.0')
  assert.match(page['[data-release-label]'].textContent, /1\.0\.1/)
})

test('Windows gets the newest file and version', async () => {
  const page = await run('Windows NT 10.0', [windowsOnly, both])
  assert.match(page['[data-dl-primary]'].href, /Roo-1\.0\.1-x64-setup\.exe$/)
  assert.equal(page['[data-dl-version]'].textContent, 'Version 1.0.1')
})

test('drafts and pre-releases are never offered', async () => {
  const page = await run('Windows NT 10.0', [
    { ...windowsOnly, draft: true },
    { ...windowsOnly, prerelease: true },
    both,
  ])
  assert.match(page['[data-dl="win"]'].href, /Roo-1\.0\.0-x64-setup\.exe$/)
  assert.match(page['[data-release-label]'].textContent, /1\.0\.0/)
})

test('without any release the buttons keep the releases page', async () => {
  const page = await run('Macintosh', [])
  assert.equal(page['[data-dl="mac"]'].href, 'releases-page')
})

test('the highest version wins, whatever order GitHub lists them in', async () => {
  const older = { tag_name: 'v0.9.10', assets: [asset('Roo-0.9.10-x64-setup.exe')] }
  const page = await run('Windows NT 10.0', [older, both, windowsOnly])
  assert.match(page['[data-dl="win"]'].href, /Roo-1\.0\.1-x64-setup\.exe$/)
  assert.match(page['[data-release-label]'].textContent, /1\.0\.1/)
})
