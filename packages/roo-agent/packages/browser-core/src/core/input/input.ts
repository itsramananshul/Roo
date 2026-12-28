import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingOnPage } from '../actor'
import type { FrameId } from '../connection'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { type CheckOutcome, readChecked, setChecked } from './checked'
import { type ClickOutcome, clickOutcome } from './disabled-click'
import { elementOrigin, withElementOrigin } from './element-origin'
import { type EnterOutcome, enterText } from './enter-text'
import {
  type FieldText,
  isEmptyInput,
  isPartOfRichTextEditor,
  readFieldText,
  selectFieldContents,
} from './field'
import {
  assertFolderUploadListed,
  assertTakesFiles,
  fieldTakingText,
  holdsFocus,
  isPasswordField,
  isTypedField,
} from './fill-target'
import { enterPassword, typeFillText } from './fill-text'
import { ensureInputFocus } from './focus'
import { type FocusedNode, focusedNode } from './focused-node'
import {
  callOnElement,
  focusElement,
  getClickPoint,
  getElementCenter,
  getInputValue,
  isPointOnScreen,
  jsClick,
  pointOnScreen,
  scrollIntoView,
} from './geometry'
import { clearField, pressCombo, typeText } from './keyboard'
import { type KeysTarget, takeKeys } from './keys-target'
import {
  dispatchClick,
  dispatchDrag,
  dispatchHover,
  dispatchScroll,
  type MouseButton,
} from './mouse'
import { ElementCoveredError, findCoveringElement, nodeAt } from './occlusion'
import { setPickerValue } from './picker-field'

export interface ClickOptions {
  button?: MouseButton | string
  clickCount?: number
}

export interface DragResult {
  from: { x: number; y: number }
  to: { x: number; y: number }
}

export type ScrollDirection = 'up' | 'down' | 'left' | 'right'

export interface FillOptions {
  /** false types at the caret after the click; anything else replaces the content. */
  clear?: boolean
  /** Stops the typing between characters once the calling tool call is stopped. */
  signal?: AbortSignal
}

const SELECT_OPTION_FN = `function(val){
  for(var i=0;i<this.options.length;i++){
    if(this.options[i].value===val||this.options[i].textContent.trim()===val){
      this.selectedIndex=i;
      this.dispatchEvent(new Event('change',{bubbles:true}));
      return this.options[i].textContent.trim();
    }
  }
  return null;
}`

/**
 * The action layer over a page's refs. Mouse/scroll dispatch on the element's (frame) session
 * in that session's coordinates; keyboard dispatches on the page session against whatever the
 * focus moved to — the asymmetry CDP requires for OOPIFs (a no-op on the main frame).
 */
export class Input {
  constructor(
    private readonly observer: Observer,
    private readonly pages: PageManager,
    private readonly pageId: number,
    private readonly onMiddleClick?: () => void,
  ) {}

