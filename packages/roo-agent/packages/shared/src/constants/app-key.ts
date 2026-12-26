/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Shared by the server and the extension: how Roo's own pages identify
 * themselves on a GET, which Chrome sends without an Origin.
 */

/** Answers a POST from Roo's extension with the key. */
export const APP_KEY_PATH = '/app-key'
export const APP_KEY_HEADER = 'X-Roo-App-Key'
/** Error code of a GET that needs the key, or sent one from before a restart. */
export const APP_KEY_REQUIRED = 'APP_KEY_REQUIRED'
