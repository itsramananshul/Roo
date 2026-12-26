import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { callOnElement } from './geometry'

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

/** Why the field (or the date field this is a part of) takes no text, or null. */
const REFUSES_TEXT_FN = `function(){
  var root=this.getRootNode(),field=this;
  if(root&&root.host&&root.host.localName==='input') field=root.host;
  if(field.localName!=='input'&&field.localName!=='textarea') return null;
  if(field.matches(':disabled')) return 'disabled';
  return field.readOnly?'read-only':null;
}`

/** Pages lift read-only when the field gets focus, some of them a moment later. */
const LIFT_ATTEMPTS = 10
const LIFT_MS = 50

/**
 * Throws when the field still is disabled or read-only once it was clicked or
 * focused: the keys would go to the page's own shortcuts or nowhere, while the
 * fill looked like it worked.
 */
export async function assertTakesText(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  let refusal: unknown
  for (let attempt = 0; attempt < LIFT_ATTEMPTS; attempt++) {
    refusal = await callOnElement(session, backendNodeId, REFUSES_TEXT_FN)
    if (!refusal) return
    await new Promise((resolve) => setTimeout(resolve, LIFT_MS))
  }
  throw new Error(
    refusal === 'disabled'
      ? 'this field is disabled, so nothing was typed. Do what the page needs first (often an earlier field or choice), then fill it.'
      : 'this field is read-only, so nothing was typed. If the page opened a picker for it, choose there.',
  )
}
