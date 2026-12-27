import { describe, expect, it } from 'bun:test'
import { MUTE_MEDIA_SCRIPT } from './page-scripts'

interface Listener {
  fn: (event: FakeEvent) => void
  capture: boolean
}

class FakeEvent {
  defaultPrevented = false
  stopped = false
  immediate = false
  constructor(
    readonly type: string,
    readonly bubbles = true,
  ) {}
  preventDefault() {
    this.defaultPrevented = true
  }
  stopPropagation() {
    this.stopped = true
  }
  stopImmediatePropagation() {
    this.stopped = true
    this.immediate = true
  }
}

class FakeTarget {
  readonly listeners = new Map<string, Listener[]>()
  onvolumechange: ((event: FakeEvent) => void) | null = null
  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture =
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type) ?? []
    list.push({ fn, capture })
    this.listeners.set(type, list)
  }
  removeEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture =
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      list.filter((item) => item.fn !== fn || item.capture !== capture),
    )
  }
}

class FakeDocument extends FakeTarget {
  constructor(readonly window: FakeWindow) {
    super()
  }
}

class FakeWindow extends FakeTarget {
  constructor(readonly document: FakeDocument) {
    super()
  }
}

class FakeMedia extends FakeTarget {
  declare muted: boolean
  _muted = false
  volume = 1
  playbackRate = 1
  constructor(readonly page: FakePage) {
    super()
  }
  play() {
    return Promise.resolve()
  }
}

interface FakePage {
  window: FakeWindow
  document: FakeDocument
}

function fire(page: FakePage, target: FakeTarget, event: FakeEvent) {
  const path = [page.window, page.document, target]
  const call = (node: FakeTarget, capture: boolean) => {
    for (const item of node.listeners.get(event.type) ?? []) {
      if (item.capture !== capture) continue
      item.fn(event)
      if (event.immediate) return
    }
  }
  for (const node of [...path].reverse()) {
    if (event.stopped) break
    call(node, true)
  }
  if (!event.stopped) {
    call(target, false)
    target.onvolumechange?.(event)
  }
  if (event.bubbles && !event.stopped) {
    for (const node of path.slice(0, -1).reverse()) {
      if (event.stopped) break
      call(node, false)
    }
  }
}

function installMute() {
  const page = { window: null, document: null } as unknown as FakePage
  page.window = new FakeWindow(null as unknown as FakeDocument)
  page.document = new FakeDocument(page.window)
  ;(page.window as { document: FakeDocument }).document = page.document
  const Media = FakeMedia as unknown as {
    prototype: FakeMedia & { muted: boolean; play: () => Promise<void> }
  }
  Object.defineProperty(Media.prototype, 'muted', {
    configurable: true,
    enumerable: true,
    get(this: { _muted: boolean }) {
      return this._muted
    },
    set(this: FakeMedia, value: boolean) {
      if (this._muted === value) return
      this._muted = value
      fire(this.page, this, new FakeEvent('volumechange'))
    },
  })
  new Function('HTMLMediaElement', 'document', 'window', MUTE_MEDIA_SCRIPT)(
    Media,
    page.document,
    page.window,
  )
  return { page, Media }
}

describe('MUTE_MEDIA_SCRIPT', () => {
  it('mutes media without the page seeing the volumechange event', async () => {
    const { page, Media } = installMute()
    const video = new (Media as unknown as new (page: FakePage) => FakeMedia)(
      page,
    )
    let saved: string | undefined
    video.onvolumechange = () => {
      saved = JSON.stringify({ volume: video.volume, muted: video.muted })
    }
    await video.play()
    expect(video.muted).toBe(true)
    expect(saved).toBeUndefined()
  })
})