  async click(ref: string, opts: ClickOptions = {}): Promise<ClickOutcome> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    return clickOutcome(session, backendNodeId, () =>
      this.clickNode(session, backendNodeId, opts),
    )
  }

  async clickBackendNode(
    backendNodeId: number,
    opts: ClickOptions = {},
  ): Promise<{ x: number; y: number } | undefined> {
    return this.withPageSessionRetry((session) =>
      this.clickNode(session, backendNodeId, opts),
    )
  }

  async clickAt(
    x: number,
    y: number,
    opts: ClickOptions = {},
  ): Promise<ClickOutcome> {
    return this.withPageSessionRetry(async (session) => {
      const button = mouseButton(opts.button)
      const click = async () => {
        if (button === 'middle') this.onMiddleClick?.()
        await dispatchClick(session, x, y, button, opts.clickCount ?? 1, 0)
      }
      const hit = await nodeAt(session, { x, y })
      if (hit !== undefined) return clickOutcome(session, hit, click)
      await click()
      return { reached: true }
    })
  }

  async hoverAt(x: number, y: number): Promise<void> {
    await this.withPageSessionRetry((session) => dispatchHover(session, x, y))
  }

  async typeAt(
    x: number,
    y: number,
    text: string,
    clear = false,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.withPageSessionRetry(async (session) => {
      await dispatchClick(session, x, y, 'left', 1, 0)
      if (clear) await clearField(session)
      await typeText(session, text, signal)
    })
  }

  async dragAt(
    from: { x: number; y: number },
    to: { x: number; y: number },
  ): Promise<void> {
    await this.withPageSessionRetry((session) =>
      dispatchDrag(session, from, to),
    )
  }

  private async clickNode(
    session: ProtocolApi,
    backendNodeId: number,
    opts: ClickOptions = {},
  ): Promise<{ x: number; y: number } | undefined> {
    await scrollIntoView(session, backendNodeId)
    let point: { x: number; y: number }
    try {
      point = await getClickPoint(session, backendNodeId)
    } catch {
      const isOption = await callOnElement(
        session,
        backendNodeId,
        `function(){var el=this.nodeType===1?this:this.parentElement;return !!(el&&(el.localName==='option'||(el.getAttribute&&el.getAttribute('role')==='option')))}`,
      ).catch(() => false)
      if (isOption === true) {
        throw new Error(
          'This is a dropdown option. Use act kind=select on the select control with the option label or value instead of clicking the option.',
        )
      }
      // No geometry (hidden/zero-size) — fall back to a synthetic DOM click.
      await jsClick(session, backendNodeId)
      return undefined
    }
    // A banner or backdrop over the target would take the click: refuse and
    // name it instead of clicking the wrong thing.
    const cover = await findCoveringElement(session, backendNodeId, point)
    if (cover) throw new ElementCoveredError(cover, point)
    // Outside the fallback on purpose: a dispatch that fails after the press
    // (e.g. its ack times out behind a JavaScript dialog the click opened)
    // has already clicked, and a JS click would click a second time.
    const button = mouseButton(opts.button)
    if (button === 'middle') this.onMiddleClick?.()
    await dispatchClick(
      session,
      point.x,
      point.y,
      button,
      opts.clickCount ?? 1,
      0,
    )
    return point
  }

  async hover(ref: string): Promise<void> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    await this.hoverNode(session, backendNodeId)
  }

  async hoverBackendNode(
    backendNodeId: number,
  ): Promise<{ x: number; y: number }> {
    return this.withPageSessionRetry((session) =>
      this.hoverNode(session, backendNodeId),
    )
  }

  private async hoverNode(
    session: ProtocolApi,
    backendNodeId: number,
  ): Promise<{ x: number; y: number }> {
    await scrollIntoView(session, backendNodeId)
    const { x, y } = await getClickPoint(session, backendNodeId)
    const cover = await findCoveringElement(
      session,
      backendNodeId,
      { x, y },
      'hover',
    )
    if (cover) throw new ElementCoveredError(cover, { x, y }, 'hover')
    await dispatchHover(session, x, y)
    return { x, y }
  }

  async fill(
    ref: string,
    value: string,
    opts: FillOptions = {},
  ): Promise<void> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    const entry = this.observer.lastRefs.get(ref)
    const onReplaced = (field: number) => {
      // The ref now stands for the field the page put in its place.
      if (entry) entry.backendNodeId = field
    }
    await this.fillNode(
      session,
      backendNodeId,
      value,
      opts,
      onReplaced,
      entry?.frameId,
    )
  }

  /**
   * Fills a two-factor code. `checkSite` gets the origin of the field's document
   * and throws to refuse it; the code can then only go into that document.
   */
  async fillCode(
    ref: string,
    code: string,
    checkSite: (origin: string) => void,
  ): Promise<EnterOutcome> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    const frameId = this.observer.lastRefs.get(ref)?.frameId
    await scrollIntoView(session, backendNodeId)
    await this.focusForFill(session, backendNodeId)
    const field = await fieldTakingText(session, backendNodeId)
    return withElementOrigin(session, field, frameId, (origin, handle) => {
      checkSite(origin)
      return enterText(session, handle, code, { boxes: true })
    })
  }

  async fillBackendNode(
    backendNodeId: number,
    value: string,
    opts: FillOptions = {},
  ): Promise<{ x: number; y: number } | undefined> {
    return this.withPageSessionRetry((session) =>
      this.fillNode(session, backendNodeId, value, opts),
    )
  }

  /**
   * Replaces a field's content with `value` (or, with clear:false, types at the click point).
   * Replace must hold for rich-text editors too, and on every retry: a fill that typed into
   * existing text instead duplicated an email body once per repeat. So the content is selected
   * in the page first, then by keyboard, and a contenteditable that still holds text is refused
   * rather than typed into.
   */
  private async fillNode(
    session: ProtocolApi,
    clickedNodeId: number,
    value: string,
    opts: FillOptions = {},
    onReplaced?: (backendNodeId: number) => void,
    frameId?: FrameId,
  ): Promise<{ x: number; y: number } | undefined> {
    if (
      opts.clear !== false &&
      (await isPartOfRichTextEditor(session, clickedNodeId).catch(() => false))
    ) {
      throw new Error(
        'fill: this element is only a part of a rich-text editor, and fill would replace the whole editor. Nothing was typed. To change only this part, click it with clickCount 3 to select it, then use type. To replace everything, fill the editor itself (the outer editable element) with the complete new text; if that has no ref, click into the text, press Meta+a (macOS) or Control+a, then use type.',
      )
    }
    await scrollIntoView(session, clickedNodeId)
    const picker = await setPickerValue(session, clickedNodeId, value)
    if (picker !== undefined) {
      if (picker !== clickedNodeId) onReplaced?.(picker)
      return undefined
    }
    const coords = await this.focusForFill(session, clickedNodeId)
    const backendNodeId = await fieldTakingText(session, clickedNodeId)
    if (backendNodeId !== clickedNodeId) onReplaced?.(backendNodeId)
    // Pages show a text field with a hint that is a date field while it is used.
    const late = await setPickerValue(session, backendNodeId, value)
    if (late !== undefined) {
      if (late !== backendNodeId) onReplaced?.(late)
      return coords
    }

    if (value && (await isPasswordField(session, backendNodeId))) {
      opts.signal?.throwIfAborted()
      const replace = opts.clear !== false
      await enterPassword(session, backendNodeId, frameId, value, replace)
      return coords
    }

    const keys = await this.pageSession()
    if (opts.clear !== false) {
      // The click put the caret wherever it landed; select the whole field
      // before the keyboard select-all, which a page or platform may ignore.
      const kind = await selectFieldContents(session, backendNodeId).catch(
        () => null,
      )
      // Backspace in an empty input is a command on many pages: it removes the
      // last recipient or tag, or goes back to the previous box of a code.
      const empty = await isEmptyInput(session, backendNodeId).catch(
        () => false,
      )
      if (!empty) await clearField(keys)
      if (kind === 'contenteditable') {
        // A triple-click here would select one paragraph, and typing over it
        // would nest the new text inside the old.
        const left = await readFieldText(session, backendNodeId).catch(
          () => null,
        )
        if (left?.text.trim()) {
          throw new Error(
            'fill could not clear this editor, so nothing was typed and its old text is still there. Press Meta+a (macOS) or Control+a, then Backspace, and fill again with clear:false.',
          )
        }
      } else if (coords && (await getInputValue(session, backendNodeId))) {
        // Still populated — triple-click to select all, then overwrite.
        await dispatchClick(session, coords.x, coords.y, 'left', 3, 0)
      }
    }
    await typeFillText(keys, session, backendNodeId, value, opts.signal)
    // Some turn into one a moment later, and then lose or scramble the keys. A
    // page may also be done with the field by now, which is no error.
    await setPickerValue(session, backendNodeId, value).catch(() => undefined)
    return coords
  }

  /**
   * Puts the keyboard in the field and returns the point it clicked, if any.
   * A real click is the most reliable way to focus shadow-DOM/custom inputs,
   * but with something over the field (a sticky bar, a banner) it would press
   * that instead, so a covered field is focused directly. What lies over an
   * element that takes no text itself is clicked: that is how it opens its editor.
   */
  private async focusForFill(
    session: ProtocolApi,
    backendNodeId: number,
  ): Promise<{ x: number; y: number } | undefined> {
    let coords: { x: number; y: number }
    try {
      coords = await getClickPoint(session, backendNodeId)
    } catch {
      await focusElement(session, backendNodeId)
      return undefined
    }
    const cover = await findCoveringElement(session, backendNodeId, coords)
    if (cover && (await isTypedField(session, backendNodeId))) {
      await ensureInputFocus(await this.pageSession())
      await focusElement(session, backendNodeId)
      // A modal may keep the focus; typing then would go into the modal.
      if (!(await holdsFocus(session, backendNodeId))) {
        throw new ElementCoveredError(cover, coords)
      }
      return undefined
    }
    try {
      await dispatchClick(session, coords.x, coords.y, 'left', 1, 0)
    } catch {
      await focusElement(session, backendNodeId)
    }
    return coords
  }

  /** The origin of the document the element is in, which may be an embedded frame. */
  async originOf(ref: string): Promise<string> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    const frameId = this.observer.lastRefs.get(ref)?.frameId
    return elementOrigin(session, backendNodeId, frameId)
  }

  /** What the field behind `ref` holds now; null when it is no text field. */
  async readField(ref: string): Promise<FieldText | null> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    return readFieldText(session, backendNodeId)
  }

  /** What the focused text field holds now; null when focus is in no text field. */
  async readFocusedField(): Promise<FieldText | null> {
    const node = await this.focusedNode()
    return node && readFieldText(node.session, node.backendNodeId)
  }

  /** The element that gets typed text; see focused-node.ts. */
  async focusedNode(): Promise<FocusedNode | null> {
    return focusedNode(await this.pageSession(), (frameId) =>
      this.observer.frameSession(frameId),
    )
  }

  async focus(ref: string): Promise<void> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    await scrollIntoView(session, backendNodeId)
    await focusElement(session, backendNodeId)
  }

  /** Points the keyboard at an element for the next `type` or `press`. */
  async focusForKeys(ref: string): Promise<KeysTarget> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    await ensureInputFocus(await this.pageSession())
    return takeKeys(session, backendNodeId)
  }

  async focusBackendNodeForKeys(backendNodeId: number): Promise<KeysTarget> {
    return this.withPageSessionRetry((session) =>
      takeKeys(session, backendNodeId),
    )
  }

  async type(text: string, signal?: AbortSignal): Promise<void> {
    await this.withPageSessionRetry((session) =>
      typeText(session, text, signal),
    )
  }

  async press(key: string): Promise<void> {
    await this.withPageSessionRetry((session) => pressCombo(session, key))
  }

  async selectOption(ref: string, value: string): Promise<string | null> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    return this.selectBackendNodeWithSession(session, backendNodeId, value)
  }

  async selectBackendNode(
    backendNodeId: number,
    value: string,
  ): Promise<string | null> {
    return this.withPageSessionRetry((session) =>
      this.selectBackendNodeWithSession(session, backendNodeId, value),
    )
  }

  private async selectBackendNodeWithSession(
    session: ProtocolApi,
    backendNodeId: number,
    value: string,
  ): Promise<string | null> {
    const selected = await actingOnPage(() =>
      callOnElement(session, backendNodeId, SELECT_OPTION_FN, [value]),
    )
    return (selected as string | null) ?? null
  }

  async check(ref: string): Promise<CheckOutcome> {
    return this.setCheckedRef(ref, true)
  }

  async uncheck(ref: string): Promise<CheckOutcome> {
    return this.setCheckedRef(ref, false)
  }

  private async setCheckedRef(
    ref: string,
    want: boolean,
  ): Promise<CheckOutcome> {
    const { session, backendNodeId } = await this.observer.resolveRef(ref)
    return setChecked(
      () => readChecked(session, backendNodeId),
      () => this.clickNode(session, backendNodeId),
      want,
    )
  }

  async focusBackendNode(backendNodeId: number): Promise<void> {
    await this.withPageSessionRetry(async (session) => {
      await scrollIntoView(session, backendNodeId)
      await focusElement(session, backendNodeId)
    })
  }

  async checkBackendNode(backendNodeId: number): Promise<CheckOutcome> {
    return this.setCheckedBackendNode(backendNodeId, true)
  }

  async uncheckBackendNode(backendNodeId: number): Promise<CheckOutcome> {
    return this.setCheckedBackendNode(backendNodeId, false)
  }

  private setCheckedBackendNode(
    backendNodeId: number,
    want: boolean,
  ): Promise<CheckOutcome> {
    return setChecked(
      () =>
        this.withPageSessionRetry((session) =>
          readChecked(session, backendNodeId),
        ),
      () => this.clickBackendNode(backendNodeId),
      want,
    )
  }

  async uploadFile(ref: string, files: string[]): Promise<void>
  async uploadFile(backendNodeId: number, files: string[]): Promise<void>
  async uploadFile(target: string | number, files: string[]): Promise<void> {
    if (typeof target === 'string') {
      const { session, backendNodeId } = await this.observer.resolveRef(target)
      await assertTakesFiles(session, backendNodeId, files.length)
      await session.DOM.setFileInputFiles({ files, backendNodeId })
      await assertFolderUploadListed(session, backendNodeId)
      return
    }

    await this.withPageSessionRetry(async (session) => {
      await session.DOM.setFileInputFiles({ files, backendNodeId: target })
      await assertFolderUploadListed(session, target)
    })
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    await this.withPageSessionRetry((session) =>
      session.Page.handleJavaScriptDialog({
        accept,
        ...(promptText !== undefined && { promptText }),
      }),
    )
  }

  async drag(sourceRef: string, targetRef: string): Promise<DragResult> {
    const source = await this.observer.resolveRef(sourceRef)
    const target = await this.observer.resolveRef(targetRef)
    if (source.session !== target.session) {
      throw new Error('Drag across frame sessions is not supported.')
    }

    return this.dragNode(
      source.session,
      source.backendNodeId,
      target.backendNodeId,
    )
  }

  async dragBackendNode(
    sourceBackendNodeId: number,
    target: { element?: number; x?: number; y?: number },
  ): Promise<DragResult> {
    return this.withPageSessionRetry(async (session) => {
      if (target.element !== undefined) {
        return this.dragNode(session, sourceBackendNodeId, target.element)
      }
      if (target.x === undefined || target.y === undefined) {
        throw new Error(
          'Provide either target element or both targetX and targetY.',
        )
      }
      await scrollIntoView(session, sourceBackendNodeId)
      const from = await getElementCenter(session, sourceBackendNodeId)
      const to = { x: target.x, y: target.y }
      await dispatchDrag(session, from, to)
      return { from, to }
    })
  }

  /**
   * Drags one element onto another. When scrolling to the target takes the
   * source off screen, a press at the source's coordinates would land outside
   * the page, so the drag starts at the source and scrolls on the way.
   */
  private async dragNode(
    session: ProtocolApi,
    sourceNodeId: number,
    targetNodeId: number,
  ): Promise<DragResult> {
    await scrollIntoView(session, sourceNodeId)
    await scrollIntoView(session, targetNodeId)
    const from = await getElementCenter(session, sourceNodeId)
    if (await isPointOnScreen(session, from)) {
      const to = await getElementCenter(session, targetNodeId)
      return { from, to: await dispatchDrag(session, from, to) }
    }
    await scrollIntoView(session, sourceNodeId)
    const start = await getElementCenter(session, sourceNodeId)
    const to = await dispatchDrag(session, start, async () => {
      await scrollIntoView(session, targetNodeId)
      return getElementCenter(session, targetNodeId)
    })
    return { from: start, to }
  }

  async scroll(
    direction: ScrollDirection,
    amount = 3,
    ref?: string,
  ): Promise<void> {
    const pixels = amount * 120
    const deltaX =
      direction === 'left' ? -pixels : direction === 'right' ? pixels : 0
    const deltaY =
      direction === 'up' ? -pixels : direction === 'down' ? pixels : 0
    if (deltaX === 0 && deltaY === 0) return

    if (ref) {
      const { session, backendNodeId } = await this.observer.resolveRef(ref)
      const { x, y } = await pointOnScreen(session, backendNodeId)
      await dispatchScroll(session, x, y, deltaX, deltaY)
      return
    }

    const session = await this.pageSession()
    const metrics = await session.Page.getLayoutMetrics()
    const x = metrics.cssLayoutViewport.clientWidth / 2
    const y = metrics.cssLayoutViewport.clientHeight / 2
    await dispatchScroll(session, x, y, deltaX, deltaY)
  }

  async scrollLegacy(
    direction: string,
    amount: number,
    backendNodeId?: number,
  ): Promise<void> {
    const pixels = amount * 120
    const deltaX =
      direction === 'left' ? -pixels : direction === 'right' ? pixels : 0
    const deltaY =
      direction === 'up' ? -pixels : direction === 'down' ? pixels : 0
    if (deltaX === 0 && deltaY === 0) return

    await this.withPageSessionRetry(async (session) => {
      let x: number
      let y: number
      if (backendNodeId !== undefined) {
        const center = await pointOnScreen(session, backendNodeId)
        x = center.x
        y = center.y
      } else {
        const metrics = await session.Page.getLayoutMetrics()
        x = metrics.cssLayoutViewport.clientWidth / 2
        y = metrics.cssLayoutViewport.clientHeight / 2
      }

      const before =
        backendNodeId === undefined
          ? await getWindowScrollPosition(session)
          : undefined
      await dispatchScroll(session, x, y, deltaX, deltaY)
      if (before === undefined) return

      const after = await getWindowScrollPosition(session)
      if (didScrollInExpectedDirection(before, after, deltaX, deltaY)) return

      await fallbackWindowScroll(session, deltaX, deltaY)
    })
  }

  private async pageSession(): Promise<ProtocolApi> {
    return (await this.pages.getSession(this.pageId)).session
  }

  /** Reacquires the page session once after transient CDP reconnect errors. */
  private async withPageSessionRetry<T>(
    action: (session: ProtocolApi) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await action(await this.pageSession())
      } catch (error) {
        if (attempt > 0 || !isRetryableCdpSessionError(error)) throw error
        await this.pages.refresh(this.pageId).catch(() => undefined)
      }
    }
  }
}

