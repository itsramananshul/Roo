// biome-ignore-all lint/suspicious/noExplicitAny: Low-level browser API adapter requires flexible types
/// <reference path="./chrome-browser-os.d.ts" />

import {
  ROO_BROWSER_EXTENSION_API,
  rooBrowserPrefName,
} from '@roo/shared/constants/browser-interface'

export type PrefObject = chrome.browserOS.PrefObject
export type ChoosePathOptions = chrome.browserOS.ChoosePathOptions
export type SelectedPath = chrome.browserOS.SelectedPath

type BrowserApi = typeof chrome.browserOS & {
  getRooVersionNumber?: (callback: (version: string) => void) => void
}

/**
 * The browser's own extension API: `chrome.roo` in Roo's own browser build,
 * `chrome.browserOS` in the prebuilt browser. Same functions under both.
 */
function browserApi(): BrowserApi | undefined {
  const api = (chrome as any)[ROO_BROWSER_EXTENSION_API.NAMESPACE]
  return (api ?? chrome.browserOS) as BrowserApi | undefined
}

/** Roo's own build registers the BROWSER_PREFS names as roo.* (see browser-interface). */
function prefName(name: string): string {
  return (chrome as any)[ROO_BROWSER_EXTENSION_API.NAMESPACE]
    ? rooBrowserPrefName(name)
    : name
}

export class RooAdapter {
  private static instance: RooAdapter | null = null

  private constructor() {}

  static getInstance(): RooAdapter {
    if (!RooAdapter.instance) {
      RooAdapter.instance = new RooAdapter()
    }
    return RooAdapter.instance
  }

  async getVersion(): Promise<string | null> {
    return new Promise<string | null>((resolve, reject) => {
      const api = browserApi()
      if (typeof api?.getVersionNumber !== 'function') {
        resolve(null)
        return
      }

      api.getVersionNumber((version: string) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Unknown error'))
        } else {
          resolve(version)
        }
      })
    })
  }

  async getRooVersion(): Promise<string | null> {
    return new Promise<string | null>((resolve, reject) => {
      const api = browserApi()
      const getRooVersionNumber =
        api?.getRooVersionNumber ?? api?.getBrowserosVersionNumber
      if (typeof getRooVersionNumber !== 'function') {
        resolve(null)
        return
      }

      getRooVersionNumber.call(api, (version: string) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Unknown error'))
        } else {
          resolve(version)
        }
      })
    })
  }

  async getPref(name: string): Promise<PrefObject> {
    const api = browserApi()
    if (typeof api?.getPref !== 'function') {
      throw new Error('getPref API not available')
    }

    return new Promise<PrefObject>((resolve, reject) => {
      api.getPref(prefName(name), (pref: PrefObject) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Unknown error'))
        } else {
          resolve(pref)
        }
      })
    })
  }

  async setPref(name: string, value: any, pageId?: string): Promise<boolean> {
    const api = browserApi()
    if (typeof api?.setPref !== 'function') {
      throw new Error('setPref API not available')
    }

    return new Promise<boolean>((resolve, reject) => {
      const callback = (success: boolean) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Unknown error'))
        } else {
          resolve(success)
        }
      }

      if (pageId !== undefined) {
        api.setPref(prefName(name), value, pageId, callback)
      } else {
        api.setPref(prefName(name), value, callback)
      }
    })
  }

  async choosePath(options?: ChoosePathOptions): Promise<SelectedPath | null> {
    const api = browserApi()
    if (typeof api?.choosePath !== 'function') {
      throw new Error('choosePath API not available')
    }

    return new Promise<SelectedPath | null>((resolve, reject) => {
      const callback = (result: SelectedPath | null) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Unknown error'))
        } else {
          resolve(result)
        }
      }

      if (options) {
        api.choosePath(options, callback)
      } else {
        api.choosePath(callback)
      }
    })
  }

  isAPIAvailable(method: string): boolean {
    const api = browserApi()
    return api !== undefined && method in api
  }

  getAvailableAPIs(): string[] {
    const api = browserApi()
    if (!api) return []
    return Object.keys(api).filter(
      (key) => typeof (api as any)[key] === 'function',
    )
  }
}

/** @public */
export const getRooAdapter = () => RooAdapter.getInstance()
