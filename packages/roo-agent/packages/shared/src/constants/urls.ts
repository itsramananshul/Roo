/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export const EXTERNAL_URLS = {
  /** Klavis's own API; called with the user's Klavis API key. */
  KLAVIS_API: 'https://api.klavis.ai',
  /**
   * The upstream BrowserOS relay to Klavis. It holds its own Klavis key, so app
   * connectors work without one; used only when the user has not saved a key.
   */
  KLAVIS_PROXY: 'https://llm.browseros.com/klavis',
  OPENAI_AUTH: 'https://auth.openai.com/oauth/authorize',
  OPENAI_TOKEN: 'https://auth.openai.com/oauth/token',
  GITHUB_DEVICE_CODE: 'https://github.com/login/device/code',
  GITHUB_OAUTH_TOKEN: 'https://github.com/login/oauth/access_token',
  GITHUB_COPILOT_API: 'https://api.githubcopilot.com',
  QWEN_DEVICE_CODE: 'https://chat.qwen.ai/api/v1/oauth2/device/code',
  QWEN_OAUTH_TOKEN: 'https://chat.qwen.ai/api/v1/oauth2/token',
  QWEN_CODE_API: 'https://portal.qwen.ai/v1',
} as const
