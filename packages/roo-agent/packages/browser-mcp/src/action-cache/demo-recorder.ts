import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { type CachedAction, describeAction } from './cached-action'
import {
  axIdentity,
  LOCATOR_FN,
  type LocatorBundle,
  urlPatternOf,
} from './locator'
import { MAX_ROW_CHARS } from './row'

/**
 * Records a human demonstration on one tab into replayable steps.
 *
 *   start: Runtime.addBinding(name, isolated world)
 *          Page.addScriptToEvaluateOnNewDocument(capture script, same world,
 *            runImmediately) -> also covers every later page in the tab
 *   page:  trusted click / input / change / keydown (capture phase)
 *          -> locator data + role/name guess -> binding(JSON)
 *   here:  Runtime.bindingCalled -> refine role/name from the AX tree
 *          -> CachedAction steps (consecutive typing in one field coalesces)
 *   stop:  remove the script and the binding
 *
 * The script and binding live in an isolated world: page scripts can neither
 * call the binding (so a page cannot forge steps) nor see the recorder. Only
 * `isTrusted` events count, so the page's own synthetic events are ignored.
 * Values typed into password, one-time-code and card fields never leave the
 * page: the script sends `sensitive: true` instead of the value.
 */

const WORLD = 'roo-demo-recorder'
/** Bounds: a long demonstration stays a reviewable playbook. */
const MAX_STEPS = 300
/** Matches the longest action value the save route accepts. */
const MAX_VALUE_CHARS = 100_000
/** Caps all values in one recording, so long text cannot grow unbounded. */
const MAX_TOTAL_VALUE_CHARS = 500_000
/** As much of a name as a step keeps. */
const MAX_NAME_CHARS = 200
/** Room for the value with JSON escapes plus the rest of the event. */
const MAX_PAYLOAD_CHARS = 6 * MAX_VALUE_CHARS + 4_000

/** One event the capture script reports. */
export interface DemoEvent {
  type: 'click' | 'fill' | 'select' | 'check' | 'uncheck' | 'press'
  url: string
  role?: string
  name?: string
  css?: string
  xpath?: string
  text?: string
  tag?: string
  row?: string
  rootPath?: LocatorBundle['rootPath']
  bbox?: LocatorBundle['bbox']
  sensitive?: boolean
  value?: string
  key?: string
  /** A click Enter caused on the element it was pressed on (a button, a link). */
  byEnter?: boolean
}

export interface DemoStep {
  action: CachedAction
  /** The step as a person reads it, e.g. `Click button "Sign in"`. */
  label: string
}

/**
 * Runs on an element: its name as far as a page script can tell. Replay compares
 * the browser's own name; see DemoRecording.handle.
 */
export const NAME_FN = `function(){
  var el=this;
  function txt(s){return String(s||'').replace(/\\s+/g,' ').trim()}
  var lb=el.getAttribute&&el.getAttribute('aria-labelledby');
  var root=el.getRootNode?el.getRootNode():null;if(!root||!root.getElementById)root=document;
  if(lb){var parts=lb.split(/\\s+/).map(function(id){var n=root.getElementById(id);return n?n.textContent:''});var j=txt(parts.join(' '));if(j)return j}
  var a=el.getAttribute&&el.getAttribute('aria-label');if(a)return txt(a);
  if(el.labels&&el.labels.length)return txt(el.labels[0].innerText||el.labels[0].textContent);
  var t=el.localName;
  if(t==='input'||t==='textarea'||t==='select'){
    if(['button','submit','reset'].indexOf(String(el.type).toLowerCase())>=0&&el.value)return txt(el.value);
    return txt(el.getAttribute('placeholder')||el.getAttribute('title')||'');
  }
  var inner=txt(el.innerText||el.textContent);if(inner)return inner.slice(0,200);
  var img=el.querySelector&&el.querySelector('img[alt]');if(img)return txt(img.getAttribute('alt'));
  return txt(el.getAttribute&&el.getAttribute('title'));
}`

