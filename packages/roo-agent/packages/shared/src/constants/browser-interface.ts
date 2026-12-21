/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The browser's binary interface.
 *
 * The names below are compiled into the browser binary: its command-line
 * switches, the extension API it injects, the pref names it registers, and the
 * sidecar config key it writes. Two browsers are in use:
 *
 *   - the prebuilt browser (macOS), which still says "browseros" (the BROWSER_*
 *     names below), and
 *   - Roo's own build of the patches in packages/browser (Windows), which says
 *     "roo" (the ROO_BROWSER_* names).
 *
 * Code that talks to the browser accepts both. Every TypeScript use should
 * reference this module rather than repeating a literal.
 */

/** Command-line switches the browser binary understands. */
export const BROWSER_SWITCHES = {
  CDP_PORT: '--browseros-cdp-port',
  SERVER_PORT: '--browseros-server-port',
  MCP_PORT: '--browseros-mcp-port',
  PROXY_PORT: '--browseros-proxy-port',
  EXTENSION_PORT: '--browseros-extension-port',
  EXTENSIONS_URL: '--browseros-extensions-url',
  PRODUCT: '--browseros-product',
  DOCK_ICON: '--browseros-dock-icon',
  DISABLE_SERVER: '--disable-browseros-server',
  DISABLE_SERVER_UPDATER: '--disable-browseros-server-updater',
  DISABLE_EXTENSIONS: '--disable-browseros-extensions',
} as const

/** The product id `--browseros-product` accepts for the agent browser. */
export const BROWSER_PRODUCT_ID = 'browseros'

/** Formats a valued switch, e.g. `--browseros-mcp-port=9100`. */
export function browserSwitch(
  name: (typeof BROWSER_SWITCHES)[keyof typeof BROWSER_SWITCHES],
  value: string | number,
): string {
  return `${name}=${value}`
}

/**
 * Pref names the browser registers and the extension reads or writes through
 * `chrome.browserOS.getPref` / `setPref`.
 */
export const BROWSER_PREFS = {
  MCP_PORT: 'browseros.server.mcp_port',
  PROXY_PORT: 'browseros.server.proxy_port',
  SERVER_PORT: 'browseros.server.server_port',
  SERVER_VERSION: 'browseros.server.version',
  ALLOW_REMOTE_MCP: 'browseros.server.allow_remote_in_mcp',
  RESTART_SERVER: 'browseros.server.restart_requested',
  THIRD_PARTY_LLM_PROVIDERS: 'browseros.third_party_llm.providers',
  SHOW_LLM_CHAT: 'browseros.show_llm_chat',
  SHOW_TOOLBAR_LABELS: 'browseros.show_toolbar_labels',
  APPEARANCE_LOOK: 'browseros.appearance.look',
  APPEARANCE_PINNED_TILES: 'browseros.appearance.pinned_tiles',
  APPEARANCE_GROUP_CARDS: 'browseros.appearance.group_cards',
  APPEARANCE_ADDRESS_HOVER: 'browseros.appearance.address_hover',
  APPEARANCE_PROFILE_COLORS: 'browseros.appearance.profile_colors',
  APPEARANCE_PROFILE_COLOR: 'browseros.appearance.profile_color',
  APPEARANCE_PROFILE_INTENSITY: 'browseros.appearance.profile_intensity',
  APPEARANCE_PROFILE_SWIPE: 'browseros.appearance.profile_swipe',
  APPEARANCE_PROFILE_SHORTCUTS: 'browseros.appearance.profile_shortcuts',
  BROWSER_COLOR_SCHEME: 'browser.theme.color_scheme2',
  SHOW_ASSISTANT: 'browseros.show_assistant',
  VERTICAL_TABS_ENABLED: 'browseros.vertical_tabs_enabled',
  ONBOARDING_COMPLETED: 'browseros.onboarding_completed',
} as const

export type BrowserPrefName = (typeof BROWSER_PREFS)[keyof typeof BROWSER_PREFS]

/**
 * Extension API names the browser injects. TypeScript declares them in
 * apps/app/lib/browser/chrome-browser-os.d.ts as `chrome.browserOS` and
 * `chrome.sidePanel.browserosToggle` / `browserosIsOpen`; those declarations
 * must match these names.
 */
export const BROWSER_EXTENSION_API = {
  NAMESPACE: 'browserOS',
  SIDE_PANEL_TOGGLE: 'browserosToggle',
  SIDE_PANEL_IS_OPEN: 'browserosIsOpen',
} as const

/**
 * The key under `instance` in the sidecar config the browser writes when it
 * launches the server itself (packaging/macos/build-macos.sh writes the same
 * key). It carries the browser's version.
 */
export const SIDECAR_BROWSER_VERSION_KEY = 'browseros_version'

/** Resource folder inside the browser framework that holds bundled CRXs. */
export const BROWSER_BUNDLED_EXTENSIONS_DIR = 'browseros_extensions'

/**
 * Environment variable the browser itself reads for its product state
 * directory (installation.json and friends); without it the browser uses
 * ~/.browseros. Anything that launches the browser for development or tests
 * sets it to the same directory as ROO_DIR so the two never split, and so a
 * test browser never writes to the real home directory.
 */
export const BROWSER_STATE_DIR_ENV = 'BROWSEROS_DIR'

/** Extension API names in Roo's own browser build. */
export const ROO_BROWSER_EXTENSION_API = {
  NAMESPACE: 'roo',
  SIDE_PANEL_TOGGLE: 'rooToggle',
  SIDE_PANEL_IS_OPEN: 'rooIsOpen',
} as const

/** The sidecar `instance` key carrying the browser version in Roo's own build. */
export const ROO_SIDECAR_BROWSER_VERSION_KEY = 'roo_version'

const LEGACY_PREF_PREFIX = 'browseros.'
const ROO_PREF_PREFIX = 'roo.'

/**
 * A BROWSER_PREFS name as Roo's own browser registers it: `browseros.x.y`
 * becomes `roo.x.y`. Other names are returned unchanged.
 */
export function rooBrowserPrefName(name: string): string {
  return name.startsWith(LEGACY_PREF_PREFIX)
    ? ROO_PREF_PREFIX + name.slice(LEGACY_PREF_PREFIX.length)
    : name
}
