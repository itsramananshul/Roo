import type { WindowInfo } from '@roo/cdp-protocol/domains/browser'
import type { CdpConnection } from './connection'

export type { WindowInfo }

/** Whether a window belongs to a private (incognito) profile. */
export function isPrivateWindow(
  window: Pick<WindowInfo, 'browserProfileId' | 'browserContextId'>,
): boolean {
  return (
    window.browserProfileId === undefined &&
    window.browserContextId !== undefined
  )
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Wraps Roo window CDP commands for browser-core callers and tools. */
export class WindowManager {
  constructor(private readonly cdp: CdpConnection) {}

  async list(): Promise<WindowInfo[]> {
    await this.ensureConnected()
    const result = await this.cdp.Browser.getWindows()
    return result.windows as WindowInfo[]
  }

  async create(): Promise<WindowInfo> {
    await this.ensureConnected()
    // Without a normal window named, Chromium would open the new window in
    // whichever profile was used last, which can be a private one.
    let browserContextId: string | undefined
    try {
      const { windows } = await this.cdp.Browser.getWindows()
      browserContextId = (windows as WindowInfo[]).find(
        (window) =>
          window.windowType === 'normal' &&
          window.browserProfileId &&
          window.liveBrowserContextId,
      )?.liveBrowserContextId
    } catch {}
    const result = await this.cdp.Browser.createWindow(
      browserContextId !== undefined ? { browserContextId } : undefined,
    )
    return result.window as WindowInfo
  }

  async close(windowId: number): Promise<void> {
    await this.ensureConnected()
    await this.cdp.Browser.closeWindow({ windowId })
  }

  async activate(windowId: number): Promise<void> {
    await this.ensureConnected()
    await this.cdp.Browser.activateWindow({ windowId })
  }

  private async ensureConnected(): Promise<void> {
    if (this.cdp.isConnected()) return

    const deadline = Date.now() + 5000
    while (!this.cdp.isConnected() && Date.now() < deadline) {
      await delay(50)
    }
    if (!this.cdp.isConnected()) throw new Error('CDP not connected')
  }
}
