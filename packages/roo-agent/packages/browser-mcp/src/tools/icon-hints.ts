/**
 * Snapshot control hints for icon-only and duplicate-named controls.
 *
 * Icon buttons otherwise render as `button ""`, and a list of rows with the
 * same "Remove" button gives the agent nothing to tell them apart. A hint such
 * as `icon:heart; in:Blue mug` names the icon and the row the control sits in.
 *
 * `iconHints` is pure: the caller gathers a `ControlHintInput` per control
 * (`ICON_HINT_COLLECTOR` is a Runtime.callFunctionOn body that does it for one
 * element) and renders the result, e.g. as ` [hint="icon:heart; in:Blue mug"]`.
 */

export interface ControlHintInput {
  role: string
  /** Accessible name from the snapshot ('' when the control has none). */
  name: string
  /** The control's own attributes (class, id, data-testid, title, name, href, src, alt). */
  attributes?: Record<string, string>
  /** href of a nested `<svg><use>`, e.g. "#icon-heart" or "/sprite.svg#trash". */
  svgUseHref?: string
  /** `<title>` text or aria-label of a nested svg. */
  svgTitle?: string
  /** Ligature text of an icon font, e.g. "favorite" in `<i class="material-icons">`. */
  iconText?: string
  /** Class lists of nested icon elements (`<i>`, `<span>`, `<svg>`). */
  iconClasses?: string[]
  /** src of a nested `<img>` (or the control's own src for `<input type=image>`). */
  imgSrc?: string
  imgAlt?: string
  /** Text of the nearest enclosing row, list item, card or article, minus the control's own text. */
  containerText?: string
  /** True when another control in the same snapshot has the same role and name. */
  duplicateName?: boolean
}

const MAX_CONTAINER_CHARS = 40
const MAX_ICON_CHARS = 32

/** Icon-font class prefixes: `fa-heart` → heart, `bi-trash` → trash. */
const ICON_CLASS_PREFIX =
  /^(?:fa[srlbdt]?|fa-(?:solid|regular|light|thin|duotone|brands)|bi|glyphicon|icon|icons|ion|ionicon|mdi|lucide|ti|tabler|ri|feather|octicon|codicon|la|las|lar|lab|gg|heroicon|ph|uil|bx|bxs|material-symbols|ms)-(.+)$/

/** Modifier classes of icon fonts that never name the icon. */
const ICON_MODIFIER =
  /^(?:\d?x|lg|sm|xs|xl|\d+x|fw|spin|pulse|border|pull-left|pull-right|inverse|stack|outline|filled|fill|solid|regular|light|thin|rounded|sharp|two-tone|round)$/

/** Words that describe the element kind rather than its meaning. */
const GENERIC_WORDS = new Set([
  'btn',
  'button',
  'icon',
  'icons',
  'ico',
  'svg',
  'img',
  'image',
  'link',
  'action',
  'actions',
  'control',
  'wrapper',
  'container',
  'item',
  'el',
  'element',
  'component',
  'ui',
  'js',
  'is',
  'has',
  'active',
  'primary',
  'secondary',
  'small',
  'large',
  'default',
  'material',
  'symbols',
  'outlined',
  'fa',
  'fas',
  'far',
  'fab',
])

/**
 * Roles whose empty name means "unlabelled field", not "icon": naming the
 * field after its id or class would pose as an icon. They still get the
 * enclosing row when their name is duplicated.
 */
const TEXT_ENTRY_ROLES = new Set([
  'textbox',
  'searchbox',
  'textarea',
  'combobox',
  'spinbutton',
  'slider',
  'listbox',
])

/** Returns the hint text for one control, or undefined when it needs none. */
export function iconHints(node: ControlHintInput): string | undefined {
  const iconOnly = !TEXT_ENTRY_ROLES.has(node.role) && isIconOnlyName(node.name)
  if (!iconOnly && !node.duplicateName) return undefined

  const parts: string[] = []
  if (iconOnly) {
    const icon = iconName(node)
    if (icon) parts.push(`icon:${icon}`)
  }
  const container = clean(node.containerText ?? '', MAX_CONTAINER_CHARS)
  if (container && container.toLowerCase() !== node.name.trim().toLowerCase()) {
    parts.push(`in:${container}`)
  }
  return parts.length > 0 ? parts.join('; ') : undefined
}

/**
 * Flags controls whose (role, name) pair occurs more than once, so `iconHints`
 * can add the enclosing row to tell them apart. Unnamed controls count as
 * duplicates of each other only within the same role.
 */
export function markDuplicateNames<T extends { role: string; name: string }>(
  nodes: readonly T[],
): Array<T & { duplicateName: boolean }> {
  const counts = new Map<string, number>()
  const keyOf = (node: T) => `${node.role}\u0000${node.name.trim()}`
  for (const node of nodes) {
    counts.set(keyOf(node), (counts.get(keyOf(node)) ?? 0) + 1)
  }
  return nodes.map((node) => ({
    ...node,
    duplicateName: (counts.get(keyOf(node)) ?? 0) > 1,
  }))
}

/** A name with no letters or digits (×, ⋮, ☰, +) does not tell the agent what the control does. */
export function isIconOnlyName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === '') return true
  return !/[\p{L}\p{N}]/u.test(trimmed) && trimmed.length <= 3
}

