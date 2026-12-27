import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingOnPage } from '../actor'
import { focusedElementHandle } from './field'

/**
 * Pastes `text` (the call's argument) into `this` when it is the text area of a
 * code editor or the editing host of a rich-text editor. Resolves to false when
 * there is no such editor or the page did not let the paste through, which
 * leaves the editor as it was.
 */
const PASTE_FN = `async function(text,waitMs){
  var input='.monaco-editor .inputarea,.monaco-editor .native-edit-context,.cm-editor .cm-content,.CodeMirror textarea,.ace_editor .ace_text-input,[contenteditable="true"],[contenteditable=""]';
  if(!this.matches||!this.matches(input)) return false;
  var editor=this.closest('.monaco-editor,.cm-editor,.CodeMirror,.ace_editor,[contenteditable="true"],[contenteditable=""]');
  if(!editor) return false;
  var win=this.ownerDocument.defaultView;
  var before=editor.textContent;
  var data=new win.DataTransfer();
  data.setData('text/plain',text);
  var paste=new win.ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true,composed:true});
  if(this.dispatchEvent(paste)) return false;
  // A hidden page does not draw, so its editor would look unchanged.
  var tries=Math.max(1,Math.ceil((waitMs||1000)/50));
  for(var i=0;i<tries;i++){
    if(win.document.hidden||editor.textContent!==before) return true;
    if(i+1<tries) await new Promise(function(done){setTimeout(done,50)});
  }
  return false;
}`

/**
 * Enters several lines in one piece if a code editor or rich-text editor has
 * the focus. A code editor indents after each Enter key and closes each bracket
 * itself; a rich-text editor turns typed list markers into lists. Text typed
 * key by key arrives broken, while a paste goes in as it is. A new line at the
 * end alone is meant as the Enter key, so that is not pasted.
 */
export async function pasteIntoCodeEditor(
  session: ProtocolApi,
  text: string,
  { singleLine = false }: { singleLine?: boolean } = {},
): Promise<boolean> {
  const lines = text.replace(/\r\n?/g, '\n')
  if (!lines || (!singleLine && !/\n\s*\S/.test(lines))) return false
  const objectId = await focusedElementHandle(session).catch(() => undefined)
  if (!objectId) return false
  const pasted = await actingOnPage(() =>
    session.Runtime.callFunctionOn({
      functionDeclaration: PASTE_FN,
      objectId,
      arguments: [{ value: lines }, { value: singleLine ? 100 : 1000 }],
      awaitPromise: true,
      returnByValue: true,
    }),
  )
  return pasted.result?.value === true
}
