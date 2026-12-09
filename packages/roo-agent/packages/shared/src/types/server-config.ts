/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Shape of server.json, written to the data directory (~/.roo) on startup
 * so local tools can discover the server URL.
 */

export interface ServerDiscoveryConfig {
  server_port: number
  cdp_port?: number
  url: string
  server_version: string
  browser_version?: string
  chromium_version?: string
  install_id?: string
}
