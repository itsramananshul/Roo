/**
 * Which row a step is meant for. In a list, every "Delete" has the same role
 * and name, and a selector that counts elements finds whatever row sits at that
 * place today. So a step on an element without an attribute of its own keeps
 * the text of its row (table row, list item, card), and replay compares it.
 *
 * The code below runs in the page. What a row says leaves out everything a
 * person types into (inputs, text areas, editors), so no typed text is stored.
 * ES5 on purpose: it runs in whatever page the agent is on.
 */

/** Stored text of one row; a longer one is cut and ends in a hash of it all. */
export const MAX_ROW_CHARS = 300
/** Same-looking targets checked when a row is looked for elsewhere. */
export const MAX_ROW_TARGETS = 50

export const ROW_LIB = `
  function rowUp(n){return n.parentElement||(n.parentNode&&n.parentNode.host)||null}
  function rowNorm(s){return String(s==null?'':s).replace(/\\s+/g,' ').trim()}
  function rowAttr(n,a){return (n&&n.getAttribute&&n.getAttribute(a))||''}
  function rowTyped(n){
    var e=n.getAttribute&&n.getAttribute('contenteditable');
    return /^(script|style|template|noscript|input|textarea|select)$/.test(n.localName||'')||(e!=null&&e.toLowerCase()!=='false')||/^(textbox|searchbox)$/i.test(rowAttr(n,'role'));
  }
  // All text of a block, hidden text included: what shows can depend on the mouse.
  // Null for one that is far too large to be a row.
  function rowSays(block,seen){
    if(seen&&seen.has(block))return seen.get(block);
    var out=[],left=20000,nodes=4000;
    function walk(x){
      if(rowTyped(x))return;
      for(var c=x.firstChild;c&&left>0&&nodes>0;c=c.nextSibling){
        nodes--;
        var s='';
        if(c.nodeType===3)s=rowNorm(c.nodeValue);
        else if(c.nodeType===1){
          if(c.localName==='img'||rowAttr(c,'role')==='img')s=rowNorm(rowAttr(c,'alt')||rowAttr(c,'aria-label'));
          walk(c);
        }
        if(s){out.push(s);left-=s.length}
      }
    }
    walk(block);
    var text=left>0&&nodes>0?out.join(' '):null;
    if(text&&text.length>${MAX_ROW_CHARS}){
      var h=2166136261;
      for(var i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,16777619)}
      text=text.slice(0,${MAX_ROW_CHARS - 10})+' #'+('0000000'+(h>>>0).toString(16)).slice(-8);
    }
    if(seen)seen.set(block,text);
    return text;
  }
  function rowAlike(a,b){
    if(!a||!b||a.localName!==b.localName)return false;
    var x=rowNorm(rowAttr(a,'class')).split(' '),y=rowNorm(rowAttr(b,'class')).split(' ');
    // "row1" and "row2" are the same class with a number that counts.
    var bare=function(c){return c.replace(/\\d+/g,'')};
    if(x[0]&&y[0]){y=y.map(bare);return x.some(function(c){c=bare(c);return !!c&&y.indexOf(c)>=0})}
    var p=rowUp(a);
    return p===rowUp(b)&&!!p&&(p.localName!=='body'||(!x[0]&&!y[0]));
  }
  // A field or picture whose content is not in the text of its row.
  function rowUnsaid(block,el){
    var all=block.querySelectorAll('input,textarea,select,img,[contenteditable]');
    for(var i=0;i<all.length;i++){
      var x=all[i];
      if(el.contains(x)||/^(hidden|checkbox|radio|button|submit|reset|image)$/i.test(rowAttr(x,'type')))continue;
      if(x.localName!=='img'||!rowNorm(rowAttr(x,'alt')||rowAttr(x,'aria-label')))return true;
    }
    return false;
  }
  // The row, list item or card el is in, or null. First the largest block with
  // only this one of several same-named controls, when another one's block looks
  // like it; then a table row or list item that says more than the control
  // itself (an item of an action menu does not); for a box without a role or a
  // name of its own, the nearest block with a sibling like it.
  function rowOf(el,seen){
    var doc=el.ownerDocument||document,root=el.getRootNode?el.getRootNode():doc;
    if(!root||!root.querySelectorAll)root=doc;
    var own=rowSays(el,seen),raw=el.textContent||'',same=[el],n,k;
    function key(x){return ['aria-label','title','type','role','alt'].map(function(a){return rowAttr(x,a)}).join('|')}
    var mineKey=key(el),all=root.querySelectorAll(el.localName);
    for(k=0;k<all.length&&k<5000&&same.length<300;k++){
      var o=all[k];
      if(o!==el&&o.childElementCount===el.childElementCount&&key(o)===mineKey&&(o.textContent||'')===raw)same.push(o);
    }
    if(same.length>1){
      var holds=new Map();
      for(k=0;k<same.length;k++)for(n=same[k];n;n=rowUp(n))holds.set(n,(holds.get(n)||0)+1);
      var thing=function(c){
        for(n=c;n;n=p){var p=rowUp(n);if(!p)return null;if(holds.get(p)>1)return n}
        return null;
      };
      var mine=thing(el),said=mine&&rowSays(mine,seen);
      if(said&&(said!==own||rowUnsaid(mine,el)))for(k=1;k<same.length;k++)if(rowAlike(mine,thing(same[k]))){
        if(seen)seen.blank=said===own;
        return mine;
      }
    }
    for(n=el;n&&n!==doc.body;n=rowUp(n)){
      if(!/^(tr|li|article)$/.test(n.localName)&&!/^(row|listitem|article)$/.test(rowAttr(n,'role')))continue;
      if(n.querySelector('table'))break;
      var text=rowSays(n,seen);
      if(text&&text!==own)return n;
    }
    if(!/^(a|button|input|select|textarea|summary|option|label)$/.test(el.localName)&&!rowAttr(el,'role')){
      for(n=el;n&&n!==doc.body&&rowUp(n)&&rowUp(n)!==doc.body;n=rowUp(n)){
        var kids=rowUp(n).children;
        if(!rowSays(n,seen))continue;
        for(k=0;kids&&k<kids.length;k++)if(kids[k]!==n&&rowAlike(n,kids[k]))return n;
      }
    }
    return null;
  }
  // Whether an address names one thing: it has a long number or key in it, and
  // no short number, which may just count the rows ("?row=3", "item-2").
  function rowNamed(href){
    var parts=href.split(/[^a-z0-9]+/i);
    return !parts.some(function(p){return /^[a-z]*\\d{1,3}$/i.test(p)})&&
      parts.some(function(p){return /\\d{4}/.test(p)||(p.length>=8&&/\\d/.test(p))});
  }
  // How well a selector says which row it is, whatever else moves: 'id' for an
  // id (of the element or inside its row) or an address that names one thing,
  // 'attribute' for another address or attribute, '' for a place. A number may
  // just count the rows. An id inside a shadow root names one thing only when
  // every host around it has an id of its own: cards that repeat have the same
  // ids inside, and only the place of the host tells them apart.
  function rowPinned(css,row,el){
    if(!css)return '';
    if(css.indexOf('[')>0){
      if(/^a\\[href="(?!#|javascript:)/i.test(css))return rowNamed(css.slice(8,-2))?'id':'attribute';
      return /\\d/.test(css)?'':'attribute';
    }
    var id=/^#[^ ]+/.exec(css);
    if(!id||/\\d/.test(id[0]))return '';
    try{
      var root=el.getRootNode?el.getRootNode():null;
      if(!root||!root.querySelector)root=el.ownerDocument||document;
      for(var host=root.host;host;host=host.getRootNode().host){
        if(!/^[a-z_-]+$/i.test(host.id)||host.getRootNode().querySelectorAll('#'+host.id).length!==1)return '';
      }
      var at=root.querySelector(id[0]);return at&&row.contains(at)?'id':'';
    }catch(e){return ''}
  }
  // The outermost block around el that says exactly the wanted text.
  function rowSaying(el,wanted,seen){
    var found=null;
    for(var n=el,d=0;n&&d<25;n=rowUp(n),d++){
      var text=rowSays(n,seen);
      if(text===null)break;
      if(text===wanted)found=n;
      else if(found)break;
    }
    return found;
  }
`

