import { documentPoint } from '@roo/browser-core/core/input/geometry'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  type ActionLedger,
  type ActionLedgerEntry,
  ActionNotesLostError,
  type ActionPlace,
  type ShownThing,
} from './action-ledger'
import {
  errorResult,
  type ToolContext,
  type ToolResult,
  throwIfAborted,
} from './framework'
import { pageUiOf } from './page-ui-notes'

/**
 * Recognises `act` calls that commit something on a site (place an order, pay,
 * send, post, book, delete...) and keys them, so the action ledger
 * (action-ledger.ts) can refuse a retried one that this task already started.
 *
 * One page call reads the target: the clickable ancestor of a clicked element,
 * or the form a key press would submit. It returns the control's label and a
 * fingerprint of what the action would submit (the visible field values of the
 * enclosing form, else dialog, else the page path). The label decides whether
 * this is a commit action at all (commitLabel below); the key is
 *
 *   origin | normalized label | fingerprint
 *
 * so sending two different emails are two keys, and retrying one is the same
 * key. A "Delete", "Reply" or "Confirm" with only the page path to go by also
 * notes the things around it (ActionPlace), so the next card is not taken for a
 * repeat of the last one. Classification is best effort: anything that fails or takes too long
 * counts as "not a commit action" and the act runs as it always did.
 */

/**
 * Labels that commit. A label commits when, normalized, it holds one of these
 * as whole words ("books", "posts", "paypal" do not). Deliberately absent:
 * checkout, add to cart, next, continue, apply, search, sign in, log in.
 */
const COMMIT_PHRASES = [
  'place order',
  'place your order',
  'buy',
  'buy now',
  'purchase',
  'pay',
  'pay now',
  'complete purchase',
  'complete order',
  'complete booking',
  'complete reservation',
  'complete payment',
  'confirm',
  'submit',
  'send',
  'post',
  'publish',
  'tweet',
  'reply',
  'book',
  'book now',
  'request to book',
  'reserve',
  'donate',
  'transfer',
  'send money',
  'delete',
  'remove',
  'subscribe',
  'unsubscribe',
  'sign up',
  'register',
  'create account',
  'order',
  'order now',
  'place bid',
  'place order',
  'schedule send',
  'enviar',
  'enviar ahora',
  'comprar',
  'comprar ahora',
  'pagar',
  'pagar ahora',
  'pedir',
  'realizar pedido',
  'hacer pedido',
  'reservar',
  'reservar ahora',
  'donar',
  'transferir',
  'eliminar',
  'borrar',
  'suscribirse',
  'suscribir',
  'registrarse',
  'registrar',
  'crear cuenta',
  'publicar',
  'responder',
  'confirmar',
  'completar compra',
  'completar pedido',
  'completar reserva',
  'senden',
  'absenden',
  'kaufen',
  'jetzt kaufen',
  'bezahlen',
  'jetzt bezahlen',
  'zahlen',
  'bestellen',
  'jetzt bestellen',
  'zahlungspflichtig bestellen',
  'buchen',
  'jetzt buchen',
  'reservieren',
  'spenden',
  'überweisen',
  'löschen',
  'entfernen',
  'abonnieren',
  'abbestellen',
  'registrieren',
  'konto erstellen',
  'veröffentlichen',
  'antworten',
  'bestätigen',
  'envoyer',
  'acheter',
  'acheter maintenant',
  'payer',
  'payer maintenant',
  'commander',
  'passer commande',
  'valider la commande',
  'réserver',
  'réserver maintenant',
  'faire un don',
  'transférer',
  'supprimer',
  'effacer',
  "s'abonner",
  'se désabonner',
  "s'inscrire",
  'inscrire',
  'créer un compte',
  'publier',
  'répondre',
  'confirmer',
  'terminer la commande',
  'отправить',
  'отправить сообщение',
  'отправить деньги',
  'купить',
  'купить сейчас',
  'оплатить',
  'оплатить сейчас',
  'заказать',
  'оформить заказ',
  'забронировать',
  'записаться',
  'удалить',
  'отписаться',
  'подписаться',
  'зарегистрироваться',
  'создать аккаунт',
  'опубликовать',
  'ответить',
  'подтвердить',
  'пожертвовать',
  'перевести',
  'إرسال',
  'ارسال',
  'شراء',
  'اشتر',
  'اشتري',
  'دفع',
  'ادفع',
  'طلب',
  'اطلب',
  'حجز',
  'احجز',
  'حذف',
  'احذف',
  'إزالة',
  'ازالة',
  'إنشاء حساب',
  'انشاء حساب',
  'تسجيل حساب',
  'تسجيل جديد',
  'نشر',
  'رد',
  'تأكيد',
  'تبرع',
  'تحويل',
  'إلغاء الاشتراك',
  'enviar agora',
  'comprar agora',
  'pagar agora',
  'finalizar pedido',
  'concluir pedido',
  'excluir',
  'apagar',
  'assinar',
  'inscrever se',
  'cadastrar',
  'criar conta',
  'responder',
  'inviare',
  'acquistare',
  'compra ora',
  'pagare',
  'ordinare',
  'prenotare',
  'eliminare',
  'annulla iscrizione',
  'iscriviti',
  'registrati',
  'crea account',
  'conferma',
] as const

/** Languages without word spaces: the command can sit beside other letters. */
const CJK_COMMIT_PHRASES = [
  '送信',
  '購入',
  '買う',
  '支払う',
  '支払い',
  '注文',
  '予約',
  '削除',
  '登録',
  '投稿',
  '返信',
  '確認',
  '申し込む',
  '応募',
  '寄付',
  '振込',
  '发送',
  '购买',
  '立即购买',
  '马上购买',
  '付款',
  '支付',
  '下单',
  '预订',
  '预约',
  '删除',
  '移除',
  '订阅',
  '退订',
  '注册',
  '创建账户',
  '创建帐号',
  '发布',
  '发表',
  '回复',
  '确认',
  '捐款',
  '捐赠',
  '转账',
  '提交',
] as const

/**
 * Which labels get which extra fingerprint scoping, in English and the other
 * languages COMMIT_PHRASES knows. Keeping them in step is what tells two
 * messages apart outside a form and two products or delete buttons apart.
 */
