// biome-ignore-all lint/suspicious/noExplicitAny: Browser API type definitions require flexible types
declare namespace chrome.browserOS {
  interface PrefObject {
    key: string
    type: string
    value: any
  }

  function getPref(name: string, callback: (pref: PrefObject) => void): void

  function setPref(
    name: string,
    value: any,
    pageId: string,
    callback: (success: boolean) => void,
  ): void
  function setPref(
    name: string,
    value: any,
    callback: (success: boolean) => void,
  ): void

  function getVersionNumber(callback: (version: string) => void): void

  function getBrowserosVersionNumber(callback: (version: string) => void): void

  type SelectionType = 'file' | 'folder'

  interface ChoosePathOptions {
    type?: SelectionType
    title?: string
    startingDirectory?: string
  }

  interface SelectedPath {
    path: string
    name: string
  }

  function choosePath(
    options: ChoosePathOptions,
    callback: (result: SelectedPath | null) => void,
  ): void
  function choosePath(callback: (result: SelectedPath | null) => void): void
}

declare namespace chrome.sidePanel {
  interface RooToggleOptions {
    tabId: number
    open?: boolean
  }

  interface RooToggleResult {
    opened: boolean
  }

  interface RooIsOpenOptions {
    tabId: number
  }

  function browserosToggle(options: RooToggleOptions): Promise<RooToggleResult>
  function browserosToggle(
    options: RooToggleOptions,
    callback: (result: RooToggleResult) => void,
  ): void

  function browserosIsOpen(options: RooIsOpenOptions): Promise<boolean>
  function browserosIsOpen(
    options: RooIsOpenOptions,
    callback: (isOpen: boolean) => void,
  ): void

  function close(options: CloseOptions): Promise<void>
  function close(options: CloseOptions, callback: () => void): void

  const onClosed: chrome.events.Event<(info: PanelClosedInfo) => void>
}
