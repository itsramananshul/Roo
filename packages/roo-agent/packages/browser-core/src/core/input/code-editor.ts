import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingOnPage } from '../actor'
import { focusedElementHandle } from './field'

/**
 * Pastes `text` (the call's argument) into `this` when it is the text area of
 * a code editor. Resolves to false when there is no such editor or the page
 * did not let the paste through, which leaves the editor as it was.
 */
const PASTE_FN = `async function(text){
  var input='.monaco-editor .inputarea,.monaco-editor .native-edit-context,.cm-editor .cm-content,.CodeMirror textarea,.ace_editor .ace_text-input';
  if(!this.matches||!this.matches(input)) return false;
  var editor=this.closest('.monaco-editor,.cm-editor,.CodeMirror,.ace_editor');
  var win=this.ownerDocument.defaultView;
  var before=editor.textContent;
  var data=new win.DataTransfer();
  data.setData('text/plain',text);
  var paste=new win.ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true,composed:true});
  if(this.dispatchEvent(paste)) return false;
  // A hidden page does not draw, so its editor would look unchanged.
  for(var i=0;i<20;i++){
    if(win.document.hidden||editor.textContent!==before) return true;
    await new Promise(function(done){setTimeout(done,50)});
  }
  return false;
}`

/**
 * Enters several lines in one piece if a code editor has the focus. Such an editor
 * indents after each Enter key and closes each bracket itself, on top of the
 * spaces and brackets the text already has, so code typed key by key arrives
 * broken. It takes a paste as it is. A new line at the end alone is meant as
 * the Enter key, so that is not pasted.
 */
export async function pasteIntoCodeEditor(
  session: ProtocolApi,
  text: string,
): Promise<boolean> {
  const lines = text.replace(/\r\n?/g, '\n')
  if (!/\n\s*\S/.test(lines)) return false
  const objectId = await focusedElementHandle(session).catch(() => undefined)
  if (!objectId) return false
  const pasted = await actingOnPage(() =>
    session.Runtime.callFunctionOn({
      functionDeclaration: PASTE_FN,
      objectId,
      arguments: [{ value: lines }],
      awaitPromise: true,
      returnByValue: true,
    }),
  )
  return pasted.result?.value === true
}