const SEND_SCOPE = [
  'send',
  'post',
  'publish',
  'tweet',
  'reply',
  'submit',
  'schedule send',
  'enviar',
  'enviar ahora',
  'publicar',
  'responder',
  'senden',
  'absenden',
  'veröffentlichen',
  'antworten',
  'envoyer',
  'publier',
  'répondre',
  'отправить',
  'опубликовать',
  'ответить',
  'إرسال',
  'ارسال',
  'نشر',
  'رد',
  'enviar agora',
  'inviare',
] as const
const PRODUCT_SCOPE = [
  'buy',
  'buy now',
  'purchase',
  'complete purchase',
  'order',
  'order now',
  'complete order',
  'book',
  'book now',
  'request to book',
  'complete booking',
  'reserve',
  'complete reservation',
  'register',
  'sign up',
  'create account',
  'subscribe',
  'comprar',
  'comprar ahora',
  'pedir',
  'realizar pedido',
  'hacer pedido',
  'reservar',
  'reservar ahora',
  'registrarse',
  'registrar',
  'crear cuenta',
  'suscribirse',
  'suscribir',
  'kaufen',
  'jetzt kaufen',
  'bestellen',
  'jetzt bestellen',
  'zahlungspflichtig bestellen',
  'buchen',
  'jetzt buchen',
  'reservieren',
  'registrieren',
  'konto erstellen',
  'abonnieren',
  'acheter',
  'acheter maintenant',
  'commander',
  'passer commande',
  'valider la commande',
  'réserver',
  'réserver maintenant',
  "s'inscrire",
  'inscrire',
  'créer un compte',
  "s'abonner",
  'купить',
  'купить сейчас',
  'заказать',
  'оформить заказ',
  'забронировать',
  'записаться',
  'зарегистрироваться',
  'создать аккаунт',
  'подписаться',
  'شراء',
  'اشتر',
  'اشتري',
  'طلب',
  'اطلب',
  'حجز',
  'احجز',
  'إنشاء حساب',
  'انشاء حساب',
  'تسجيل حساب',
  'تسجيل جديد',
  'comprar agora',
  'finalizar pedido',
  'concluir pedido',
  'assinar',
  'inscrever se',
  'cadastrar',
  'criar conta',
  'acquistare',
  'compra ora',
  'ordinare',
  'prenotare',
  'iscriviti',
  'registrati',
  'crea account',
] as const
const DELETE_SCOPE = [
  'delete',
  'remove',
  'eliminar',
  'borrar',
  'löschen',
  'entfernen',
  'supprimer',
  'effacer',
  'удалить',
  'حذف',
  'احذف',
  'إزالة',
  'ازالة',
  'excluir',
  'apagar',
  'eliminare',
] as const
const REPLY_SCOPE = [
  'reply',
  'responder',
  'antworten',
  'répondre',
  'ответить',
  'رد',
  'responder',
] as const
const CONFIRM_SCOPE = [
  'confirm',
  'confirmar',
  'bestätigen',
  'confirmer',
  'подтвердить',
  'تأكيد',
  'conferma',
] as const

const CJK_SEND_SCOPE = [
  '送信',
  '投稿',
  '返信',
  '发送',
  '发布',
  '发表',
  '回复',
] as const
const CJK_PRODUCT_SCOPE = [
  '購入',
  '買う',
  '注文',
  '予約',
  '申し込む',
  '応募',
  '购买',
  '立即购买',
  '马上购买',
  '下单',
  '预订',
  '预约',
  '注册',
  '创建账户',
  '创建帐号',
  '订阅',
] as const
const CJK_DELETE_SCOPE = ['削除', '删除', '移除'] as const
const CJK_REPLY_SCOPE = ['返信', '回复'] as const
const CJK_CONFIRM_SCOPE = ['確認', '确认'] as const

