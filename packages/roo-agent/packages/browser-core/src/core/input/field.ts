import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { callOnElement } from './geometry'

/**
 * Text-field helpers that work on the element itself instead of on the
 * keyboard. `fill` must replace a field's content, and a keyboard select-all
 * is not reliable for that: on macOS Blink leaves Cmd+A to the browser's menu,
 * so a CDP-injected Cmd+A selects nothing, and a click on a rich-text editor
 * leaves the caret wherever the click landed. Typing then inserts the new text
 * in the middle of the old, and every repeat of the fill adds another copy.
 */

/** What a text field holds, for `fill`'s clear check and act's readback. */
export interface FieldText {
  kind: 'input' | 'textarea' | 'contenteditable'
  /** The field's text; empty for a password, whose text is never read back. */
  text: string
  /** Character count of the field's text (also set for a password). */
  length: number
  secret: boolean
  /** A slider, colour, date or time: it keeps the value in its own form. */
  picker?: 'whole' | 'part'
  /** Only the part of an editor's content in view could be read. */
  partial?: boolean
}

/**
 * `this` -> the text field it is or sits in, or null. A node inside a rich-text
 * editor maps to the editor's editing host (its outermost contenteditable), so
 * the whole editor is selected and read, not one paragraph of it.
 */
const FIELD_OF_FN = `function fieldOf(el){
  if(!el||el.nodeType!==1) return null;
  var tag=el.tagName;
  if(tag==='TEXTAREA') return el;
  if(tag==='INPUT'){
    var t=(el.type||'text').toLowerCase();
    return /^(checkbox|radio|button|submit|reset|file|image|range|color|hidden)$/.test(t)?null:el;
  }
  if(!el.isContentEditable) return null;
  var host=el;
  while(host.parentElement&&host.parentElement.isContentEditable) host=host.parentElement;
  return host;
}`

const READ_FIELD_FN = `function(){
  ${FIELD_OF_FN}
  // CodeMirror, Monaco and Ace draw the text and keep a hidden input next to
  // it. Their own model holds the whole content; the drawn lines are only the
  // part in view, and the hidden input only the current line.
  function codeView(editor){
    var nodes=[editor],contents=editor.querySelectorAll?editor.querySelectorAll('.cm-content'):[];
    for(var i=0;i<contents.length;i++)nodes.push(contents[i]);
    for(var j=0;j<nodes.length;j++){
      var tile=nodes[j].cmTile||nodes[j].cmView;
      for(var k=0;tile&&k<5;k++){
        var view=tile.view||(tile.root&&tile.root.view)||(tile.rootView&&tile.rootView.view);
        if(view&&view.state&&view.state.doc&&typeof view.state.doc.toString==='function')return view.state.doc.toString();
        tile=tile.root||tile.rootView||null;
      }
    }
    return null;
  }
  function monacoText(editor){
    var win=editor.ownerDocument&&editor.ownerDocument.defaultView;
    var api=win&&win.monaco;
    if(!api||!api.editor||typeof api.editor.getEditors!=='function')return null;
    var editors=null;
    try{editors=api.editor.getEditors()}catch(e){}
    if(!editors)return null;
    for(var i=0;i<editors.length;i++){
      var ed=editors[i],dom=null;
      try{dom=ed&&typeof ed.getDomNode==='function'?ed.getDomNode():null}catch(e){}
      if(!dom||!(dom===editor||dom.contains(editor)||editor.contains(dom)))continue;
      var model=null;
      try{model=ed.getModel&&ed.getModel()}catch(e){}
      if(model&&typeof model.getValue==='function')return model.getValue();
      if(typeof ed.getValue==='function')return ed.getValue();
    }
    return null;
  }
  function codeEditorField(el){
    var cm5=el.closest?el.closest('.CodeMirror textarea'):null;
    if(cm5){
      var wrapper=cm5.closest('.CodeMirror');
      if(wrapper&&wrapper.CodeMirror&&typeof wrapper.CodeMirror.getValue==='function'){
        var five=wrapper.CodeMirror.getValue()||'';
        return {kind:'textarea',text:five,length:five.length,secret:false};
      }
    }
    var cm6=el.closest?el.closest('.cm-content'):null;
    if(cm6){
      var editor=cm6.closest('.cm-editor');
      var six=editor?codeView(editor):null;
      if(six!=null)return {kind:'contenteditable',text:six,length:six.length,secret:false};
    }
    var monacoInput=el.closest?el.closest('.monaco-editor .inputarea,.monaco-editor .native-edit-context'):null;
    if(monacoInput){
      var monaco=monacoInput.closest('.monaco-editor');
      var full=monaco?monacoText(monaco):null;
      if(full!=null)return {kind:'contenteditable',text:full,length:full.length,secret:false};
      var lines=monaco&&monaco.querySelector?monaco.querySelector('.view-lines'):null;
      var visible=lines?String(lines.innerText||lines.textContent||'').replace(/\\u00a0/g,' '):'';
      return {kind:'contenteditable',text:visible,length:visible.length,secret:false,partial:true};
    }
    return null;
  }
  var code=codeEditorField(this);
  if(code)return code;
  var root=this.getRootNode&&this.getRootNode(),host=root&&root.host;
  var picker=this.localName==='input'?this:host&&host.localName==='input'?host:null;
  if(picker&&/^(range|color|date|month|week|time|datetime-local)$/.test(picker.type)) return {kind:'input',text:picker.value,length:picker.value.length,secret:false,picker:picker===this?'whole':'part'};
  var f=fieldOf(this);
  if(!f) return null;
  if(f.tagName==='TEXTAREA') return {kind:'textarea',text:f.value,length:f.value.length,secret:false};
  if(f.tagName==='INPUT'){
    var secret=(f.type||'').toLowerCase()==='password';
    return {kind:'input',text:secret?'':f.value,length:f.value.length,secret:secret};
  }
  var text=f.innerText||'';
  // Slate and CodeMirror show the hint of an empty editor inside the editor.
  var hint='[data-slate-placeholder],.cm-placeholder';
  if(f.querySelector(hint)){
    var rest=f.cloneNode(true);
    rest.querySelectorAll(hint).forEach(function(n){n.remove()});
    if(!rest.textContent.replace(/[\\s\\u200B\\uFEFF]/g,'')) text='';
  }
  return {kind:'contenteditable',text:text,length:text.length,secret:false};
}`

