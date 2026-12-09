/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The prebuilt browser's binary interface.
 *
 * Roo ships a prebuilt Chromium binary built from the patches in
 * packages/browser/chromium_patches. The names below are compiled into that
 * binary: its command-line switches, the extension API it injects, the pref
 * names it registers, and the sidecar config key it writes. They still say
 * "browseros" because renaming them needs a Chromium rebuild (see
 * docs/project/CHROMIUM_REBUILD.md). Until then they must stay exactly as they
 * are, and every TypeScript use should reference this module rather than
 * repeating the literal.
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