function escapeScopeWord(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function scopePattern(
  words: readonly string[],
  parts: readonly string[] = [],
): string {
  const unique = [...new Set(words)].sort((a, b) => b.length - a.length)
  const wordSource = unique.length
    ? `(?:^|[^\\p{L}\\p{N}\\p{M}])(?:${unique.map(escapeScopeWord).join('|')})(?![\\p{L}\\p{N}\\p{M}])`
    : ''
  const partSource = parts.length
    ? `(?:${[...new Set(parts)].map(escapeScopeWord).join('|')})`
    : ''
  return [wordSource, partSource].filter(Boolean).join('|')
}

function scopeExactPattern(
  words: readonly string[],
  parts: readonly string[] = [],
): string {
  const all = [...new Set([...words, ...parts])]
    .sort((a, b) => b.length - a.length)
    .map(escapeScopeWord)
    .join('|')
  return `^(?:${all})$`
}

const SEND_SCOPE_PATTERN = scopePattern(SEND_SCOPE, CJK_SEND_SCOPE)
const PRODUCT_SCOPE_PATTERN = scopePattern(PRODUCT_SCOPE, CJK_PRODUCT_SCOPE)
const DELETE_SCOPE_PATTERN = scopePattern(DELETE_SCOPE, CJK_DELETE_SCOPE)
const REPLY_SCOPE_PATTERN = scopePattern(REPLY_SCOPE, CJK_REPLY_SCOPE)
const CONFIRM_SCOPE_PATTERN = scopeExactPattern(
  CONFIRM_SCOPE,
  CJK_CONFIRM_SCOPE,
)

/** Longer labels are prose (a link sentence), not a command button, unless they carry a price or detail. */
export const MAX_COMMIT_LABEL_CHARS = 48

const COMMIT_LABEL_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}\\p{M}])(?:${[...COMMIT_PHRASES]
    .sort((a, b) => b.length - a.length)
    .join('|')})(?![\\p{L}\\p{N}\\p{M}])`,
  'u',
)

/**
 * Lowercased, NFKC, hyphens as spaces ("Sign-up"), single-spaced, without
 * leading/trailing symbols ("→ Send ›").
 */
export function normalizeCommitLabel(label: string): string {
  return label
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[-_\u2010-\u2015]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
}

/** The normalized label when `label` names a commit action, else undefined. */
export function commitLabel(label: string): string | undefined {
  const normalized = normalizeCommitLabel(label)
  if (!normalized) return
  if (
    normalized.length > MAX_COMMIT_LABEL_CHARS &&
    !/[:;]|\p{Sc}|\d/u.test(normalized)
  ) {
    return
  }
  if (
    CJK_COMMIT_PHRASES.some((phrase) => normalized.includes(phrase)) ||
    COMMIT_LABEL_RE.test(normalized)
  ) {
    return normalized
  }
  return undefined
}

/**
 * Keys that submit the focused form: Enter, Control+Enter, Meta+Enter (and
 * their aliases). Shift+Enter and anything else never commit.
 */
export function submitKey(key: string): 'plain' | 'modified' | undefined {
  const parts = key
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  const main = parts.pop()
  if (main !== 'enter' && main !== 'return') return
  if (parts.length === 0) return 'plain'
  const modifiers = new Set(['control', 'ctrl', 'meta', 'cmd', 'command'])
  if (parts.length === 1 && modifiers.has(parts[0] as string)) return 'modified'
  return
}

/** What the page probe reports; null when the target is no candidate. */
interface ProbeResult {
  label: string
  fingerprint: string
  origin: string
  place?: Omit<ActionPlace, 'group'>
  removes?: ActionLedgerEntry['removes']
}

/**
 * Runs on the target element (`this`; a text node is lifted to its parent).
 * mode 'click': walks up to the clickable ancestor (button, link, menuitem,
 * submit/button input) and reads its label. mode 'press' / 'press-plain':
 * `this` is the focused element; a focused button or link counts as its own
 * click, otherwise the enclosing form's submit button is the label ("Submit
 * form" when it has none). A plain Enter in a textarea or editor inserts a
 * line, and search forms are browsing, so those return null.
 * The fingerprint hashes (FNV-1a, two seeds) the visible values of the
 * form/dialog around the control, skipping password and hidden inputs (a
 * CSRF token changes on every load). Outside any form or dialog it is the
 * page path plus the text of the list row or card holding the control, so
 * "Delete" on two different rows of one inbox are two actions. For a button
 * that sends or posts, what is typed on the page counts too: the message box is
 * often in no form. Without a row either, `place` says what is around a button
 * that acts on one of many things. Another "Confirm" counts as such only if
 * its block looks like this one's (same tag and class, also one level up) and
 * says something else; any other Delete or Reply block does. A "Delete" for ticked rows acts on those; the unticked rows
 * are the other things. Buttons that order or pay never get a place: a page can
 * show the same order's button twice. A button that buys one product also counts
 * which one the page names; other numbers there can change for the same order.
 * A "Delete" in a form or dialog also counts what it is about: without fields
 * to see, every "Delete this?" dialog and every small form in a list is alike.
 * A lone "Delete" or "Reply" above an open mail also notes what is open, so the
 * same button above the next mail is not a repeat; never one about money.
 * "Yes, delete it" can look the same for every mail: `removes` lets the ledger
 * see that another delete opened the box again.
 * ES5 on purpose: it runs in whatever page the agent is on.
 */
export const COMMIT_PROBE_FN = `function(mode,typedValue){
  var target=this;
  var MAX_FIELDS=200,MAX_VALUE=2000,MAX_DEPTH=10;
  var SEND_RE=new RegExp(${JSON.stringify(SEND_SCOPE_PATTERN)},'u'),PRODUCT_RE=new RegExp(${JSON.stringify(PRODUCT_SCOPE_PATTERN)},'u'),DELETE_RE=new RegExp(${JSON.stringify(DELETE_SCOPE_PATTERN)},'u'),REPLY_RE=new RegExp(${JSON.stringify(REPLY_SCOPE_PATTERN)},'u'),CONFIRM_RE=new RegExp(${JSON.stringify(CONFIRM_SCOPE_PATTERN)},'u');
  var MONEY_RE=/money|pay|order|purchase|transfer|booking/;
  function norm(s){return String(s==null?'':s).replace(/\\s+/g,' ').trim()}
  function key(s){return norm(s).toLowerCase().replace(/\\u2019/g,"'").replace(/[-_\\u2010-\\u2015]+/g,' ').replace(/^[^\\p{L}\\p{N}]+|[^\\p{L}\\p{N}]+$/gu,'')}
  function attr(n,a){return (n&&n.getAttribute&&n.getAttribute(a))||''}
  function tag(n){return String((n&&(n.localName||n.tagName))||'').toLowerCase()}
  function parent(n){return n.parentElement||(n.parentNode&&n.parentNode.host)||null}
  function textOf(n){return norm(typeof n.innerText==='string'?n.innerText:n.textContent)}
  function editable(n){
    for(var c=n;c&&c.nodeType===1;c=c.parentElement){
      var v=c.getAttribute&&c.getAttribute('contenteditable');
      if(v!=null)return v.toLowerCase()!=='false';
    }
    return false;
  }
  function clickable(n){
    var t=tag(n),role=attr(n,'role').toLowerCase(),type=attr(n,'type').toLowerCase();
    if(t==='button')return true;
    if(t==='a'&&n.hasAttribute&&n.hasAttribute('href'))return true;
    if(t==='input')return type==='submit'||type==='button'||type==='image';
    return role==='button'||role==='link'||role==='menuitem';
  }
  // A link to another page is a plain GET: following it twice changes
  // nothing. Only script links (href "#" or javascript:) and link-styled
  // buttons can submit something.
  function navigates(n){
    if(tag(n)!=='a'||attr(n,'role').toLowerCase()==='button')return false;
    var h=norm(attr(n,'href')).toLowerCase();
    return h!==''&&h.charAt(0)!=='#'&&h.indexOf('javascript:')!==0;
  }
  function labelOf(n){
    var aria=norm(attr(n,'aria-label'));
    if(aria)return aria;
    var by=attr(n,'aria-labelledby'),doc=n.ownerDocument;
    if(by&&doc){
      var parts=[],ids=by.split(/\\s+/);
      for(var i=0;i<ids.length;i++){var r=ids[i]&&doc.getElementById(ids[i]);if(r)parts.push(textOf(r))}
      var joined=norm(parts.join(' '));
      if(joined)return joined;
    }
    if(tag(n)==='input'){
      var type=attr(n,'type').toLowerCase();
      var value=norm(n.value!=null?n.value:attr(n,'value'));
      if(value)return value;
      if(type==='image')return norm(attr(n,'alt'))||'Submit';
      return type==='submit'?'Submit':'';
    }
    var say=textOf(n);
    if(!say&&n.querySelectorAll){
      var pics=n.querySelectorAll('img[alt],svg title,[role="img"][aria-label]'),parts=[];
      for(var j=0;j<pics.length&&j<20;j++){
        var pic=pics[j],w=tag(pic)==='img'?attr(pic,'alt'):(tag(pic)==='title'?textOf(pic):attr(pic,'aria-label'));
        w=norm(w);
        if(w)parts.push(w);
      }
      say=norm(parts.join(' '));
    }
    return say||norm(attr(n,'title'));
  }
  function visible(n){
    try{
      if(typeof n.getClientRects==='function'&&n.getClientRects().length===0)return false;
      var cs=typeof getComputedStyle==='function'?getComputedStyle(n):null;
      if(cs&&(cs.display==='none'||cs.visibility==='hidden'))return false;
    }catch(e){}
    return true;
  }
  function formOf(n){
    var f=n.form;
    if(f&&tag(f)==='form')return f;
    return n.closest?n.closest('form'):null;
  }
  function scopeOf(n){
    return formOf(n)||(n.closest?n.closest('[role="dialog"],[role="alertdialog"],dialog'):null);
  }
  // Edits to password and file fields since the page loaded, kept in page
  // storage so a reload does not look like a different form. Never the value
  // of a password.
  function edits(doc){
    var st=doc.__rooEditState;
    if(st)return st;
    st={count:0};
    try{
      var store=typeof window!=='undefined'&&window.sessionStorage;
      if(store){st.store=store;var saved=store.getItem('__roo_commit_edits');if(saved)st.count=parseInt(saved,10)||0}
    }catch(e){}
    function bump(ev){
      var t=ev&&ev.target;
      if(!t||!t.tagName)return;
      var ty=attr(t,'type').toLowerCase();
      if(tag(t)!=='input'||(ty!=='password'&&ty!=='file'))return;
      st.count++;
      try{if(st.store)st.store.setItem('__roo_commit_edits',String(st.count))}catch(e){}
    }
    try{
      doc.addEventListener('input',bump,true);
      doc.addEventListener('change',bump,true);
      doc.__rooEditState=st;
    }catch(e){}
    return st;
  }
  function values(scope,typed){
    var out=[],list=scope.querySelectorAll('input,textarea,select,[contenteditable]');
    for(var i=0;i<list.length&&out.length<MAX_FIELDS;i++){
      var f=list[i],t=tag(f),type=attr(f,'type').toLowerCase(),v;
      if(t==='input'&&/^(hidden|submit|button|image|reset)$/.test(type))continue;
      if(!visible(f))continue;
      if(t==='input'&&type==='password'){
        out.push('password-edits:'+edits(f.ownerDocument||scope.ownerDocument).count);
        continue;
      }
      if(t==='input'&&type==='file'){
        var files=f.files||[],names=[];
        for(var j=0;j<files.length&&j<20;j++)names.push(norm(files[j].name)+':'+(files[j].size||0));
        out.push('file:'+names.join(','));
        continue;
      }
      if(typed&&(/^(checkbox|radio|search)$/.test(type)||t==='select'||f.readOnly||f.disabled||
        attr(f,'role').toLowerCase()==='searchbox'||f.closest('[role="search"]')))continue;
      if(t==='input'&&(type==='checkbox'||type==='radio')){
        if(!f.checked)continue;
        v=attr(f,'value')||'on';
      }else if(t==='input'||t==='textarea'||t==='select'){
        v=f===target&&typedValue!=null?typedValue:f.value;
      }else{
        if(!editable(f))continue;
        var p=f.parentElement;
        if(p&&editable(p))continue;
        v=typeof f.innerText==='string'?f.innerText:f.textContent;
      }
      out.push(norm(v).slice(0,MAX_VALUE));
    }
    return out.join('\\n');
  }
  function fnv(s,h){
    for(var i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}
    return ('0000000'+(h>>>0).toString(16)).slice(-8);
  }
  // What a block says, without its buttons: those change while one is used.
  function says(block){
    var out=[],left=1500,nodes=4000;
    (function walk(x){
      for(var c=x.firstChild;c&&left>0&&nodes-->0;c=c.nextSibling){
        var s='',inside=false;
        if(c.nodeType===3)s=norm(c.nodeValue);
        else if(c.nodeType===1){
          var t=tag(c),role=attr(c,'role').toLowerCase();
          if(/^(script|style|template|button|input|textarea|select)$/.test(t)||role==='button'||role==='menuitem')continue;
          if(t==='img')s=norm(attr(c,'alt')+' '+attr(c,'src').slice(0,300));
          if(t==='a')s=attr(c,'href').slice(0,300);
          inside=true;
        }
        if(s&&s!=='#'){out.push(s);left-=s.length}
        if(inside)walk(c);
      }
    })(block);
    var text=out.join(' ');
    return text?fnv(text,2166136261):'';
  }
  // The rows a bulk "Delete" acts on, and the ones it leaves alone.
  function ticks(root){
    var on=[],off=[],all=root.querySelectorAll('input[type="checkbox"],[role="checkbox"]');
    for(var i=0;i<all.length&&i<400;i++){
      var c=all[i],box=c.closest('tr,li,article,[role="row"],[role="listitem"],[role="article"],label')||parent(c);
      var h=visible(c)&&box?says(box):'';
      if(!h)continue;
      h=fnv('tick:'+h,2166136261);
      var list=(tag(c)==='input'?c.checked:attr(c,'aria-checked')==='true')?on:off;
      if(list.indexOf(h)<0)list.push(h);
    }
    return {on:on,off:off};
  }
  function looks(n){return n?tag(n)+'.'+norm(attr(n,'class')):''}
  // Spares a large page from laying out the text of every button.
  function hints(n,name){
    if(attr(n,'aria-labelledby'))return true;
    var raw=attr(n,'aria-label')+' '+attr(n,'title')+' '+(n.value||'')+' '+(n.textContent||'');
    return raw.toLowerCase().indexOf(name.split(' ')[0])>=0;
  }
  function hiddenByStyle(n){
    try{
      var cs=getComputedStyle(n);
      return !!cs&&(cs.display==='none'||cs.visibility==='hidden');
    }catch(e){return false}
  }
  // The numbers in the address that name the open thing ("#inbox/18c5f2a91",
  // "?_uid=7"). A tab, step or page of the same thing does not count.
  function idsOf(){
    var out=[],loc=typeof location!=='undefined'?location:{},i;
    function add(v){v=fnv('id:'+v,2166136261);if(out.indexOf(v)<0&&out.length<20)out.push(v)}
    var asked=(loc.search||'').slice(1).split('&');
    for(i=0;i<asked.length;i++){
      var at=asked[i].indexOf('='),name=asked[i].slice(0,at);
      if(at>0&&asked[i].slice(at+1)&&/(^|[-_])(u?id|msg|message|mail|thread)$/i.test(name)&&
        !/session|token|request|trace|visit|client|user|account|order|cart|checkout/i.test(name))add(asked[i].slice(at+1));
    }
    var parts=(loc.hash||'').slice(1).split(/[/?&=;]+/);
    for(i=0;i<parts.length;i++){
      var v=parts[i];
      if(!/d/.test(v)&&!(v.length>=12&&/[a-z]/.test(v)&&/[A-Z]/.test(v)))continue;
      if(/^[a-z_-]+d{1,2}$/i.test(v)||(i&&/^(p|page|tab|step|view|section|offset|start|t|time)$/i.test(parts[i-1])))continue;
      add(v);
    }
    return out;
  }
  // What is open next to a lone button: the words of the headings, and the
  // texts below them. Menus and messages of the page itself do not count.
  function openThing(root,withHeads){
    var heads=[],texts=[],nodes=4000,area=null,mains=root.querySelectorAll('main,[role="main"]');
    for(var i=0;i<mains.length&&!area;i++)if(visible(mains[i]))area=mains[i];
    if(!area)area=root.body||root;
    (function walk(x,inHead){
      for(var c=x.firstChild;c&&nodes-->0&&texts.length<150;c=c.nextSibling){
        if(c.nodeType===3){
          var s=norm(c.nodeValue);
          if(!s)continue;
          if(!inHead){var h=fnv(s,2166136261);if(texts.indexOf(h)<0)texts.push(h);continue}
          var words=key(s).split(' ');
          for(var w=0;withHeads&&w<words.length&&heads.length<60;w++){
            var one=words[w]&&fnv('word:'+words[w],2166136261);
            if(one&&heads.indexOf(one)<0)heads.push(one);
          }
        }else if(c.nodeType===1){
          var t=tag(c),role=attr(c,'role').toLowerCase();
          if(/^(script|style|template|button|input|textarea|select|nav|aside|footer)$/.test(t)||
            /^(button|menuitem|navigation|banner|complementary|contentinfo|alert|status|log)$/.test(role)||hiddenByStyle(c))continue;
          walk(c,inHead||/^h[1-6]$/.test(t)||role==='heading');
        }
      }
    })(area,false);
    return {ids:idsOf(),heads:heads,texts:texts};
  }
  function placeOf(control,label){
    var name=key(label),isDelete=DELETE_RE.test(name),isConfirm=CONFIRM_RE.test(name);
    if(!isDelete&&!REPLY_RE.test(name)&&!isConfirm)return null;
    var root=(control.getRootNode&&control.getRootNode())||control.ownerDocument,same=[],at=-1;
    if(!root||!root.querySelectorAll)root=control.ownerDocument;
    var all=root.querySelectorAll('button,a[href],input,[role="button"],[role="link"],[role="menuitem"]');
    for(var i=0;i<all.length&&i<5000;i++){
      if(all[i]!==control&&(!hints(all[i],name)||navigates(all[i])||key(labelOf(all[i]))!==name))continue;
      if(all[i]===control)at=same.length;
      same.push(all[i]);
    }
    if(at<0){same=[control];at=0}
    // Far more than an agent works through; keeps the note small.
    var from=Math.max(0,at-100);
    same=same.slice(from,from+200);
    var holds=new Map(),k,n;
    for(k=0;k<same.length;k++)for(n=same[k];n;n=parent(n))holds.set(n,(holds.get(n)||0)+1);
    // The largest block with only this one of the buttons in it.
    function thing(c){
      for(n=c;;n=p){var p=parent(n);if(!p||holds.get(p)>1)return p?n:null}
    }
    function sig(b){return fnv(looks(b)+'|'+says(b),2166136261)}
    var mine=thing(control),around=[],others=[],self=mine?sig(mine):'',h,d=0;
    for(n=parent(control);n&&d<15;n=parent(n),d++){
      h=sig(n);
      if(around.indexOf(h)<0)around.push(h);
    }
    if(self&&around.indexOf(self)<0)around.push(self);
    var alone=true;
    for(k=0;self&&k<same.length;k++){
      var other=same[k]===control?null:thing(same[k]);
      if(!other)continue;
      if(alone&&visible(same[k]))alone=false;
      if(isConfirm&&(looks(other)!==looks(mine)||looks(parent(other))!==looks(parent(mine))))continue;
      h=sig(other);
      if(h&&h!==self&&others.indexOf(h)<0)others.push(h);
    }
    if(!others.length&&isDelete){
      var ticked=ticks(root);
      if(ticked.on.length)return {around:around.concat(ticked.on),self:fnv(ticked.on.join(' '),2166136261),others:ticked.off};
    }
    // A second "Reply" below the same mail is usual; a list of things that each
    // have a "Delete" is told apart by the list.
    var shown=!isConfirm&&!MONEY_RE.test(name)&&(alone||!isDelete)?openThing(root,alone):undefined;
    return {around:around,self:others.length?self:'',others:others,shown:shown};
  }
  // The product a page is about: a hidden field, else the address. Only names
  // that mean a product: a session or order number is new on every try.
  function productOf(scope,path){
    var id=/^(id|sku|asin|pid|(product|item|variant|offer|listing|event|course|ticket|room)([-_]?(id|no|nr|number|code|sku))?)$/i;
    if(/(^|[^a-z])(checkout|cart|basket|payment|order)s?(?![a-z])/i.test(path))return '';
    var out=[],i,f,hidden=scope?scope.querySelectorAll('input[type="hidden"]'):[];
    for(i=0;i<hidden.length&&i<MAX_FIELDS;i++){
      f=norm(attr(hidden[i],'name'));
      if(f.toLowerCase()!=='id'&&id.test(f)&&hidden[i].value)out.push(norm(hidden[i].value).slice(0,200));
    }
    if(out.length)return out.join('\\n');
    var parts=((typeof location!=='undefined'&&location.search)||'').slice(1).split('&');
    for(i=0;i<parts.length;i++){
      var at=parts[i].indexOf('=');
      if(at>0&&id.test(parts[i].slice(0,at))&&parts[i].slice(at+1))out.push(parts[i].slice(at+1).slice(0,200));
    }
    if(out.length)return out.sort().join('\\n');
    var named=/\\/(?:p|dp|ip|itm|items?|products?|listings?|events?|courses?)\\/([^\\/]+)/i.exec(path);
    return named?named[1].slice(0,200):'';
  }
  // What a "Delete" in a form or dialog is about: the row it is in, else what
  // the dialog asks, and where the form sends which numbers. Tokens are new on
  // every load, so they do not count.
  function deletes(control,row,path){
    var out=[],form=formOf(control),d=control.closest?control.closest('[role="dialog"],[role="alertdialog"],dialog'):null;
    if(row&&(!d||d.contains(row)))out.push('row:'+textOf(row).slice(0,500));
    else if(d)out.push('asks:'+says(d));
    if(form){
      var fresh=/token|csrf|xsrf|nonce|session|authenticity|build|viewstate|signature|timestamp/i;
      var to=(attr(control,'formaction')||attr(form,'action')||path).split('#')[0].split('?');
      out.push('to:'+to[0]);
      var query=(to[1]||'').split('&');
      for(var i=0;i<query.length;i++)if(query[i]&&!fresh.test(query[i].split('=')[0]))out.push(query[i].slice(0,200));
      var hidden=form.querySelectorAll('input[type="hidden"]');
      for(i=0;i<hidden.length&&i<MAX_FIELDS;i++){
        var f=norm(attr(hidden[i],'name'));
        if(f&&!fresh.test(f))out.push(f+'='+norm(hidden[i].value).slice(0,200));
      }
      out.push('value:'+attr(control,'value').slice(0,200));
    }
    return out.join('\\n');
  }
  // A box that asks about a delete, or a button that deletes; never money.
  function removesOf(control,name){
    var d=control.closest?control.closest('[role="dialog"],[role="alertdialog"],dialog'):null,asked=d?key(textOf(d)).slice(0,2000):'';
    if(MONEY_RE.test(name)||MONEY_RE.test(asked))return undefined;
    var del=DELETE_RE.test(name);
    if(d)return del||(CONFIRM_RE.test(name)&&DELETE_RE.test(asked))?'box':undefined;
    return del?(/^(yes|ja|oui|s[i\u00ed]|sim|\u0434\u0430)(?![p{L}p{N}])/u.test(name)?'box':'thing'):undefined;
  }
  function result(control,label){
    var scope=scopeOf(control),path=(typeof location!=='undefined'&&location.pathname)||'';
    var near=control.closest?control.closest('tr,li,article,[role="row"],[role="listitem"],[role="article"]'):null,row=scope?null:near;
    var basis=scope?values(scope):'path:'+path+(row?'\\nrow:'+textOf(row).slice(0,500):'');
    // Not for money: there a field that changed must not make an order new.
    var name=key(label);
    if(scope&&DELETE_RE.test(name))basis+='\\ndelete:'+deletes(control,near,path);
    if(!scope&&SEND_RE.test(name)&&!MONEY_RE.test(name)){
      var typed=values(row||(control.getRootNode&&control.getRootNode())||control.ownerDocument,true);
      if(norm(typed))basis+='\\ntyped:'+typed;
    }
    if(PRODUCT_RE.test(name)){
      var product=productOf(scope,path);
      if(product)basis+='\\nproduct:'+product;
    }
    return {label:label.slice(0,200),fingerprint:fnv(basis,2166136261)+fnv(basis,84696351),
      origin:(typeof location!=='undefined'&&location.origin)||'',
      place:!scope&&!row&&placeOf(control,label)||undefined,removes:removesOf(control,name)};
  }
  var el=this;
  if(el&&el.nodeType!==1)el=el.parentElement||null;
  if(!el||el.nodeType!==1)return null;
  if(mode==='click'){
    for(var n=el,d=0;n&&n.nodeType===1&&d<MAX_DEPTH;n=parent(n),d++){
      if(clickable(n)){if(navigates(n))return null;var l=labelOf(n);return l?result(n,l):null}
    }
    return null;
  }
  if(clickable(el)){if(navigates(el))return null;var own=labelOf(el);return own?result(el,own):null}
  var t=tag(el);
  if(mode==='press-plain'&&(t==='textarea'||editable(el)))return null;
  var form=formOf(el);
  if(!form||attr(form,'role').toLowerCase()==='search')return null;
  var submit=null,controls=form.querySelectorAll('button,input'),searchField=false;
  for(var i=0;i<controls.length;i++){
    var c=controls[i],ct=tag(c),type=attr(c,'type').toLowerCase();
    if(ct==='input'&&type==='search')searchField=true;
    if(!submit&&((ct==='button'&&(type===''||type==='submit'))||(ct==='input'&&(type==='submit'||type==='image'))))submit=c;
  }
  if(!submit)return searchField?null:result(el,'Submit form');
  var label=labelOf(submit);
  return label?result(submit,label):null;
}`

/**
 * Installed at document start so corrections to password and file fields are
 * counted even before this page's first probe (and after a reload).
 */
const EDIT_TRACKER_SCRIPT = `(function(){
  if(document.__rooEditState)return;
  var st={count:0};
  try{var store=window.sessionStorage;if(store){st.store=store;var saved=store.getItem('__roo_commit_edits');if(saved)st.count=parseInt(saved,10)||0}}catch(e){}
  function bump(ev){
    var t=ev&&ev.target;
    if(!t||!t.tagName)return;
    var tag=String(t.localName||t.tagName||'').toLowerCase();
    var type=String((t.getAttribute&&t.getAttribute('type'))||'').toLowerCase();
    if(tag!=='input'||(type!=='password'&&type!=='file'))return;
    st.count++;
    try{if(st.store)st.store.setItem('__roo_commit_edits',String(st.count))}catch(e){}
  }
  try{
    document.addEventListener('input',bump,true);
    document.addEventListener('change',bump,true);
    document.__rooEditState=st;
  }catch(e){}
})()`

const editTrackingInstalled = new WeakSet<object>()

function ensureEditTracking(cdp: ProtocolApi): void {
  if (editTrackingInstalled.has(cdp as unknown as object)) return
  editTrackingInstalled.add(cdp as unknown as object)
  try {
    const added = cdp.Page?.addScriptToEvaluateOnNewDocument?.({
      source: EDIT_TRACKER_SCRIPT,
    })
    void Promise.resolve(added).catch(() => {})
  } catch {
    // Best effort: the probe still attaches its listeners to the current page.
  }
}

/** A held or very slow page must not stall the act; it then runs unguarded. */
const PROBE_TIMEOUT_MS = 2_000

/** A commit action about to run: its ledger key and how to describe it. */
export interface CommitTarget {
  key: string
  /** The label the page shows, bounded. */
  label: string
  /** Origin of the page. */
  site: string
  place?: ActionPlace
  removes?: ActionLedgerEntry['removes']
}

export interface ProbeArgs {
  kind: string
  ref?: string
  /** The element itself, for a caller that has no ref (a replay). */
  backendNodeId?: number
  x?: number
  y?: number
  key?: string
  button?: string
  text?: string
  value?: string | null
  fields?: Array<{ ref: string; value: string }>
}

/** Act kinds that can commit; every other kind is never probed. */
const PROBED_KINDS: ReadonlySet<string> = new Set([
  'click',
  'click_at',
  'press',
  'type',
  'type_at',
  'fill',
])

/**
 * The commit action this act call would perform, or undefined when it is none
 * (or cannot be told). Never throws. `args` are the call's arguments after
 * marks were resolved to a ref or a point.
 */
export async function probeCommitTarget(
  session: BrowserSession,
  page: number,
  args: ProbeArgs,
): Promise<CommitTarget | undefined> {
  if (!PROBED_KINDS.has(args.kind)) return undefined
  // Only the primary button activates a control.
  if (args.button && args.button !== 'left') return undefined
  // A dialog freezes the page; act refuses to run behind it anyway.
  if (pageUiOf(session)?.pendingDialog(page)) return undefined
  try {
    const { session: cdp } = await session.pages.getSession(page)
    ensureEditTracking(cdp)
    const probe = await withTimeout(runProbe(session, page, args))
    if (!probe) return undefined
    const normalized = commitLabel(probe.label)
    if (!normalized) return undefined
    const site = originOf(session.pages.getInfo(page)?.url) ?? probe.origin
    const group = `${site}|${normalized}|${probe.fingerprint}`
    const { place } = probe
    return {
      key: [group, place?.self, place?.shown && shownKey(place.shown)]
        .filter(Boolean)
        .join('|'),
      ...(place && { place: { group, ...place } }),
      ...(probe.removes && { removes: probe.removes }),
      label: probe.label.replace(/\s+/g, ' ').trim().slice(0, 120),
      site,
    }
  } catch {
    return undefined
  }
}

function shownKey({ ids, heads, texts }: ShownThing): string {
  return Bun.hash([ids, heads, texts].map(String).join('|')).toString(16)
}

function lineBreakText(args: ProbeArgs): string | undefined {
  const typed =
    args.kind === 'fill'
      ? (args.fields?.find((field) => /[\r\n]/.test(field.value))?.value ??
        args.value)
      : args.kind === 'type' || args.kind === 'type_at'
        ? (args.text ?? args.value)
        : undefined
  return typed && /[\r\n]/.test(typed) ? typed : undefined
}

async function focusedProbe(
  session: BrowserSession,
  page: number,
  mode: 'press' | 'press-plain',
  typed?: string,
): Promise<ProbeResult | null> {
  // Resolves the focused element through shadow roots and frames in other
  // processes, where the page's own document only sees the <iframe>.
  const focused = await session.input(page).focusedNode()
  if (!focused) return null
  return probeNode(focused.session, focused.backendNodeId, mode, typed)
}

async function fillProbe(
  session: BrowserSession,
  page: number,
  args: ProbeArgs,
  typed: string,
): Promise<ProbeResult | null> {
  const field = args.fields?.find((item) => /[\r\n]/.test(item.value))
  const value = field?.value ?? typed
  if (args.backendNodeId !== undefined) {
    const { session: cdp } = await session.pages.getSession(page)
    return probeNode(cdp, args.backendNodeId, 'press-plain', value)
  }
  const ref = field?.ref ?? args.ref
  if (!ref) return null
  const target = await session.observe(page).resolveRef(ref)
  return probeNode(target.session, target.backendNodeId, 'press-plain', value)
}

async function runProbe(
  session: BrowserSession,
  page: number,
  args: ProbeArgs,
): Promise<ProbeResult | null> {
  const typed = lineBreakText(args)
  if (
    (args.kind === 'type' || args.kind === 'type_at' || args.kind === 'fill') &&
    typed === undefined
  ) {
    return null
  }
  if (args.kind === 'press') {
    const submit = args.key ? submitKey(args.key) : undefined
    if (!submit) return null
    return focusedProbe(
      session,
      page,
      submit === 'plain' ? 'press-plain' : 'press',
    )
  }
  if (args.kind === 'type') {
    return focusedProbe(session, page, 'press-plain', typed)
  }
  if (args.kind === 'type_at') {
    if (args.x === undefined || args.y === undefined) return null
    return probePoint(
      session,
      page,
      { x: args.x, y: args.y },
      'press-plain',
      typed,
    )
  }
  if (args.kind === 'fill') {
    return typed === undefined ? null : fillProbe(session, page, args, typed)
  }
  if (args.kind === 'click_at') {
    if (args.x === undefined || args.y === undefined) return null
    return probePoint(session, page, { x: args.x, y: args.y }, 'click')
  }
  if (args.backendNodeId !== undefined) {
    const { session: cdp } = await session.pages.getSession(page)
    return probeNode(cdp, args.backendNodeId)
  }
  if (!args.ref) return null
  const target = await session.observe(page).resolveRef(args.ref)
  return probeNode(target.session, target.backendNodeId)
}

async function probePoint(
  session: BrowserSession,
  page: number,
  pointAt: { x: number; y: number },
  mode: 'click' | 'press-plain',
  typed?: string,
): Promise<ProbeResult | null> {
  let { session: cdp } = await session.pages.getSession(page)
  let point = pointAt
  for (let depth = 0; depth < 8; depth++) {
    const hit = await cdp.DOM.getNodeForLocation({
      ...(await documentPoint(cdp, point)),
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    })
    if (!hit.backendNodeId) return null
    const inner = await frameAt(session, page, cdp, hit.backendNodeId, point)
    if (!inner) return probeNode(cdp, hit.backendNodeId, mode, typed)
    cdp = inner.session
    point = inner.point
  }
  return null
}

/**
 * When `backendNodeId` is a frame that runs in its own process, the session
 * that owns the frame's content and the click point within it.
 */
async function frameAt(
  session: BrowserSession,
  page: number,
  cdp: ProtocolApi,
  backendNodeId: number,
  point: { x: number; y: number },
): Promise<
  { session: ProtocolApi; point: { x: number; y: number } } | undefined
> {
  const described = await cdp.DOM.describeNode({ backendNodeId })
  const node = described.node
  if (!node || !/^i?frame$/i.test(node.nodeName) || !node.frameId) return
  const inner = session.observe(page).ownFrameSession(node.frameId)
  if (!inner || inner === cdp) return
  let content: number[] | undefined
  try {
    const quads = await cdp.DOM.getContentQuads({ backendNodeId })
    content = quads.quads?.[0] as unknown as number[] | undefined
  } catch {
    // Fall back to the box model.
  }
  if (!content || content.length < 2) {
    const box = await cdp.DOM.getBoxModel({ backendNodeId }).catch(
      () => undefined,
    )
    content = box?.model?.content
  }
  if (!content || content.length < 2) return
  return {
    session: inner,
    point: { x: point.x - content[0], y: point.y - content[1] },
  }
}

async function probeNode(
  cdp: ProtocolApi,
  backendNodeId: number,
  mode: 'click' | 'press' | 'press-plain' = 'click',
  typed?: string,
): Promise<ProbeResult | null> {
  const resolved = await cdp.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) return null
  try {
    const called = await cdp.Runtime.callFunctionOn({
      functionDeclaration: COMMIT_PROBE_FN,
      objectId,
      arguments:
        typed === undefined
          ? [{ value: mode }]
          : [{ value: mode }, { value: typed }],
      returnByValue: true,
    })
    return asProbe(called.result?.value)
  } finally {
    await cdp.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}

function asProbe(value: unknown): ProbeResult | null {
  if (typeof value !== 'object' || value === null) return null
  const probe = value as Record<string, unknown>
  if (
    typeof probe.label !== 'string' ||
    typeof probe.fingerprint !== 'string' ||
    typeof probe.origin !== 'string'
  ) {
    return null
  }
  return {
    label: probe.label,
    fingerprint: probe.fingerprint,
    origin: probe.origin,
    place: probe.place as ProbeResult['place'],
    removes:
      probe.removes === 'thing' || probe.removes === 'box'
        ? probe.removes
        : undefined,
  }
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const origin = new URL(url).origin
    return origin && origin !== 'null' ? origin : undefined
  } catch {
    return undefined
  }
}

async function withTimeout<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    work.catch(() => {})
  }
}

/** Structured code of a refused repeat. */
export const REPEAT_COMMIT_CODE = 'repeat_commit_action'
/** Structured code when notes were lost, so a repeat cannot be told. */
export const ACTION_NOTES_LOST_CODE = 'action_notes_lost'
/** Structured code when the action could not be written down first. */
export const ACTION_NOT_NOTED_CODE = 'action_not_noted'
/** Structured code when the access mode became stricter before the input. */
export const ACCESS_MODE_CHANGED_CODE = 'access_mode_changed'

/** Who can be asked: nobody in a scheduled run, never in Full access. */
export interface Attendance {
  attended?: boolean
  fullAccess?: boolean
}

/**
 * The refusal for a repeat of a commit action this caller already started:
 * plain words for the model, and the same facts in structuredContent.
 */
export function repeatRefusal(
  kind: string,
  entry: ActionLedgerEntry,
  user: Attendance,
  now = Date.now(),
): ToolResult {
  const completed = entry.status === 'done'
  const when = formatWhen(entry.startedAt, now)
  const text = [
    `act ${kind} was not run: this looks like a repeat of "${entry.label}" on ${entry.site}, which this task already started at ${when} and ${completed ? 'completed' : 'never confirmed'}.`,
    // Only buttons that many things share have a place; order and pay do not.
    ...(entry.place
      ? [
          'If this is another thing (the next mail, the next step), call act again with repeat: true.',
        ]
      : []),
    ...checkFirst(user),
  ].join(' ')
  return {
    ...errorResult(text),
    structuredContent: {
      code: REPEAT_COMMIT_CODE,
      label: entry.label,
      site: entry.site,
      startedAt: new Date(entry.startedAt).toISOString(),
      status: completed ? 'completed' : 'unconfirmed',
    },
  }
}

function checkFirst({ attended, fullAccess }: Attendance): string[] {
  return [
    'Check the real site first for whether it went through (for example the orders page, the sent folder, or a confirmation message).',
    'If it did not go through, call act again with repeat: true.',
    fullAccess
      ? 'If you cannot tell, do not risk doing it twice: go on with the rest of the work and say so clearly at the end.'
      : attended === false
        ? 'If you cannot tell, stop and report this step as blocked: nobody is watching this run to ask.'
        : 'If you cannot tell, ask the user with the ask_user tool.',
  ]
}

/** The refusal when the ledger could not say, or not write, what it must. */
function unnotedRefusal(
  kind: string,
  target: CommitTarget,
  user: Attendance,
  error: unknown,
): ToolResult {
  const lost = error instanceof ActionNotesLostError
  const text = lost
    ? [
        `act ${kind} was not run: some of Roo's notes of earlier actions are damaged or cannot be read, so it cannot tell whether this task already did "${target.label}" on ${target.site}.`,
        ...checkFirst(user),
      ]
    : [
        `act ${kind} was not run: Roo could not write down "${target.label}" on ${target.site} first, and without that note a retry could do it twice.`,
        'Nothing was clicked or sent. Try again in a moment.',
        user.fullAccess
          ? 'If it keeps failing, go on without this step and say clearly at the end what could not be done.'
          : user.attended === false
            ? 'If it keeps failing, stop and report this step as blocked: nobody is watching this run to ask, and repeat: true does not help.'
            : 'If it keeps failing, tell the user with the ask_user tool that Roo cannot save files in its data folder (the disk may be full) and ask whether to do this step anyway. Only if they say yes, call act again with repeat: true.',
      ]
  return {
    ...errorResult(text.join(' ')),
    structuredContent: {
      code: lost ? ACTION_NOTES_LOST_CODE : ACTION_NOT_NOTED_CODE,
      label: target.label,
      site: target.site,
    },
  }
}