/** Runs in the page's isolated world; `%BINDING%` is the binding's name. */
const CAPTURE_SCRIPT = `(function(){
  if(window.__rooDemoInstalled)return;window.__rooDemoInstalled=true;
  var send=window['%BINDING%'];if(typeof send!=='function')return;
  var locate=(${LOCATOR_FN});
  function txt(s){return String(s||'').replace(/\\s+/g,' ').trim()}
  function role(el){
    var r=el.getAttribute&&el.getAttribute('role');if(r)return r.split(' ')[0];
    var t=el.localName,ty=String(el.type||'').toLowerCase();
    if(t==='a'&&el.hasAttribute('href'))return 'link';
    if(t==='button')return 'button';
    if(t==='select')return (el.multiple||el.size>1)?'listbox':'combobox';
    if(t==='textarea')return 'textbox';
    if(t==='input'){
      if(['button','submit','reset','image'].indexOf(ty)>=0)return 'button';
      if(ty==='checkbox')return 'checkbox';if(ty==='radio')return 'radio';
      if(ty==='range')return 'slider';if(ty==='number')return 'spinbutton';
      if(['text','email','tel','url','password','search',''].indexOf(ty)>=0)return el.getAttribute('list')?'combobox':(ty==='search'?'searchbox':'textbox');
    }
    if(el.isContentEditable)return 'textbox';
    return '';
  }
  var nameOf=(${NAME_FN});
  function name(el){return nameOf.call(el)}
  function textLike(el){
    if(!el||el.nodeType!==1)return false;
    if(el.isContentEditable)return true;
    if(el.localName==='textarea')return true;
    if(el.localName!=='input')return false;
    return ['text','email','tel','url','password','search','number','date','time','datetime-local','month','week',''].indexOf(String(el.type||'').toLowerCase())>=0;
  }
  function toggle(el){return el&&el.localName==='input'&&['checkbox','radio'].indexOf(String(el.type).toLowerCase())>=0}
  function emit(type,el,extra){
    try{var d=locate.call(el,120);d.type=type;d.url=location.href;d.role=role(el);d.name=name(el);
      for(var k in extra)d[k]=extra[k];send(JSON.stringify(d))}catch(e){}
  }
  // What was last sent for a field, and the element Enter is held down on.
  var pending=null,timer=0,sent=new WeakMap(),entered=null;
  function valueOf(el){return el.isContentEditable?(el.innerText||''):String(el.value||'')}
  function flush(){
    if(!pending)return;var el=pending;pending=null;clearTimeout(timer);
    var d=locate.call(el,0);sent.set(el,valueOf(el));
    emit('fill',el,d.sensitive?{sensitive:true}:{value:valueOf(el).slice(0,${MAX_VALUE_CHARS})});
  }
  document.addEventListener('click',function(e){
    if(!e.isTrusted)return;
    var el=e.target&&e.target.closest?e.target.closest('a,button,input,select,textarea,summary,label,option,[role],[onclick],[tabindex],[contenteditable]')||e.target:e.target;
    if(!el||el.nodeType!==1)return;
    // Focus clicks, toggles and native selects are recorded by their input/change.
    if(textLike(el)||toggle(el)||el.localName==='select'||el.localName==='option')return;
    if(el.localName==='label'&&el.control&&(toggle(el.control)||textLike(el.control)||el.control.localName==='select'))return;
    // Enter also clicks: the form's default button, or the button or link it
    // was pressed on. A mouse click has a detail of 1 or more.
    if(entered&&e.detail===0){
      if(e.composedPath().indexOf(entered)>=0)emit('click',el,{byEnter:true});
      return;
    }
    flush();emit('click',el,{});
  },true);
  document.addEventListener('input',function(e){
    if(!e.isTrusted)return;var el=e.target;if(!textLike(el))return;
    if(pending&&pending!==el)flush();
    pending=el;clearTimeout(timer);timer=setTimeout(flush,1000);
  },true);
  document.addEventListener('change',function(e){
    if(!e.isTrusted)return;var el=e.target;if(!el||el.nodeType!==1)return;
    if(el.localName==='select'){flush();var o=el.options[el.selectedIndex];
      emit('select',el,{value:o?txt(o.label||o.textContent):String(el.value)});return}
    if(toggle(el)){flush();emit(el.checked?'check':'uncheck',el,{});return}
    // Enter and Tab send the field before its change event comes.
    if(textLike(el)&&(pending===el||sent.get(el)!==valueOf(el))){pending=el;flush()}
  },true);
  document.addEventListener('focusout',function(e){if(pending&&pending===e.target)flush()},true);
  document.addEventListener('keydown',function(e){
    if(!e.isTrusted)return;
    entered=null;
    if(e.ctrlKey||e.metaKey||e.altKey)return;
    if(e.key!=='Enter'&&e.key!=='Escape'&&e.key!=='Tab')return;
    if(e.key==='Enter')entered=e.composedPath()[0];
    flush();emit('press',e.target&&e.target.nodeType===1?e.target:document.body,{key:e.key});
  },true);
  document.addEventListener('keyup',function(){entered=null},true);
  addEventListener('pagehide',flush,true);
})()`

