/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Saved browser sessions ("storage state"): the cookies a page sends plus
 * its origin's localStorage and sessionStorage, captured so a signed-in state
 * can be put back later (after the site logged the user out, in a fresh
 * profile, or to retry a flow from a known point).
 *
 * The contents are sealed by SecretVault in one file per state under
 * <vault>/storage-states/; the agent only ever gets the id, name, origin and
 * counts. Restoring sets the cookies, then reloads the saved URL with a
 * one-shot document script that writes the storage before the site's own
 * scripts run.
 */

import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { Cookie, CookieParam } from '@roo/cdp-protocol/domains/network'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import {
  getSecretVault,
  removePrivateFile,
  type SecretVault,
  vaultDir,
  writePrivateFile,
} from './secret-vault'

export const STORAGE_STATE_LIMITS = {
  /** Sealed payload size; a page with more storage than this is refused. */
  MAX_PAYLOAD_CHARS: 8_000_000,
  MAX_STATES: 100,
  MAX_NAME_CHARS: 80,
  MAX_COOKIES: 2_000,
} as const

export interface StorageStatePayload {
  version: 1
  url: string
  origin: string
  cookies: Cookie[]
  localStorage: [string, string][]
  sessionStorage: [string, string][]
}

/** What the agent and the settings UI may see about a saved state. */
export interface StorageStateInfo {
  id: string
  name: string
  origin: string
  createdAt: number
  cookieCount: number
  localStorageCount: number
  sessionStorageCount: number
}

interface StoredState extends StorageStateInfo {
  sealed: string
}

const ID_PATTERN = /^[0-9a-f-]{36}$/

function info(state: StoredState): StorageStateInfo {
  return {
    id: state.id,
    name: state.name,
    origin: state.origin,
    createdAt: state.createdAt,
    cookieCount: state.cookieCount,
    localStorageCount: state.localStorageCount,
    sessionStorageCount: state.sessionStorageCount,
  }
}

export function cookieToParam(cookie: Cookie): CookieParam {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite && { sameSite: cookie.sameSite }),
    ...(!cookie.session && cookie.expires > 0 && { expires: cookie.expires }),
    priority: cookie.priority,
    sourceScheme: cookie.sourceScheme,
    sourcePort: cookie.sourcePort,
    ...(cookie.partitionKey && { partitionKey: cookie.partitionKey }),
  }
}

/** Document script that writes saved storage for one origin, then does nothing. */
export function storageRestoreScript(payload: StorageStatePayload): string {
  return `(() => {
  if (location.origin !== ${JSON.stringify(payload.origin)}) return;
  const write = (store, entries) => { try { for (const [k, v] of entries) store.setItem(k, v) } catch {} };
  write(localStorage, ${JSON.stringify(payload.localStorage)});
  write(sessionStorage, ${JSON.stringify(payload.sessionStorage)});
})()`
}

async function readPageStorage(
  page: ProtocolApi,
): Promise<{ local: [string, string][]; session: [string, string][] }> {
  const result = await page.Runtime.evaluate({
    expression: `(() => {
      const dump = (name) => { try { return Object.entries(window[name]) } catch { return [] } };
      return JSON.stringify({ local: dump('localStorage'), session: dump('sessionStorage') });
    })()`,
    returnByValue: true,
  })
  if (result.exceptionDetails || typeof result.result.value !== 'string') {
    return { local: [], session: [] }
  }
  return JSON.parse(result.result.value)
}

async function frameUrls(page: ProtocolApi): Promise<string[]> {
  try {
    const { frameTree } = await page.Page.getFrameTree()
    const urls: string[] = []
    const visit = (node: typeof frameTree) => {
      if (/^https?:/.test(node.frame.url)) urls.push(node.frame.url)
      for (const child of node.childFrames ?? []) visit(child)
    }
    visit(frameTree)
    return urls
  } catch {
    return []
  }
}

export class StorageStateStore {
  private readonly dir: string

  constructor(
    base: string,
    private readonly vault: SecretVault,
    private readonly now: () => number = Date.now,
  ) {
    this.dir = join(base, 'storage-states')
  }

  private path(id: string): string {
    if (!ID_PATTERN.test(id)) throw new Error('Unknown saved session id.')
    return join(this.dir, `${id}.json`)
  }

  private async read(id: string): Promise<StoredState> {
    let state: StoredState & { url?: string }
    try {
      state = JSON.parse(await readFile(this.path(id), 'utf8')) as StoredState
    } catch {
      throw new Error(`No saved session ${id}.`)
    }
    if (state && typeof state === 'object' && Object.hasOwn(state, 'url')) {
      delete state.url
      await writePrivateFile(this.path(id), JSON.stringify(state)).catch(
        () => {},
      )
    }
    return state
  }