/** The refusal when the tab went away while the action waited for its note. */
function tabClosedRefusal(kind: string, target: CommitTarget): ToolResult {
  return errorResult(
    `act ${kind} was not run: the tab was closed before "${target.label}" on ${target.site} was reached. Nothing was clicked or sent.`,
  )
}

/** The refusal when the user made the access mode stricter meanwhile. */
function stricterModeRefusal(
  kind: string,
  target: CommitTarget,
  mode: string,
  attended: boolean | undefined,
): ToolResult {
  const text = [
    `act ${kind} was not run: the user changed the access mode to ${mode} before "${target.label}" on ${target.site} was reached.`,
    'Nothing was clicked or sent.',
    attended === false
      ? 'Stop and report this step as blocked: nobody is watching this run to ask.'
      : 'Ask the user with the ask_user tool whether to do this step. Only if they say yes, call act again.',
  ].join(' ')
  return {
    ...errorResult(text),
    structuredContent: {
      code: ACCESS_MODE_CHANGED_CODE,
      label: target.label,
      site: target.site,
    },
  }
}

/** For the model, when an action ran whose note is not on disk. */
function unsavedNotice(target: CommitTarget): string {
  return `Roo could not save its note of "${target.label}" on ${target.site} (its data folder cannot be written to; the disk may be full). Go on with the work. Say at the end that the note could not be saved.`
}