/** The capture script for a binding name (exported for its syntax test). */
export function captureScript(bindingName: string): string {
  return CAPTURE_SCRIPT.replace('%BINDING%', bindingName)
}

const str = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : undefined

/** Validates one binding payload; anything malformed is dropped. */
export function parseDemoEvent(payload: string): DemoEvent | null {
  if (payload.length > MAX_PAYLOAD_CHARS) return null
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(payload) as Record<string, unknown>
  } catch {
    return null
  }
  const type = raw.type
  if (
    type !== 'click' &&
    type !== 'fill' &&
    type !== 'select' &&
    type !== 'check' &&
    type !== 'uncheck' &&
    type !== 'press'
  ) {
    return null
  }
  const bbox = raw.bbox as DemoEvent['bbox']
  const rootPath = Array.isArray(raw.rootPath)
    ? raw.rootPath
        .filter(
          (step): step is { kind: 'shadow' | 'frame'; css: string } =>
            Boolean(step) &&
            typeof step === 'object' &&
            ((step as { kind?: unknown }).kind === 'shadow' ||
              (step as { kind?: unknown }).kind === 'frame') &&
            typeof (step as { css?: unknown }).css === 'string',
        )
        .slice(0, 16)
        .map((step) => ({ kind: step.kind, css: step.css.slice(0, 1000) }))
    : undefined
  return {
    type,
    url: str(raw.url, 2000) ?? '',
    role: str(raw.role, 64),
    name: str(raw.name, MAX_NAME_CHARS),
    css: str(raw.css, 1000),
    xpath: str(raw.xpath, 1000),
    text: str(raw.text, 120),
    tag: str(raw.tag, 64),
    ...(rootPath?.length && { rootPath }),
    ...(raw.row ? { row: str(raw.row, MAX_ROW_CHARS) } : {}),
    ...(bbox &&
      typeof bbox.x === 'number' && {
        bbox: {
          x: bbox.x,
          y: bbox.y,
          width: bbox.width,
          height: bbox.height,
        },
      }),
    sensitive: raw.sensitive === true,
    // A sensitive field's value is never kept, even if a page sent one.
    value: raw.sensitive === true ? undefined : str(raw.value, MAX_VALUE_CHARS),
    key: str(raw.key, 32),
    ...(raw.byEnter === true && { byEnter: true }),
  }
}

function locatorOf(event: DemoEvent): LocatorBundle {
  return {
    role: event.role ?? '',
    name: event.name ?? '',
    ...(event.css && { css: event.css }),
    ...(event.xpath && { xpath: event.xpath }),
    ...(event.text && { text: event.text }),
    ...(event.tag && { tag: event.tag }),
    ...(event.row && { row: event.row }),
    ...(event.rootPath?.length && { rootPath: event.rootPath }),
    ...(event.bbox && { bbox: event.bbox }),
    urlPattern: urlPatternOf(event.url),
    ...(event.sensitive && { sensitive: true }),
  }
}

