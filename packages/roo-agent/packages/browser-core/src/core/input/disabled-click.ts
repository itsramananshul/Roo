import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { handleFrom } from './geometry'

/** What became of a click. */
export interface ClickOutcome {
  /** False when the target is disabled and the browser gave the page no click. */
  reached: boolean
}

/**
 * Listens for the click when `this` is (in) a disabled control; null for
 * anything else. A disabled <fieldset> is no control: links in it take clicks.
 */
const LISTEN_FN = `function(){
  var el=this.nodeType===1?this:this.parentElement;
  if(!el||!el.closest('button:disabled,input:disabled,select:disabled,textarea:disabled')) return null;
  var view=el.ownerDocument.defaultView,heard=false;
  var hear=function(){heard=true};
  view.addEventListener('click',hear,true);
  return {end:function(){view.removeEventListener('click',hear,true);return heard}};
}`

/**
 * Runs `click` and tells whether it can have done anything. The browser drops
 * a click on a disabled control, so the page never hears of it while the click
 * looked done. Refusing it beforehand would be wrong, too: an element around
 * the control often takes the click instead.
 */
export async function clickOutcome(
  session: ProtocolApi,
  backendNodeId: number,
  click: () => Promise<unknown>,
): Promise<ClickOutcome> {
  const listener = await handleFrom(session, backendNodeId, LISTEN_FN).catch(
    () => undefined,
  )
  await click()
  if (!listener) return { reached: true }
  // When this cannot be read, the click led to another page.
  const heard = await session.Runtime.callFunctionOn({
    functionDeclaration: 'function(){return this.end()}',
    objectId: listener,
    returnByValue: true,
  }).catch(() => undefined)
  return { reached: heard?.result?.value !== false }
}