  async list(): Promise<StorageStateInfo[]> {
    let names: string[] = []
    try {
      names = await readdir(this.dir)
    } catch {
      return []
    }
    const states: StorageStateInfo[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        states.push(info(await this.read(name.slice(0, -5))))
      } catch {
        // A damaged record is skipped, not fatal.
      }
    }
    return states.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** The sessions for the user to see; none while their key is gone. */
  async usableList(): Promise<StorageStateInfo[]> {
    const states = await this.list()
    if (states.length === 0) return states
    const problem = await this.vault.keyProblem().catch(() => undefined)
    return problem ? [] : states
  }

  async save(
    name: string,
    payload: StorageStatePayload,
  ): Promise<StorageStateInfo> {
    const existing = await this.list()
    // Without their key the saved ones are not shown, so none could be deleted.
    // Sealing sets them aside, or says why it cannot.
    if (
      existing.length >= STORAGE_STATE_LIMITS.MAX_STATES &&
      !(await this.vault.keyProblem().catch(() => undefined))
    ) {
      throw new Error(
        `At most ${STORAGE_STATE_LIMITS.MAX_STATES} saved sessions; delete some first.`,
      )
    }
    const plaintext = JSON.stringify(payload)
    if (plaintext.length > STORAGE_STATE_LIMITS.MAX_PAYLOAD_CHARS) {
      throw new Error('This page keeps too much data to save as a session.')
    }
    const id = randomUUID()
    const state: StoredState = {
      id,
      name:
        name.trim().slice(0, STORAGE_STATE_LIMITS.MAX_NAME_CHARS) ||
        payload.origin,
      origin: payload.origin,
      createdAt: this.now(),
      cookieCount: payload.cookies.length,
      localStorageCount: payload.localStorage.length,
      sessionStorageCount: payload.sessionStorage.length,
      sealed: await this.vault.seal(plaintext, `storage-state:${id}`),
    }
    await writePrivateFile(this.path(id), JSON.stringify(state))
    return info(state)
  }

  async load(
    id: string,
  ): Promise<{ info: StorageStateInfo; payload: StorageStatePayload }> {
    const state = await this.read(id)
    const payload = JSON.parse(
      await this.vault.open(state.sealed, `storage-state:${state.id}`),
    ) as StorageStatePayload
    return { info: info(state), payload }
  }

  async remove(id: string): Promise<boolean> {
    try {
      await this.read(id)
    } catch {
      return false
    }
    await removePrivateFile(this.path(id))
    return true
  }
}

/** Reads cookies and storage of a page's top origin. */
export async function captureStorageState(
  browser: BrowserSession,
  pageId: number,
): Promise<StorageStatePayload> {
  const url = (await browser.pages.refresh(pageId))?.url ?? ''
  let origin: string
  try {
    origin = new URL(url).origin
  } catch {
    throw new Error('The page has no web address to save a session for.')
  }
  if (!/^https?:/.test(url)) {
    throw new Error('Only http and https pages have a session to save.')
  }
  const { session: page } = await browser.pages.getSession(pageId)
  const urls = [...new Set([url, ...(await frameUrls(page))])]
  const { cookies } = await page.Network.getCookies({ urls })
  if (cookies.length > STORAGE_STATE_LIMITS.MAX_COOKIES) {
    throw new Error('This page has too many cookies to save.')
  }
  const storage = await readPageStorage(page)
  return {
    version: 1,
    url,
    origin,
    cookies,
    localStorage: storage.local,
    sessionStorage: storage.session,
  }
}

/**
 * Puts a saved state back into a page: cookies first, then the saved URL is
 * loaded with a document script that writes the storage before the site's
 * scripts run. Returns the URL loaded and whether it is still loading.
 */
export async function restoreStorageState(
  browser: BrowserSession,
  pageId: number,
  payload: StorageStatePayload,
  signal?: AbortSignal,
): Promise<{ url: string; stillLoading: boolean }> {
  const { session: page } = await browser.pages.getSession(pageId)
  if (payload.cookies.length) {
    await page.Network.setCookies({
      cookies: payload.cookies.map(cookieToParam),
    })
  }
  const hasStorage =
    payload.localStorage.length > 0 || payload.sessionStorage.length > 0
  const script = hasStorage
    ? await page.Page.addScriptToEvaluateOnNewDocument({
        source: storageRestoreScript(payload),
      })
    : undefined
  try {
    const load = await browser.nav(pageId).goto(payload.url, {
      ...(signal && { signal }),
      returnAfterMs: TIMEOUTS.PAGE_LOAD_WAIT,
    })
    return {
      url: (await browser.pages.refresh(pageId))?.url ?? payload.url,
      stillLoading: !load.complete,
    }
  } finally {
    if (script) {
      await page.Page.removeScriptToEvaluateOnNewDocument({
        identifier: script.identifier,
      }).catch(() => {})
    }
  }
}

let defaultStore: StorageStateStore | undefined

export function getStorageStateStore(): StorageStateStore {
  defaultStore ??= new StorageStateStore(vaultDir(), getSecretVault())
  return defaultStore
}
