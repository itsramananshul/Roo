import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingOnPage } from '../actor'
import { getKeyInfo } from './keyboard'

/**
 * 'filled': the field holds the text. 'went on': all of it was entered, then the
 * page took the field away, as pages do that send a complete code by themselves.
 * 'changed': it does not hold the text. 'no focus': nothing (more) was entered,
 * because the page does not let a field of its own have the keyboard.
 */
export type EnterOutcome = 'filled' | 'went on' | 'changed' | 'no focus'

/**
 * Enters secret text without the keyboard. Keys go to whatever has the focus,
 * and a frame from another site can take that between two of them. This runs in
 * the document of `this`, and `execCommand` only writes into that document. The
 * page gets the events of typing (`execCommand` sends no `beforeinput` itself),
 * and every character has its own turn, because a row of boxes for single digits
 * moves the focus on after each one.
 */
const ENTER_TEXT_FN = `async function(keys,replace,boxes){
  const doc=this.ownerDocument,used=[];
  const read=el=>el.value??el.textContent;
  const isText=el=>!!el&&(el.localName==='input'?/^(text|tel|number|password|search|url|email)$/.test(el.type):el.localName==='textarea'||el.isContentEditable);
  const isBox=el=>isText(el)&&read(el).length<2&&!el.disabled;
  const active=()=>{
    let el=doc.activeElement;
    while(el&&el.shadowRoot&&el.shadowRoot.activeElement) el=el.shadowRoot.activeElement;
    return el;
  };
  let field=isText(this)?this:active();
  if(!isText(field)) return 'no focus';
  boxes=boxes||field.maxLength===1;
  const follow=()=>{const el=active();if(boxes&&el!==field&&isBox(el)) field=el};
  const hasFocus=()=>field.getRootNode().activeElement===field;
  const plain=text=>text.replace(/[\\s-]/g,'');
  const text=plain(keys.map(key=>key.key).join(''));
  const holds=()=>plain(used.map(read).join(''))===text;
  let entered=false;
  for(const key of keys){
    if(used.length){await new Promise(done=>setTimeout(done,20));follow()}
    if(field.maxLength===1&&used.includes(field)&&read(field)){
      const all=[...(field.form||field.getRootNode()).querySelectorAll('input')];
      field=all.slice(all.indexOf(field)+1).find(isBox)||field;
    }
    if(!hasFocus()){field.focus();follow()}
    if(!hasFocus()) return 'no focus';
    if(!used.includes(field)){
      used.push(field);
      if(replace) field.select?field.select():doc.getSelection().selectAllChildren(field);
    }
    const press=(type,more)=>(isText(active())?active():field).dispatchEvent(new KeyboardEvent(type,{...key,...more,bubbles:true,cancelable:true,composed:true}));
    const char=key.key.codePointAt(0);
    const goesIn=()=>(isText(active())?active():field).dispatchEvent(new InputEvent('beforeinput',{data:key.key,inputType:'insertText',bubbles:true,cancelable:true,composed:true}));
    if(press('keydown')&&press('keypress',{keyCode:char,charCode:char})&&goesIn()) doc.execCommand('insertText',false,key.key);
    press('keyup');
    for(let i=0;i<5;i++) await null;
    entered=holds();
    follow();
  }
  const check=async()=>{
    await new Promise(done=>setTimeout(done,50));
    if(used.every(el=>el.isConnected)) return holds()?'filled':'changed';
    return entered?'went on':'changed';
  };
  return entered?check:check();
}`

/**
 * `field` is the page's handle of the field: unlike a node id, it can never
 * stand for something in another document. With `boxes` the text may go on in
 * the next fields, as for a code with one box per digit; a field that takes one
 * character always does.
 */
export async function enterText(
  session: ProtocolApi,
  field: string,
  text: string,
  { replace = true, boxes = false } = {},
): Promise<EnterOutcome> {
  const keys = Array.from(text, (key) => {
    const { code, keyCode, shift = false } = getKeyInfo(key)
    return { key, code, keyCode: keyCode ?? 0, shiftKey: shift }
  })
  const typed = await actingOnPage(() =>
    session.Runtime.callFunctionOn({
      functionDeclaration: ENTER_TEXT_FN,
      objectId: field,
      arguments: [{ value: keys }, { value: replace }, { value: boxes }],
      awaitPromise: true,
    }),
  )
  if (typed.exceptionDetails) throw new Error('the page broke off the filling.')
  if (!typed.result.objectId) return typed.result.value as EnterOutcome
  // The field held all of the text. Without an answer the page has left since.
  const checked = await session.Runtime.callFunctionOn({
    functionDeclaration: 'function(){return this()}',
    objectId: typed.result.objectId,
    awaitPromise: true,
    returnByValue: true,
  }).catch(() => undefined)
  return (checked?.result.value as EnterOutcome | undefined) ?? 'went on'
}