/** What replay finds out about the row of an element it is about to use. */
export interface LiveRow {
  /** The element is in a block that says exactly the recorded text. */
  same: boolean
  /** Text of the row the element is in now; missing when it is in none. */
  text?: string
  /** The row says no more than the element: only a field or picture differs. */
  blank?: boolean
  /** What the selector goes by; see rowPinned. */
  pinned?: 'id' | 'attribute'
}

/** Runs on the element: `(css that found it, recorded row text)` -> LiveRow. */
export const LIVE_ROW_FN = `function(css,wanted){
  ${ROW_LIB}
  var seen=new Map(),row=rowOf(this,seen),fits=false;
  try{fits=!!css&&this.matches(css)}catch(e){}
  return {same:!!wanted&&!!rowSaying(this,wanted,seen),
    text:row?rowSays(row,seen):undefined,
    blank:seen.blank||undefined,
    pinned:row&&fits?rowPinned(css,row,this)||undefined:undefined};
}`

/**
 * Elements of `tag` with the visible `text` in rows that say `wanted`. The
 * array's `rows` property numbers the row of each one ("0,0,1").
 */
export function rowTargetsExpression(
  wanted: string,
  tag?: string,
  text?: string,
  root = 'document',
): string {
  return `(function(){${ROW_LIB}
    var root=${root};if(!root)return [];
    var wanted=${JSON.stringify(wanted)},text=${JSON.stringify(text ?? '')},seen=new Map(),out=[],rows=[],at=[];
    var all=root.querySelectorAll(${JSON.stringify(tag || '*')});
    for(var i=0;i<all.length&&out.length<${MAX_ROW_TARGETS};i++){
      var row=rowSaying(all[i],wanted,seen);if(!row)continue;
      if(text&&rowNorm(all[i].innerText||all[i].textContent).slice(0,text.length)!==text)continue;
      if(rows.indexOf(row)<0)rows.push(row);
      out.push(all[i]);at.push(rows.indexOf(row));
    }
    out.rows=at.join(',');return out})()`
}

/** The row's text for a person: without the control's own name, shortened. */
export function rowLabel(row: string | undefined, control: string): string {
  let text = (row ?? '').replace(/\s+/g, ' ').trim()
  const own = control.replace(/\s+/g, ' ').trim()
  const at = own ? text.lastIndexOf(own) : -1
  if (at >= 0) {
    text = `${text.slice(0, at)}${text.slice(at + own.length)}`
      .replace(/\s+/g, ' ')
      .trim()
  }
  return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text
}