/** The cache step one event stands for. */
export function actionFromEvent(event: DemoEvent): CachedAction {
  const locator = locatorOf(event)
  switch (event.type) {
    case 'click':
    case 'check':
    case 'uncheck':
      return { kind: event.type, locator }
    case 'select':
      return { kind: 'select', locator, value: event.value ?? '' }
    case 'press':
      return { kind: 'press', key: event.key ?? '' }
    case 'fill':
      return event.sensitive
        ? { kind: 'fill', locator, value: null, secret: true }
        : { kind: 'fill', locator, value: event.value ?? '' }
  }
}

function sameTarget(a: CachedAction, b: CachedAction): boolean {
  return (
    Boolean(a.locator && b.locator) &&
    a.locator?.css === b.locator?.css &&
    a.locator?.xpath === b.locator?.xpath &&
    JSON.stringify(a.locator?.rootPath ?? []) ===
      JSON.stringify(b.locator?.rootPath ?? [])
  )
}

function valueChars(action: CachedAction): number {
  return typeof action.value === 'string' ? action.value.length : 0
}

/** Shortens a value to the recording's remaining text budget. */
function fitValueBudget(
  steps: readonly DemoStep[],
  action: CachedAction,
  skipIndex: number,
): CachedAction {
  const length = valueChars(action)
  if (length === 0) return action
  let used = 0
  for (let index = 0; index < steps.length; index++) {
    if (index !== skipIndex) used += valueChars(steps[index].action)
  }
  const remaining = Math.max(0, MAX_TOTAL_VALUE_CHARS - used)
  if (length <= remaining) return action
  return { ...action, value: (action.value ?? '').slice(0, remaining) }
}

/**
 * Appends one action to a demonstration, merging repeated typing into the
 * same field (the script reports a field again after each pause) into its
 * final value.
 */
export function appendDemoStep(steps: DemoStep[], action: CachedAction): void {
  const last = steps[steps.length - 1]
  if (last && action.kind === 'fill' && last.action.kind === 'fill') {
    if (sameTarget(last.action, action)) {
      const fitted = fitValueBudget(steps, action, steps.length - 1)
      steps[steps.length - 1] = {
        action: fitted,
        label: describeAction(fitted),
      }
      return
    }
  }
  if (steps.length >= MAX_STEPS) return
  const fitted = fitValueBudget(steps, action, -1)
  steps.push({ action: fitted, label: describeAction(fitted) })
}

/**
 * Appends what one event stands for. Enter on a button or link is reported as
 * the key and then as the click it causes; the click names its target, so it
 * takes the place of the key press.
 */
export function appendDemoEvent(steps: DemoStep[], event: DemoEvent): void {
  const last = steps[steps.length - 1]?.action
  if (event.byEnter && last?.kind === 'press' && last.key === 'Enter') {
    steps.pop()
  }
  appendDemoStep(steps, actionFromEvent(event))
}

function liveLocatorExpression(
  css: string,
  rootPath: DemoEvent['rootPath'],
): string {
  const target = `root.querySelector(${JSON.stringify(css)})`
  if (!rootPath?.length) return `document.querySelector(${JSON.stringify(css)})`
  return `(function(){
    var root=document,steps=${JSON.stringify(rootPath)};
    for(var i=0;i<steps.length;i++){
      var step=steps[i];
      if(!step||!step.css)return null;
      var el=null;
      try{el=root.querySelector(step.css)}catch(e){return null}
      if(!el)return null;
      if(step.kind==='shadow')root=el.shadowRoot;
      else{try{root=el.contentDocument}catch(e){root=null}}
      if(!root)return null;
    }
    return ${target};
  })()`
}

/**
 * The page's live role/name for the element a CSS selector finds, if any, and
 * what NAME_FN says of it now.
 */
