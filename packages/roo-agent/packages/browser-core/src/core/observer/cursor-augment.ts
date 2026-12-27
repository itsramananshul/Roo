import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { FrameId } from '../connection'

const WORLD = 'rooCursorScan'

// Finds elements that behave as interactive but carry no ARIA role (cursor:pointer divs, onclick
// handlers, tabindex, contenteditable) — the SPA pattern the accessibility tree misses. Tags each
// match with a temporary attribute, reads their backend ids from one DOM tree snapshot, then cleans up.
const CLEAN_MARKERS_JS = `(function(){
  function clean(root){
    var all=root.querySelectorAll('*');
    for(var i=0;i<all.length;i++){
      var el=all[i];
      if(el.hasAttribute('data-__bcid'))el.removeAttribute('data-__bcid');
      if(el.shadowRoot)clean(el.shadowRoot);
    }
  }
  if(document.body)clean(document.body);
})()`

const CURSOR_SCAN_JS = `(function(){
  var interactiveTags=new Set(['a','button','input','select','textarea','details','summary']);
  var interactiveRoles=new Set(['button','link','textbox','checkbox','radio','combobox','listbox',
    'menuitem','menuitemcheckbox','menuitemradio','option','searchbox','slider','spinbutton','switch','tab','treeitem']);
  var out=[];
  var all=[];
  function walk(root){
    var nodes=root.querySelectorAll('*');
    for(var j=0;j<nodes.length;j++){
      var node=nodes[j];
      all.push(node);
      if(node.shadowRoot)walk(node.shadowRoot);
    }
  }
  if(document.body)walk(document.body);
  for(var i=0;i<all.length;i++){
    var el=all[i];
    if(interactiveTags.has(el.tagName.toLowerCase()))continue;
    var role=el.getAttribute('role');
    if(role&&interactiveRoles.has(role.toLowerCase()))continue;
    var style=getComputedStyle(el);
    var hasCursor=style.cursor==='pointer';
    var hasOnClick=el.hasAttribute('onclick')||el.onclick!==null;
    var tabIdx=el.getAttribute('tabindex');
    var hasTabIndex=tabIdx!==null&&tabIdx!=='-1';
    var editable=el.isContentEditable;
    if(!hasCursor&&!hasOnClick&&!hasTabIndex&&!editable)continue;
    if(hasCursor&&!hasOnClick&&!hasTabIndex&&!editable){
      var p=el.parentElement;
      if(p&&getComputedStyle(p).cursor==='pointer')continue;
    }
    var rect=el.getBoundingClientRect();
    if(rect.width===0||rect.height===0)continue;
    el.setAttribute('data-__bcid',String(i));
    var reasons=[];
    if(hasCursor)reasons.push('cursor:pointer');
    if(hasOnClick)reasons.push('onclick');
    if(hasTabIndex)reasons.push('tabindex');
    if(editable)reasons.push('contenteditable');
    out.push({marker:String(i),reasons:reasons});
  }
  return out;
})()`

interface ScanHit {
  marker: string
  reasons: string[]
}

interface DomTreeNode {
  backendNodeId?: number
  attributes?: string[]
  children?: DomTreeNode[]
  shadowRoots?: DomTreeNode[]
  contentDocument?: DomTreeNode
}

/** marker → backendNodeId for every element carrying a scan marker. */
function markerBackendIds(root: DomTreeNode | undefined): Map<string, number> {
  const ids = new Map<string, number>()
  const stack: DomTreeNode[] = root ? [root] : []
  while (stack.length > 0) {
    const node = stack.pop() as DomTreeNode
    const attrs = node.attributes
    if (attrs && node.backendNodeId !== undefined) {
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i] === 'data-__bcid') {
          ids.set(attrs[i + 1] as string, node.backendNodeId)
          break
        }
      }
    }
    if (node.children) stack.push(...node.children)
    if (node.shadowRoots) stack.push(...node.shadowRoots)
    if (node.contentDocument) stack.push(node.contentDocument)
  }
  return ids
}

/** backendNodeId → reasons for cursor-interactive elements in this frame. Best-effort. */
export async function findCursorHits(
  session: ProtocolApi,
  frameId?: FrameId,
): Promise<Map<number, string[]>> {
  const hits = new Map<number, string[]>()

  // Runtime.evaluate runs in the session's top document; a frame that shares
  // its session needs a world of its own document.
  let contextId: number | undefined
  try {
    if (frameId !== undefined) {
      const world = await session.Page.createIsolatedWorld({
        frameId,
        worldName: WORLD,
      })
      contextId = world.executionContextId
    }
  } catch {
    return hits
  }
  const inContext = contextId === undefined ? {} : { contextId }

  let found: ScanHit[] | undefined
  try {
    const result = await session.Runtime.evaluate({
      expression: CURSOR_SCAN_JS,
      ...inContext,
      returnByValue: true,
    })
    found = result.result?.value as ScanHit[] | undefined
  } catch {
    return hits
  }
  if (!found?.length) return hits

  try {
    const tree = await session.DOM.getDocument({ depth: -1, pierce: true })
    const markers = markerBackendIds(tree.root as unknown as DomTreeNode)
    for (const hit of found) {
      const backendNodeId = markers.get(hit.marker)
      if (backendNodeId !== undefined) hits.set(backendNodeId, hit.reasons)
    }
  } catch {
    // Best-effort: without the DOM tree no hits are reported.
  }

  await session.Runtime.evaluate({
    expression: CLEAN_MARKERS_JS,
    ...inContext,
    returnByValue: true,
  }).catch(() => {})

  return hits
}
