import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { ensureInputFocus } from './focus'
import { callOnElement } from './geometry'

/**
 * Where keys meant for an element will go:
 *
 *   'element'  to the element: it has the keyboard, or had it given now
 *   'widget'   to the focused widget it belongs to: a list keeps the keyboard and
 *              marks its option, a grid its row, a combobox the suggestion
 *   'active'   to whatever has focus, because the element cannot take it
 */
export type KeysTarget = 'element' | 'widget' | 'active'

/**
 * Gives `this` the keyboard. Returns 'held' (it has it), 'kept' (the widget
 * around it keeps it), 'moved' (the page passed it on, as a search box opened by
 * its button does), 'refused' (the page took it back), 'disabled' or 'none' (not
 * focusable).
 */
const TAKE_KEYS_FN = `function(){
  var el=this,doc=el.ownerDocument,root=el.getRootNode(),active=root.activeElement;
  if(active===doc.body||active===doc.documentElement) active=null;
  if(/^(input|textarea)$/.test(el.localName)&&el.matches(':disabled')) return 'disabled';
  var holds=function(){
    var now=root.activeElement;
    return !!now&&(now===el||el.contains(now));
  };
  if(holds()){
    // The document of a frame remembers its field while the keyboard is elsewhere.
    if(!doc.hasFocus()) active.focus();
    return 'held';
  }
  var roleOf=function(n){return (n.getAttribute('role')||'').toLowerCase()};
  var byIds=function(attr){
    return (active.getAttribute(attr)||'').split(/\\s+/).map(function(id){return id&&root.getElementById?root.getElementById(id):null}).filter(Boolean);
  };
  var item=/^(option|row|gridcell|treeitem)$/.test(roleOf(el))||/^(option|tr|td)$/.test(el.localName);
  var own=el.matches('a[href],button,input,select,textarea,summary')||(el.isContentEditable&&!(el.parentElement&&el.parentElement.isContentEditable));
  if(active&&(item||!own)){
    var widget=/^(listbox|grid|treegrid|tree|combobox)$/.test(roleOf(active))||active.localName==='select'||active.isContentEditable;
    if(widget&&active.contains(el)) return 'kept';
    if(byIds('aria-activedescendant').some(function(n){return n===el||n.contains(el)||el.contains(n)})) return 'kept';
    if(item&&byIds('aria-controls').concat(byIds('aria-owns')).some(function(n){return n.contains(el)})) return 'kept';
    if(roleOf(el)==='option'&&(/^(input|textarea)$/.test(active.localName)||roleOf(active)==='combobox'||active.hasAttribute('aria-haspopup'))) return 'kept';
  }
  var got=false,note=function(){got=true};
  el.addEventListener('focus',note,true);
  el.focus();
  el.removeEventListener('focus',note,true);
  if(holds()){
    // A field that never had the keyboard starts in front of its text.
    if(el.isContentEditable){
      var sel=doc.getSelection();
      sel.selectAllChildren(el);sel.collapseToEnd();
    }else{
      try{if(el.value&&el.selectionEnd===0) el.setSelectionRange(el.value.length,el.value.length)}catch(e){}
    }
    return 'held';
  }
  var now=root.activeElement;
  if(now&&now!==active&&now!==doc.body&&now!==doc.documentElement) return 'moved';
  return got?'refused':'none';
}`

/**
 * Points the keyboard at an element before typing or pressing a key there. One
 * that already has it is left alone, so its caret stays where it is. Throws when
 * the keys would land in the wrong place.
 */
export async function takeKeys(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<KeysTarget> {
  // Without it the page hears of the new focus only with the first key.
  await ensureInputFocus(session)
  const result = await callOnElement(session, backendNodeId, TAKE_KEYS_FN)
  if (result === 'refused') {
    throw new Error(
      'the page does not let the keyboard into this element, so nothing was sent. Use the dialog that is open on top, or close it first.',
    )
  }
  if (result === 'disabled') {
    throw new Error('this field is disabled, so nothing was sent.')
  }
  if (result === 'held' || result === 'moved') return 'element'
  return result === 'kept' ? 'widget' : 'active'
}