/** For the model, when an action ran although it may have been done before. */
function notesLostNotice(target: CommitTarget): string {
  return `Some of Roo's older notes are damaged or cannot be read, so it cannot tell whether "${target.label}" on ${target.site} was already done in an earlier session. Before you do it again, check the real site for whether it went through (for example the orders page, the sent folder, or a confirmation message).`
}

function formatWhen(startedAt: number, now: number): string {
  const iso = new Date(startedAt).toISOString()
  const stamp = `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
  const minutes = Math.max(0, Math.round((now - startedAt) / 60_000))
  const ago =
    minutes < 1
      ? 'moments ago'
      : minutes < 120
        ? `${minutes} min ago`
        : `${Math.round(minutes / 60)} h ago`
  return `${stamp} (${ago})`
}

/**
 * Errors thrown before any input reached the page: the ref did not resolve
 * or the target was covered (refused without clicking). Anything else may
 * have dispatched, so its note stays as "unknown".
 */
export function failedBeforeDispatch(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'ElementCoveredError') return true
  return /^(Unknown ref |Stale ref )|Element not found in DOM/.test(
    error.message,
  )
}

/**
 * Runs `work` (one act action) under the ledger:
 *   repeat found, and not `repeat` → refusal
 *   notes lost, and not `repeat` → refusal; in Full access the work runs
 *   "started" could not be written → refusal; in Full access, and with
 *     `repeat` when a user is there to say yes, it is kept in memory instead,
 *     the work runs
 *   otherwise → work → "done" / "unknown" / removed
 * When the work ran without all its notes, `notice` says so for the model.
 * `work` never runs after a refusal. It awaits `lastLook` right before the
 * input, because writing the note may have taken seconds: after Stop, and when
 * `calledOff` has a refusal by then, that throws and the note is taken back. It reports whether it ran (`ran: false`
 * for a validation error or a page that refused the act before any input). An
 * outcome that cannot be written leaves "started", which refuses a repeat too.
 */
export async function runLedgered<T>(
  ledger: ActionLedger,
  callerId: string,
  target: CommitTarget,
  options: Attendance & {
    kind: string
    repeat?: boolean
    signal?: AbortSignal
    calledOff?: () => Promise<ToolResult | undefined>
  },
  work: (
    lastLook: () => Promise<void>,
  ) => Promise<{ value: T; ran: boolean | 'unconfirmed' }>,
): Promise<{ refused: ToolResult } | { value: T; notice?: string }> {
  const notices: string[] = []
  // A repeat replaces the note of the first time, which did run.
  const earlier = options.repeat
    ? await ledger.find(callerId, target.key).catch(() => undefined)
    : undefined
  try {
    const prior = await ledger.start(
      {
        callerId,
        key: target.key,
        label: target.label,
        site: target.site,
        kind: options.kind,
        startedAt: Date.now(),
        ...(target.place && { place: target.place }),
        ...(target.removes && { removes: target.removes }),
      },
      {
        once: !options.repeat,
        orInMemory:
          options.fullAccess || (options.repeat && options.attended !== false),
        ...(options.fullAccess && {
          onNotesLost: () => notices.push(notesLostNotice(target)),
        }),
        signal: options.signal,
      },
    )
    if (prior === 'in-memory') {
      notices.push(unsavedNotice(target))
    } else if (prior) {
      return { refused: repeatRefusal(options.kind, prior, options) }
    }
  } catch (error) {
    throwIfAborted(options.signal)
    return { refused: unnotedRefusal(options.kind, target, options, error) }
  }
  const notice = notices.length > 0 ? notices.join('\n') : undefined
  let looked = false
  let refused: ToolResult | undefined
  const lastLook = async () => {
    refused = await options.calledOff?.()
    throwIfAborted(options.signal)
    if (refused) throw new Error('Called off.')
    looked = true
  }
  let outcome: { value: T; ran: boolean | 'unconfirmed' }
  try {
    outcome = await work(lastLook)
  } catch (error) {
    const neverRan = !looked || failedBeforeDispatch(error)
    await (neverRan
      ? takeBack(ledger, callerId, target.key, earlier)
      : ledger.settle(callerId, target.key, 'unknown')
    ).catch(() => {})
    if (refused) return { refused }
    if (notice && error instanceof Error && !neverRan) {
      error.message += `\n${notice}`
    }
    throw error
  }
  await (outcome.ran === false
    ? takeBack(ledger, callerId, target.key, earlier)
    : ledger.settle(
        callerId,
        target.key,
        outcome.ran === true ? 'done' : 'unknown',
      )
  ).catch(() => {})
  return { value: outcome.value, notice }
}

/** Ledger owner for in-process calls that carry no caller. */
const LOCAL_CALLER_ID = 'local'

/**
 * runLedgered for the tool call `ctx` belongs to: its caller, who can be asked,
 * its Stop, and a last look at the tab and the access mode.
 */
export async function runLedgeredCall<T>(
  ctx: ToolContext,
  ledger: ActionLedger,
  page: number,
  target: CommitTarget,
  { kind, repeat }: { kind: string; repeat?: boolean },
  work: Parameters<typeof runLedgered<T>>[4],
): ReturnType<typeof runLedgered<T>> {
  const callerId = ctx.caller?.id ?? LOCAL_CALLER_ID
  const { attended, fullAccess, signal } = ctx
  const calledOff = async () => {
    if (!(await ctx.session.pages.refresh(page))) {
      return tabClosedRefusal(kind, target)
    }
    const mode = ctx.stricterAccessMode?.()
    return mode ? stricterModeRefusal(kind, target, mode, attended) : undefined
  }
  const options = { kind, repeat, attended, fullAccess, signal, calledOff }
  return runLedgered(ledger, callerId, target, options, work)
}

/** Removes the note of an action that never ran; an `earlier` one returns. */
async function takeBack(
  ledger: ActionLedger,
  callerId: string,
  key: string,
  earlier: ActionLedgerEntry | undefined,
): Promise<void> {
  if (!earlier) return ledger.discard(callerId, key)
  await ledger.start(earlier, { orInMemory: true })
  if (earlier.status !== 'started') {
    await ledger.settle(callerId, key, earlier.status)
  }
}
