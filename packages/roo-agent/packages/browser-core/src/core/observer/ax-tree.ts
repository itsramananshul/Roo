import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { callOnElement } from '../input/geometry'
import type { AXNode } from '../snapshot/ax-types'

/** Fetches a session's full accessibility tree (main frame). Frame stitching layers on later. */
export async function fetchAxTree(
  session: ProtocolApi,
  params: { frameId?: string } = {},
): Promise<AXNode[]> {
  const result = await session.Accessibility.getFullAXTree(params)
  return (result.nodes as AXNode[] | undefined) ?? []
}

/** Elements whose picture or content the markup around them does not hold. */
const HOLDS_MORE = /<(canvas|iframe|frame|object|embed|video)[\s>]/i

/** Reading a rule takes about 10 microseconds; large sites have 20,000. */
const MAX_STYLE_RULES = 2_000

/**
 * The address and the style rules of the document `this`, which scripts can
 * change without a trace in the markup. "Delete this file?" may name its file
 * only in the address. Sheets made by script come first: null when those are too
 * many to read. Of the others, too large ones are only counted, as is one from
 * another site, which the page cannot change.
 */
const UNSEEN_FN = `function(left){
  var sheets=[];
  var visit=function(root){
    sheets=sheets.concat(Array.from(root.styleSheets),Array.from(root.adoptedStyleSheets||[]));
    root.querySelectorAll('*').forEach(function(el){if(el.shadowRoot) visit(el.shadowRoot)});
  };
  visit(this);
  var byScript=function(sheet){
    var owner=sheet.ownerNode;
    return !owner||(owner.localName==='style'&&!owner.textContent.trim());
  };
  var count=function(rules){
    var n=rules.length;
    for(var i=0;i<rules.length&&n<=left;i++) if(rules[i].cssRules) n+=count(rules[i].cssRules);
    return n;
  };
  var out=[this.URL];
  sheets=sheets.filter(byScript).concat(sheets.filter(function(sheet){return !byScript(sheet)}));
  for(var i=0;i<sheets.length;i++){
    var sheet=sheets[i],rules=[];
    try{rules=sheet.cssRules}catch(e){}
    out.push(sheet.disabled,sheet.media.mediaText,rules.length);
    var n=count(rules);
    if(n<=left){
      left-=n;
      for(var k=0;k<rules.length;k++) out.push(rules[k].cssText);
    }else if(byScript(sheet)) return null;
  }
  return out.join('\\n');
}`

/**
 * What the frame shows, as far as its accessibility tree does not tell: its
 * markup, shadow roots included, its address and its style rules. Undefined when
 * it cannot be read or holds more than that, such as a canvas or another frame:
 * two mails shown in a frame have the same markup around them.
 */
export async function fetchMarkup(
  session: ProtocolApi,
  params: { frameId?: string } = {},
): Promise<string | undefined> {
  try {
    const { node } = await session.Accessibility.getRootAXNode(params)
    const backendNodeId = node.backendDOMNodeId as number
    const { outerHTML } = await session.DOM.getOuterHTML({
      backendNodeId,
      includeShadowDOM: true,
    })
    if (HOLDS_MORE.test(outerHTML)) return undefined
    const unseen = await callOnElement(session, backendNodeId, UNSEEN_FN, [
      MAX_STYLE_RULES,
    ])
    return typeof unseen === 'string' ? `${outerHTML}\n${unseen}` : undefined
  } catch {
    return undefined
  }
}