/** The icon a control shows, in plain words ("heart", "close modal"), when it can be told. */
export function iconName(node: ControlHintInput): string | undefined {
  const glyph = glyphName(node.name)
  const candidates: Array<string | undefined> = [
    node.svgTitle,
    node.iconText,
    fragmentName(node.svgUseHref),
    ...(node.iconClasses ?? []).map(iconFromClassList),
    node.imgAlt,
    fileBaseName(node.imgSrc ?? node.attributes?.src),
    node.attributes?.title,
    node.attributes?.['data-testid'] ?? node.attributes?.['data-test-id'],
    node.attributes?.['data-icon'],
    iconFromClassList(node.attributes?.class ?? ''),
    node.attributes?.name,
    node.attributes?.id,
    glyph,
  ]
  for (const candidate of candidates) {
    const word = humanize(candidate)
    if (word) return word
  }
  return undefined
}

/** Picks the icon name out of a class list: "fa-solid fa-heart fa-lg" → "heart". */
export function iconFromClassList(classList: string): string | undefined {
  for (const cls of classList.split(/\s+/)) {
    const match = ICON_CLASS_PREFIX.exec(cls.toLowerCase())
    const rest = match?.[1]
    if (rest && !ICON_MODIFIER.test(rest)) return rest
  }
  return undefined
}

const GLYPHS: Record<string, string> = {
  '×': 'close',
  '✕': 'close',
  '✖': 'close',
  '✗': 'close',
  '⨯': 'close',
  '☰': 'menu',
  '≡': 'menu',
  '⋮': 'more',
  '⋯': 'more',
  '…': 'more',
  '+': 'add',
  '＋': 'add',
  '−': 'remove',
  '-': 'remove',
  '‹': 'previous',
  '«': 'previous',
  '←': 'previous',
  '›': 'next',
  '»': 'next',
  '→': 'next',
  '↑': 'up',
  '↓': 'down',
  '★': 'star',
  '☆': 'star',
  '♥': 'heart',
  '♡': 'heart',
  '⚙': 'settings',
  '🔍': 'search',
  '🗑': 'delete',
  '✎': 'edit',
  '✏': 'edit',
}

function glyphName(name: string): string | undefined {
  const trimmed = name.trim()
  return trimmed ? GLYPHS[trimmed] : undefined
}

function fragmentName(href: string | undefined): string | undefined {
  if (!href) return undefined
  const hash = href.lastIndexOf('#')
  if (hash >= 0) return href.slice(hash + 1)
  return fileBaseName(href)
}

function fileBaseName(src: string | undefined): string | undefined {
  if (!src || src.startsWith('data:')) return undefined
  const path = src.split(/[?#]/)[0] ?? ''
  const base = path.split('/').pop() ?? ''
  // Drop the extension and bundler content hashes: "heart.3f9a1c.svg" → "heart".
  return base.replace(/\.[a-z0-9]+$/i, '').replace(/[.-][0-9a-f]{6,}$/i, '')
}

/** "btn-close" → "close", "addToCart" → "add to cart"; '' when nothing meaningful is left. */
function humanize(value: string | undefined): string | undefined {
  if (!value) return undefined
  const words = value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !GENERIC_WORDS.has(word) && !/^\d+$/.test(word))
  const joined = words.join(' ')
  return joined ? joined.slice(0, MAX_ICON_CHARS) : undefined
}

function clean(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > max
    ? `${collapsed.slice(0, max - 1).trimEnd()}…`
    : collapsed
}

/**
 * Runtime.callFunctionOn body that gathers a ControlHintInput (minus role, name
 * and duplicateName) for `this` element. Read-only: it inspects the DOM and
 * returns plain data.
 */
export const ICON_HINT_COLLECTOR = `function(){
  var el=this; var out={attributes:{},iconClasses:[]};
  ['class','id','data-testid','data-test-id','data-icon','title','name','href','src','alt'].forEach(function(n){
    var v=el.getAttribute&&el.getAttribute(n); if(v)out.attributes[n]=String(v).slice(0,200);
  });
  var use=el.querySelector&&el.querySelector('svg use');
  if(use){out.svgUseHref=use.getAttribute('href')||use.getAttribute('xlink:href')||undefined;}
  var svg=el.tagName&&el.tagName.toLowerCase()==='svg'?el:(el.querySelector&&el.querySelector('svg'));
  if(svg){var t=svg.querySelector('title');out.svgTitle=(t&&t.textContent)||svg.getAttribute('aria-label')||undefined;
    var sc=svg.getAttribute('class');if(sc)out.iconClasses.push(sc);
    var di=svg.getAttribute('data-icon');if(di)out.iconClasses.push('icon-'+di);}
  var icons=el.querySelectorAll?el.querySelectorAll('i,span[class*="icon"],span[class*="material"]'):[];
  for(var i=0;i<icons.length&&i<4;i++){var c=icons[i].getAttribute('class');if(c)out.iconClasses.push(c);
    if(/material/.test(c||'')&&icons[i].textContent)out.iconText=icons[i].textContent.trim().slice(0,40);}
  var img=el.tagName&&el.tagName.toLowerCase()==='img'?el:(el.querySelector&&el.querySelector('img'));
  if(img){out.imgSrc=img.getAttribute('src')||undefined;out.imgAlt=img.getAttribute('alt')||undefined;}
  var row=el.closest&&el.closest('tr,li,[role=row],[role=listitem],article,[class*="card"],[class*="item"],[class*="row"]');
  if(row&&row!==el){var own=(el.innerText||'').trim();var txt=(row.innerText||row.textContent||'').replace(/\\s+/g,' ').trim();
    if(own)txt=txt.split(own).join(' ').replace(/\\s+/g,' ').trim();out.containerText=txt.slice(0,200);}
  return out;
}`