/**
 * Selects the whole content of the field: `select()` for an input or
 * textarea, a range over the editing host for a contenteditable. Returns the
 * field kind it selected, or null when `this` is not a text field.
 */
const SELECT_FIELD_FN = `function(){
  ${FIELD_OF_FN}
  var f=fieldOf(this);
  if(!f) return null;
  f.focus();
  if(f.tagName==='INPUT'||f.tagName==='TEXTAREA'){
    try{f.select();}catch(e){}
    return f.tagName==='INPUT'?'input':'textarea';
  }
  var doc=f.ownerDocument;
  var sel=doc.getSelection();
  var range=doc.createRange();
  range.selectNodeContents(f);
  sel.removeAllRanges();
  sel.addRange(range);
  return 'contenteditable';
}`

/** The focused element, through open shadow roots and same-origin frames. */
const FOCUSED_ELEMENT_EXPR = `(function(){
  var el=document.activeElement;
  for(;;){
    if(el&&el.shadowRoot&&el.shadowRoot.activeElement){el=el.shadowRoot.activeElement;continue}
    if(el&&(el.tagName==='IFRAME'||el.tagName==='FRAME')){
      try{var inner=el.contentDocument&&el.contentDocument.activeElement;if(inner){el=inner;continue}}catch(e){}
    }
    return el;
  }
})()`

const PART_OF_EDITOR_FN = `function(){
  ${FIELD_OF_FN}
  var f=fieldOf(this);
  if(!f||f===this) return false;
  function textIn(el){
    var copy=el.cloneNode(true);
    copy.querySelectorAll('[data-slate-placeholder],.cm-placeholder').forEach(function(n){n.remove()});
    return copy.textContent.replace(/[\\s\\u200B\\uFEFF]/g,'');
  }
  // The other cells of its table are lost as well, also when they are empty.
  var cells=f.querySelectorAll('td,th');
  for(var c=0;c<cells.length;c++){
    if(!this.contains(cells[c])&&!cells[c].contains(this)&&cells[c].getClientRects().length) return true;
  }
  var things=f.querySelectorAll('img,video,audio,iframe,table,hr,input,textarea,select');
  for(var i=0;i<things.length;i++){
    var thing=things[i];
    if(this.contains(thing)||thing.contains(this)) continue;
    if(thing.type!=='hidden'&&thing.getClientRects().length) return true;
  }
  return textIn(f)!==textIn(this);
}`

/**
 * Whether the element is one part of a rich-text editor that holds more than
 * it: replacing the editor's content would lose the rest. The only paragraph
 * of an editor, or a field of its own inside one, is no such part.
 */
export async function isPartOfRichTextEditor(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  const value = await callOnElement(session, backendNodeId, PART_OF_EDITOR_FN)
  return value === true
}

/** Selects all of a field's content in the page; null when it is no text field. */
export async function selectFieldContents(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<FieldText['kind'] | null> {
  const kind = await callOnElement(session, backendNodeId, SELECT_FIELD_FN)
  return (kind as FieldText['kind'] | null) ?? null
}

/** What the field holds now; null when the node is not (in) a text field. */
export async function readFieldText(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<FieldText | null> {
  const value = await callOnElement(session, backendNodeId, READ_FIELD_FN)
  return (value as FieldText | null) ?? null
}

/** The page's handle of the focused element, if any. */
export async function focusedElementHandle(
  session: ProtocolApi,
): Promise<string | undefined> {
  const focused = await session.Runtime.evaluate({
    expression: FOCUSED_ELEMENT_EXPR,
  })
  return focused.result?.objectId
}

/** What the focused text field holds; null when focus is not in a text field. */
export async function readFocusedFieldText(
  session: ProtocolApi,
): Promise<FieldText | null> {
  const objectId = await focusedElementHandle(session)
  if (!objectId) return null
  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: READ_FIELD_FN,
    objectId,
    returnByValue: true,
  })
  return (result.result?.value as FieldText | null) ?? null
}

/**
 * True for an `<input>` with nothing in it. A number or date field holding text
 * it cannot read also reports an empty value, but is not empty.
 */
export async function isEmptyInput(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  const empty = await callOnElement(
    session,
    backendNodeId,
    "function(){return this.tagName==='INPUT'&&this.value===''&&!(this.validity&&this.validity.badInput)}",
  )
  return empty === true
}
