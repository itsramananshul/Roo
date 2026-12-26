import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { callOnElement } from './geometry'

/**
 * Whether a checkbox, radio or switch is on.
 *
 * Only a native input has a `checked` property. The custom ones most sites use
 * (Radix, MUI, Headless UI, a styled div) say it with `aria-checked`, and
 * reading `.checked` there gives undefined: `check` then clicked a switch that
 * was already on, turning it off, and `uncheck` never clicked at all.
 */
const READ_CHECKED_FN = `function(){
  var el=this;
  if(!el||el.nodeType!==1||!el.isConnected) return null;
  var stateOf=function(n){
    if(n.localName==='input'&&/^(checkbox|radio)$/i.test(n.type||'')) return n.checked;
    var aria=n.getAttribute('aria-checked');
    return aria===null?null:aria==='true';
  };
  var own=stateOf(el);
  if(own!==null) return own;
  if(el.control) return stateOf(el.control);
  var inner=el.querySelectorAll('input[type=checkbox],input[type=radio],[aria-checked]');
  return inner.length===1?stateOf(inner[0]):null;
}`

/** The control's state, or null when neither it nor the one it holds has any. */
export async function readChecked(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean | null> {
  const value = await callOnElement(session, backendNodeId, READ_CHECKED_FN)
  return typeof value === 'boolean' ? value : null
}

/** What `check` and `uncheck` did. */
export interface CheckOutcome {
  clicked: boolean
  /** The state last seen; null when the control has none to read. */
  checked: boolean | null
}

/** Many switches only move once the site's server has answered. */
export const CHECK_SETTLE_MS = 3_000
const POLL_MS = 50

/**
 * Brings the control to `want` with at most one `click` and reports what it
 * shows then. Still the old state is not an error: the click went through, and
 * calling that a failure would invite a second one that turns it back.
 */
export async function setChecked(
  read: () => Promise<boolean | null>,
  click: () => Promise<unknown>,
  want: boolean,
): Promise<CheckOutcome> {
  let checked = await read()
  // Without a state to read, a click may as well turn it on.
  if (checked === want || (checked === null && !want)) {
    return { clicked: false, checked }
  }
  await click()
  if (checked === null) return { clicked: true, checked }
  const deadline = Date.now() + CHECK_SETTLE_MS
  while (true) {
    // The click may have navigated away or redrawn the control; then there is
    // nothing left to compare and the page's own diff tells what happened.
    checked = await read().catch(() => null)
    if (checked === null || checked === want || Date.now() >= deadline) {
      return { clicked: true, checked }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}