function mouseButton(button: ClickOptions['button']): MouseButton {
  if (button === 'middle' || button === 'right') return button
  return 'left'
}

function isRetryableCdpSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('CDP not connected') ||
    message.includes('No target with given id') ||
    message.includes('No session with given id') ||
    message.includes('Session with given id not found')
  )
}

async function getWindowScrollPosition(
  session: ProtocolApi,
): Promise<{ x: number; y: number }> {
  const result = await session.Runtime.evaluate({
    expression:
      '({ x: window.scrollX ?? window.pageXOffset ?? 0, y: window.scrollY ?? window.pageYOffset ?? 0 })',
    returnByValue: true,
  })
  const value = (result.result?.value ?? {}) as { x?: number; y?: number }
  return {
    x: typeof value.x === 'number' ? value.x : 0,
    y: typeof value.y === 'number' ? value.y : 0,
  }
}

function didScrollInExpectedDirection(
  before: { x: number; y: number },
  after: { x: number; y: number },
  deltaX: number,
  deltaY: number,
): boolean {
  if (deltaX > 0 && after.x > before.x) return true
  if (deltaX < 0 && after.x < before.x) return true
  if (deltaY > 0 && after.y > before.y) return true
  if (deltaY < 0 && after.y < before.y) return true
  return false
}

async function fallbackWindowScroll(
  session: ProtocolApi,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  await session.Runtime.evaluate({
    expression: `window.scrollBy(${deltaX}, ${deltaY})`,
    returnByValue: true,
  })
}
