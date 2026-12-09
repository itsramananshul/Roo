/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export const ROO_ONBOARDING_API_VERSION = 1 as const

export type RooImportItem =
  | 'history'
  | 'bookmarks'
  | 'cookies'
  | 'passwords'
  | 'searchEngines'
  | 'autofill'
  | 'extensions'

export type RooImportStatus =
  | 'idle'
  | 'detecting'
  | 'ready'
  | 'importing'
  | 'succeeded'
  | 'failed'
  | 'completed'

/** Native owns extension preparation independently of the browser-data importer. */
export type RooSetupState = 'idle' | 'preparing' | 'failed' | 'ready'

export const RooOnboardingMessage = {
  PAGE_READY: 'rooOnboardingPageReady',
  REFRESH_SOURCES: 'rooOnboardingRefreshSources',
  START_IMPORT: 'rooOnboardingStartImport',
  COMPLETE: 'rooOnboardingComplete',
  RETRY_SETUP: 'rooOnboardingRetrySetup',
} as const

export type RooOnboardingMessage =
  (typeof RooOnboardingMessage)[keyof typeof RooOnboardingMessage]

export interface RooImportSource {
  id: string
  displayName: string
  browserName: string
  profileName: string
  accountName: string
  isManaged: boolean
  supportedItems: RooImportItem[]
  recommendedItems: RooImportItem[]
}

export interface RooImportProgress {
  currentItem?: RooImportItem
  currentSourceId?: string
  currentSourceName?: string
  completedItems: RooImportItem[]
  totalItems: number
  completedSources?: number
  totalSources?: number
}

export interface RooOnboardingError {
  code: string
  message: string
}

export type RooImportSourceResultStatus = 'importing' | 'succeeded' | 'failed'

export interface RooImportSourceResult {
  sourceId: string
  displayName: string
  status: RooImportSourceResultStatus
}

export interface RooOnboardingState {
  apiVersion: typeof ROO_ONBOARDING_API_VERSION
  status: RooImportStatus
  /** Optional under API v1 because Chromium and these resources ship separately. */
  setupState?: RooSetupState
  sources: RooImportSource[]
  progress?: RooImportProgress
  error?: RooOnboardingError
  /** Single-source imports report one per-source result. */
  results?: RooImportSourceResult[]
}

/** Starts one source import from the visible Import action; Chromium rejects hidden/non-interactive requests for macOS keychain safety. */
export interface RooStartImportRequest {
  sourceId: string
  items?: RooImportItem[]
}

export interface RooOnboardingClient {
  receiveState(state: RooOnboardingState): void
}

export interface RooOnboardingChrome {
  send(message: RooOnboardingMessage, args?: unknown[]): void
}

declare global {
  interface Window {
    rooOnboarding?: RooOnboardingClient
  }

  const chrome: RooOnboardingChrome
}
