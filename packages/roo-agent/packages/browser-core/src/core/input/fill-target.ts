import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { callOnElement, handleFrom } from './geometry'

/**
 * Throws when a file input takes one file and several are given. The browser
 * hands the page all of them, which no user could do: the site then keeps one,
 * or fails, while the upload looked complete.
 */
export async function assertTakesFiles(
  session: ProtocolApi,
  backendNodeId: number,
  count: number,
): Promise<void> {
  if (count < 2) return
  const single = await callOnElement(
    session,
    backendNodeId,
    "function(){return this.type==='file'&&!this.multiple&&!this.webkitdirectory}",
  )
  if (single === true) {
    throw new Error(
      `this file input takes one file, but ${count} were given, so none was sent. Upload one.`,
    )
  }
}

const TYPED_FIELD_FN = `function(){
  if(this.localName==='input'||this.localName==='textarea') return !this.matches(':disabled');
  return !!this.isContentEditable;
}`

/**
 * Whether the element itself can take the keyboard for typing. False for a
 * stand-in that opens an editor when clicked, a disabled field included: pages
 * lay something over one to notice the click.
 */
export async function isTypedField(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  return (await callOnElement(session, backendNodeId, TYPED_FIELD_FN)) === true
}

export async function isPasswordField(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  const password = await callOnElement(
    session,
    backendNodeId,
    "function(){return this.localName==='input'&&this.type==='password'}",
  )
  return password === true
}

// <body> is the active element when nothing is, and contains every field, so an
// active element around this one only counts when it is the editor it is in.
const HOLDS_FOCUS_FN = `function(){
  var active=this.getRootNode().activeElement;
  if(!active) return false;
  return active===this||this.contains(active)||(!!active.isContentEditable&&active.contains(this));
}`

/** Whether the element, or something inside it, is its document's active element. */
export async function holdsFocus(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  return (await callOnElement(session, backendNodeId, HOLDS_FOCUS_FN)) === true
}

/**
 * Why the field (or the date field this is a part of) takes no text, or null.
 * 'gone' when the page took the element out.
 */
const REFUSES_TEXT_FN = `function(){
  if(this.isConnected===false) return 'gone';
  var root=this.getRootNode(),field=this;
  if(root&&root.host&&root.host.localName==='input') field=root.host;
  if(field.localName!=='input'&&field.localName!=='textarea') return null;
  if(field.matches(':disabled')) return 'disabled';
  return field.readOnly?'read-only':null;
}`

/**
 * The field that has the keyboard in the document `this` was taken out of, or
 * null. Any other element does not count: a space typed at a button presses it.
 */
const FOCUSED_FIELD_FN = `function(){
  var doc=this.ownerDocument,el=doc.activeElement;
  while(el&&el.shadowRoot&&el.shadowRoot.activeElement) el=el.shadowRoot.activeElement;
  if(!el||el===doc.body||el===doc.documentElement) return null;
  if(el.localName==='input') return /^(checkbox|radio|button|submit|reset|file|image)$/.test(el.type)?null:el;
  return el.localName==='textarea'||el.isContentEditable?el:null;
}`

async function focusedField(
  session: ProtocolApi,
  goneNodeId: number,
): Promise<number | undefined> {
  const objectId = await handleFrom(session, goneNodeId, FOCUSED_FIELD_FN)
  if (!objectId) return undefined
  return (await session.DOM.describeNode({ objectId })).node.backendNodeId
}

/** Pages lift read-only when the field gets focus, some of them a moment later. */
const LIFT_ATTEMPTS = 10
const LIFT_MS = 50

/** The field was taken out, and no other one clearly took its place. */
export const GONE =
  'the page took this field away when it got the keyboard, so nothing was entered. Take a new snapshot and fill the field that is there now.'

const REFUSALS: Record<string, string> = {
  disabled:
    'this field is disabled, so nothing was typed. Do what the page needs first (often an earlier field or choice), then fill it.',
  'read-only':
    'this field is read-only, so nothing was typed. If the page opened a picker for it, choose there.',
  gone: GONE,
}

/**
 * The field that gets the text once `backendNodeId` was clicked or focused: that
 * one, or the one the page put in its place, as tables do that show an editor in
 * the clicked cell. Throws when it still is disabled or read-only: the keys
 * would go to the page's own shortcuts or nowhere, while the fill looked like it
 * worked.
 */
export async function fieldTakingText(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<number> {
  let field = backendNodeId
  let refusal: unknown
  for (let attempt = 0; attempt < LIFT_ATTEMPTS; attempt++) {
    refusal = await callOnElement(session, field, REFUSES_TEXT_FN)
    if (!refusal) return field
    const next =
      refusal === 'gone' ? await focusedField(session, field) : undefined
    if (next === undefined) {
      await new Promise((resolve) => setTimeout(resolve, LIFT_MS))
    } else {
      field = next
    }
  }
  throw new Error(REFUSALS[String(refusal)])
}