async function liveIdentity(
  session: ProtocolApi,
  css: string,
  rootPath?: DemoEvent['rootPath'],
): Promise<{ role: string; name: string; scriptName?: string } | undefined> {
  const found = await session.Runtime.evaluate({
    expression: liveLocatorExpression(css, rootPath),
  })
  const objectId = found.result?.objectId
  if (!objectId) return undefined
  try {
    const described = await session.DOM.describeNode({ objectId })
    const backendNodeId = described.node?.backendNodeId
    if (typeof backendNodeId !== 'number') return undefined
    const identity = await axIdentity(session, backendNodeId)
    if (!identity) return undefined
    const named = await session.Runtime.callFunctionOn({
      functionDeclaration: NAME_FN,
      objectId,
      returnByValue: true,
    }).catch(() => undefined)
    const scriptName = str(named?.result?.value, MAX_NAME_CHARS)
    return { ...identity, ...(scriptName !== undefined && { scriptName }) }
  } finally {
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}

/** One recording in progress on one page. */
export class DemoRecording {
  readonly steps: DemoStep[] = []
  private queue: Promise<void> = Promise.resolve()
  private stopped = false

  private constructor(
    private readonly session: ProtocolApi,
    private readonly bindingName: string,
    private readonly scriptId: string,
    private readonly unsubscribe: () => void,
    readonly startUrl: string,
  ) {}

  /** Starts capturing trusted user events on `pageId`. */
  static async start(
    browser: BrowserSession,
    pageId: number,
  ): Promise<DemoRecording> {
    const { session } = await browser.pages.getSession(pageId)
    const bindingName = `__rooDemo_${crypto.randomUUID().replace(/-/g, '')}`
    const location = await session.Runtime.evaluate({
      expression: 'location.href',
      returnByValue: true,
    })
    const startUrl =
      typeof location.result?.value === 'string' ? location.result.value : ''

    let recording: DemoRecording | undefined
    const pendingEvents: string[] = []
    const unsubscribe = browser.pageUi.onPageEvent(
      pageId,
      'Runtime.bindingCalled',
      (params) => {
        const event = params as { name?: string; payload?: string }
        if (event.name !== bindingName || typeof event.payload !== 'string') {
          return
        }
        if (recording) recording.enqueue(event.payload)
        else pendingEvents.push(event.payload)
      },
    )
    if (!unsubscribe) {
      throw new Error('Cannot listen to this tab; reload it and try again.')
    }
    await session.Runtime.enable()
    await session.Runtime.addBinding({
      name: bindingName,
      executionContextName: WORLD,
    })
    const added = await session.Page.addScriptToEvaluateOnNewDocument({
      source: captureScript(bindingName),
      worldName: WORLD,
      runImmediately: true,
    })
    recording = new DemoRecording(
      session,
      bindingName,
      added.identifier,
      unsubscribe,
      startUrl,
    )
    if (/^https?:/i.test(startUrl)) {
      appendDemoStep(recording.steps, { kind: 'navigate', url: startUrl })
    }
    for (const payload of pendingEvents) recording.enqueue(payload)
    return recording
  }

  /** Events are handled one at a time so steps keep the user's order. */
  private enqueue(payload: string): void {
    if (this.stopped) return
    this.queue = this.queue.then(() => this.handle(payload)).catch(() => {})
  }

  private async handle(payload: string): Promise<void> {
    const event = parseDemoEvent(payload)
    if (!event) return
    // The accessibility tree is what replay validates against, so take its
    // role. Its name is read after the click, when a button may already say
    // something new (Follow became Following). The script read a name at the
    // click, but not always the one the browser gives. So the browser's name
    // counts while the script still reads the same as it did at the click.
    if (event.css && event.type !== 'press') {
      const live = await liveIdentity(
        this.session,
        event.css,
        event.rootPath,
      ).catch(() => undefined)
      if (live?.role) event.role = live.role
      const isUnchanged = live?.scriptName === event.name
      if (live && (isUnchanged || (!event.name?.trim() && live.name))) {
        event.name = live.name
      }
    }
    appendDemoEvent(this.steps, event)
  }

  /** Stops capturing; returns the steps recorded. */
  async stop(): Promise<DemoStep[]> {
    if (!this.stopped) {
      // Let a final pending field flush arrive before detaching.
      await new Promise((resolve) => setTimeout(resolve, 150))
      this.stopped = true
      this.unsubscribe()
      await this.session.Page.removeScriptToEvaluateOnNewDocument({
        identifier: this.scriptId,
      }).catch(() => {})
      await this.session.Runtime.removeBinding({
        name: this.bindingName,
      }).catch(() => {})
      await this.queue
    }
    return this.steps
  }
}
