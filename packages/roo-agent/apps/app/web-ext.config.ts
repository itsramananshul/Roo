import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BROWSER_PRODUCT_ID,
  BROWSER_SWITCHES,
  browserSwitch,
} from '@roo/shared/constants/browser-interface'
import { PATHS } from '@roo/shared/constants/paths'
import { readEnv } from '@roo/shared/env/roo-env'
import { defineWebExtConfig } from 'wxt'

// biome-ignore lint/style/noProcessEnv: config file needs env access
const env = process.env
// Shared temp profiles from before profiles were scoped per worktree.
const legacySharedProfiles = new Set([
  '/tmp/browseros-dev',
  '/private/tmp/browseros-dev',
])
const configDir = dirname(fileURLToPath(import.meta.url))

/** Returns a worktree-scoped Chromium profile for local Roo dev runs. */
function defaultChromiumProfile(): string {
  const agentRoot = resolve(configDir, '../..')
  const worktreeRoot = resolve(agentRoot, '../..')
  const label = sanitizeProfileLabel(basename(worktreeRoot)) || 'repo'
  const key = createHash('sha256').update(agentRoot).digest('hex').slice(0, 8)
  return join(tmpdir(), `roo-dev-${label}-${key}`)
}

function sanitizeProfileLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function seedQuietProfile(profile: string): void {
  const dir = join(profile, 'Default')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'Preferences')
  type Prefs = {
    profile?: {
      default_content_setting_values?: Record<string, number>
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  let prefs: Prefs = {}
  if (existsSync(file)) {
    try {
      prefs = JSON.parse(readFileSync(file, 'utf8')) as Prefs
    } catch {
      prefs = {}
    }
  }
  const profilePrefs = prefs.profile ?? {}
  const settings = profilePrefs.default_content_setting_values ?? {}
  settings.notifications = 2
  profilePrefs.default_content_setting_values = settings
  prefs.profile = profilePrefs
  writeFileSync(file, JSON.stringify(prefs))
}

/** Honors explicit profiles but upgrades the old shared temp profile. */
function chromiumProfile(): string {
  const configured = readEnv('ROO_USER_DATA_DIR', env)?.trim()
  let profile: string
  if (configured && !legacySharedProfiles.has(resolve(configured))) {
    profile = configured
  } else {
    profile = defaultChromiumProfile()
  }
  mkdirSync(profile, { recursive: true })
  seedQuietProfile(profile)
  return profile
}

const chromiumArgs = [
  '--use-mock-keychain',
  // web-ext 9.x launches Chromium with --disable-blink-features=AutomationControlled,
  // which trips Chromium's "unsupported command-line flag" infobar. --test-type
  // marks this as a dev browser and suppresses that banner.
  '--test-type',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-notifications',
  '--deny-permission-prompts',
  '--show-component-extension-options',
  BROWSER_SWITCHES.DISABLE_SERVER,
  BROWSER_SWITCHES.DISABLE_EXTENSIONS,
  browserSwitch(BROWSER_SWITCHES.DOCK_ICON, 'dev'),
  browserSwitch(BROWSER_SWITCHES.PRODUCT, BROWSER_PRODUCT_ID),
]

const cdpPort = readEnv('ROO_CDP_PORT', env)
const serverPort = readEnv('ROO_SERVER_PORT', env)
const extensionPort = readEnv('ROO_EXTENSION_PORT', env)

if (cdpPort) {
  chromiumArgs.push(`--remote-debugging-port=${cdpPort}`)
}
if (serverPort) {
  chromiumArgs.push(browserSwitch(BROWSER_SWITCHES.MCP_PORT, serverPort))
  chromiumArgs.push(browserSwitch(BROWSER_SWITCHES.SERVER_PORT, serverPort))
  // With the built-in server disabled no proxy runs, so the proxy port falls back to the server port.
  chromiumArgs.push(browserSwitch(BROWSER_SWITCHES.PROXY_PORT, serverPort))
}
if (extensionPort) {
  chromiumArgs.push(
    browserSwitch(BROWSER_SWITCHES.EXTENSION_PORT, extensionPort),
  )
}

export default defineWebExtConfig({
  binaries: {
    chrome: readEnv('ROO_BINARY', env) || PATHS.DEFAULT_BROWSER_BINARY,
  },
  chromiumArgs,
  chromiumProfile: chromiumProfile(),
  keepProfileChanges: true,
  startUrls: ['chrome://newtab'],
})
