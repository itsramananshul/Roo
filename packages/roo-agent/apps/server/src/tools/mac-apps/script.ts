/**
 * The JXA program behind `mac_apps`, and the typed request builders for it.
 *
 * One `osascript -l JavaScript` run per action. The request is one JSON
 * argument (never interpolated into the source). Reads and presses go
 * straight to the macOS Accessibility C API (AXUIElement*) through the JXA
 * ObjC bridge: that needs only the Accessibility permission and is two orders
 * of magnitude faster than walking System Events (a 330-node menu bar takes
 * ~60 ms instead of ~13 s). Keystrokes go through System Events (layout-aware),
 * which additionally needs the Automation permission for System Events.
 * Clicks and scrolls are CGEvents posted at screen points.
 *
 * Elements are addressed by a root (an app window, matched by title then
 * index, or the menu bar) plus a path of AXChildren indices. Before acting,
 * the script checks the element still has the role and title the agent saw,
 * so a stale ref fails instead of pressing something else.
 *
 * Safety checks that need live state (secure text fields, the frontmost app
 * for keystrokes) are repeated inside the script, right before the action.
 */

import { runJxa } from '@roo/browser-mcp/tools/native-prompt-ax'

export type ElementRoot =
  | {
      kind: 'window'
      index: number
      title?: string
      frame?: { x: number; y: number; w: number; h: number }
    }
  | { kind: 'menubar' }

export interface ElementAddress {
  pid: number
  root: ElementRoot
  path: number[]
  role: string
  title?: string
  frame?: { x: number; y: number; w: number; h: number }
}

export type ScriptRequest =
  | { mode: 'check' }
  | { mode: 'apps' }
  | {
      mode: 'tree'
      pid: number
      window?: number | string
      under?: { root: ElementRoot; path: number[] }
      menus: boolean
      maxNodes: number
      maxDepth: number
      maxMenuNodes: number
    }
  | {
      mode: 'act'
      target: ElementAddress
      op:
        | 'press'
        | 'click'
        | 'set_value'
        | 'select'
        | 'scroll'
        | 'focus'
        | 'info'
      value?: string
      button?: 'left' | 'right'
      count?: number
      dy?: number
      dx?: number
    }
  | { mode: 'hit'; x: number; y: number }
  /** Whether a window of the apps with hidden pages is on the screen. */
  | { mode: 'pages_on_screen' }
  | {
      mode: 'click_at'
      x: number
      y: number
      button: 'left' | 'right'
      count: number
      expect?: { pid: number; role: string; title: string }
    }
  | { mode: 'scroll_at'; x: number; y: number; dx: number; dy: number }
  | { mode: 'menu'; pid: number; path: string[] }
  | {
      mode: 'keys'
      pid?: number
      blocked: string[]
      text?: string
      key?: { code?: number; char?: string; modifiers: string[] }
    }
  | { mode: 'focused'; pid?: number }
  | { mode: 'resolve_app'; name?: string; bundleId?: string; target?: string }
  | { mode: 'window_id'; pid: number; window?: number | string }
  | {
      mode: 'find'
      pid: number
      title?: string
      role?: string
      maxNodes: number
    }

/** With any request: the apps (bundle ids) whose page windows stay unseen. */
export interface HiddenWindows {
  hidePagesOf?: readonly string[]
}

export const MAC_APPS_SCRIPT = String.raw`
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
function run(argv) {
  var req = JSON.parse(argv[0]);
  HIDDEN = req.hidePagesOf || [];
  ObjC.bindFunction('AXIsProcessTrusted', ['bool', []]);
  ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
  ObjC.bindFunction('AXUIElementCreateSystemWide', ['id', []]);
  ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);
  ObjC.bindFunction('AXUIElementCopyMultipleAttributeValues', ['int', ['id', 'id', 'int', 'id*']]);
  ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
  ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']]);
  ObjC.bindFunction('AXUIElementCopyElementAtPosition', ['int', ['id', 'float', 'float', 'id*']]);
  ObjC.bindFunction('AXUIElementGetPid', ['int', ['id', 'int*']]);
  ObjC.bindFunction('CFEqual', ['bool', ['id', 'id']]);
  ObjC.bindFunction('CGWindowListCopyWindowInfo', ['id', ['int', 'int']]);
  ObjC.bindFunction('CGEventCreateScrollWheelEvent2', ['id', ['id', 'int', 'int', 'int', 'int', 'int']]);
  ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
  if (req.mode === 'check') {
    var f = $.NSScreen.mainScreen.frame;
    return JSON.stringify({ trusted: $.AXIsProcessTrusted(), screenCapture: $.CGPreflightScreenCaptureAccess(), screen: { w: Number(f.size.width), h: Number(f.size.height) } });
  }
  if (req.mode !== 'resolve_app' && !$.AXIsProcessTrusted()) return JSON.stringify({ error: 'accessibility' });
  try { return JSON.stringify(handle(req)); }
  catch (e) { return JSON.stringify({ error: 'script', detail: String(e) }); }
}

var HIDDEN = [];
var T = null;
function types() {
  if (!T) T = { str: String($.CFStringGetTypeID()), bool: String($.CFBooleanGetTypeID()), num: String($.CFNumberGetTypeID()), ax: String($.AXValueGetTypeID()), el: String($.AXUIElementGetTypeID()), arr: String($.CFArrayGetTypeID()) };
  return T;
}
var MAX_STR = 400;
function clip(s) { s = String(s); return s.length > MAX_STR ? s.slice(0, MAX_STR) + '…' : s; }
function conv(v) {
  if (v === undefined || v === null) return null;
  var id;
  try { id = String($.CFGetTypeID(v)); } catch (e) { return null; }
  var t = types();
  if (id === t.str) return clip(ObjC.unwrap(v));
  if (id === t.bool || id === t.num) return ObjC.unwrap(v);
  if (id === t.el) return { element: v };
  if (id === t.arr) return { array: v };
  if (id === t.ax) {
    var d = v.description.js;
    if (d.indexOf('kAXValueAXErrorType') >= 0) return null;
    var m = /x:(-?[\d.]+) y:(-?[\d.]+)/.exec(d), n = /w:(-?[\d.]+) h:(-?[\d.]+)/.exec(d);
    var r = /location:(-?\d+) len:(-?\d+)/.exec(d);
    if (m && n) return { x: +m[1], y: +m[2], w: +n[1], h: +n[2] };
    if (m) return { x: +m[1], y: +m[2] };
    if (n) return { w: +n[1], h: +n[2] };
    if (r) return { location: +r[1], length: +r[2] };
    return null;
  }
  try { if (v.isKindOfClass($.NSAttributedString)) return clip(v.string.js); } catch (e) {}
  try { if (v.isKindOfClass($.NSURL)) return clip(v.absoluteString.js); } catch (e) {}
  return null;
}
function attr(el, name) {
  var r = Ref();
  if ($.AXUIElementCopyAttributeValue(el, $(name), r) !== 0) return null;
  return conv(r[0]);
}
function rawAttr(el, name) {
  var r = Ref();
  if ($.AXUIElementCopyAttributeValue(el, $(name), r) !== 0) return null;
  return r[0];
}
function list(v) {
  if (!v || !v.array) return [];
  var a = v.array, out = [], n = Number(a.count);
  for (var i = 0; i < n; i++) out.push(a.objectAtIndex(i));
  return out;
}
function children(el) { return list(attr(el, 'AXChildren')); }
var INFO = ['AXRole', 'AXSubrole', 'AXTitle', 'AXDescription', 'AXValue', 'AXEnabled', 'AXFocused', 'AXPosition', 'AXSize', 'AXPlaceholderValue', 'AXSelected', 'AXHelp'];
function info(el) {
  var r = Ref(), out = {};
  if ($.AXUIElementCopyMultipleAttributeValues(el, $(INFO), 0, r) !== 0 || !r[0]) return { role: '' };
  var a = r[0];
  var vals = [];
  for (var i = 0; i < INFO.length; i++) vals.push(conv(a.objectAtIndex(i)));
  out.role = typeof vals[0] === 'string' ? vals[0] : '';
  if (typeof vals[1] === 'string') out.subrole = vals[1];
  if (typeof vals[2] === 'string' && vals[2]) out.title = vals[2];
  if (typeof vals[3] === 'string' && vals[3]) out.description = vals[3];
  var secure = out.subrole === 'AXSecureTextField' || out.role === 'AXSecureTextField';
  if (!secure && vals[4] !== null && typeof vals[4] !== 'object') out.value = vals[4];
  if (vals[5] === false) out.enabled = false;
  if (vals[6] === true) out.focused = true;
  if (vals[7] && typeof vals[7].x === 'number') { out.x = Math.round(vals[7].x); out.y = Math.round(vals[7].y); }
  if (vals[8] && typeof vals[8].w === 'number') { out.w = Math.round(vals[8].w); out.h = Math.round(vals[8].h); }
  if (typeof vals[9] === 'string' && vals[9]) out.placeholder = vals[9];
  if (vals[10] === true) out.selected = true;
  if (typeof vals[11] === 'string' && vals[11]) out.help = vals[11];
  return out;
}
function label(i) { return i.title || i.description || i.help || (typeof i.value === 'string' ? i.value : '') || ''; }
function namedLabel(i) { return i.title || i.description || i.help || ''; }
function runningApp(pid) { return $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid); }
function appInfo(pid) {
  var a = runningApp(pid);
  if (!a || a.isNil()) return null;
  return { pid: pid, name: a.localizedName.isNil() ? '' : a.localizedName.js, bundleId: a.bundleIdentifier.isNil() ? '' : a.bundleIdentifier.js, active: !!a.active, hidden: !!a.hidden };
}
function frontPid() {
  var f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  return f && !f.isNil() ? Number(f.processIdentifier) : 0;
}
function hidesPages(pid) {
  var a = HIDDEN.length ? appInfo(pid) : null;
  return !!a && HIDDEN.indexOf(a.bundleId) >= 0;
}
// A window with pages in it, not a dialog, a panel or a small one of its own.
function isPageWindow(w) { var s = attr(w, 'AXSubrole'); return !s || s === 'AXStandardWindow' || s === 'AXFullScreenWindow'; }
// Whether el shows something of a page window. What the app asks there in a
// sheet stays in reach.
function onHiddenPage(el) {
  if (!hidesPages(pidOf(el))) return false;
  var up = withParents(el);
  for (var i = 0; i < up.length; i++) {
    var role = attr(up[i], 'AXRole');
    if (role === 'AXSheet') return false;
    if (role === 'AXWindow') return isPageWindow(up[i]);
  }
  return true;
}
function windowsOf(app) {
  var ws = list(attr(app, 'AXWindows'));
  if (!HIDDEN.length || !hidesPages(pidOf(app))) return ws;
  var out = [];
  for (var i = 0; i < ws.length; i++) {
    if (!isPageWindow(ws[i])) { out.push(ws[i]); continue; }
    var inside = children(ws[i]);
    for (var j = 0; j < inside.length; j++) if (attr(inside[j], 'AXRole') === 'AXSheet') out.push(inside[j]);
  }
  return out;
}
function pickWindow(app, want) {
  var ws = windowsOf(app);
  if (!ws.length) return null;
  if (typeof want === 'string') {
    var lower = want.toLowerCase();
    for (var i = 0; i < ws.length; i++) {
      var t = String(attr(ws[i], 'AXTitle') || '');
      if (t === want) return { el: ws[i], index: i, title: t };
    }
    for (var j = 0; j < ws.length; j++) {
      var t2 = String(attr(ws[j], 'AXTitle') || '');
      if (t2.toLowerCase().indexOf(lower) >= 0) return { el: ws[j], index: j, title: t2 };
    }
    return null;
  }
  var idx = typeof want === 'number' ? want : 0;
  if (idx < 0 || idx >= ws.length) return null;
  return { el: ws[idx], index: idx, title: String(attr(ws[idx], 'AXTitle') || '') };
}
function frameOf(i) {
  return typeof i.x === 'number' && typeof i.y === 'number' && typeof i.w === 'number' && typeof i.h === 'number'
    ? { x: i.x, y: i.y, w: i.w, h: i.h } : undefined;
}
function resolveRoot(app, root) {
  if (root.kind === 'menubar') { var mb = hidesPages(pidOf(app)) ? null : rawAttr(app, 'AXMenuBar'); return mb ? { el: mb, ambiguous: false } : null; }
  var ws = windowsOf(app);
  if (root.title) {
    var hits = [];
    for (var i = 0; i < ws.length; i++) if (String(attr(ws[i], 'AXTitle') || '') === root.title) hits.push(i);
    if (hits.length === 1) return { el: ws[hits[0]], index: hits[0], ambiguous: false };
    if (hits.length > 1) {
      if (root.frame) {
        var bestIndex = -1, bestDiff = 9;
        for (var h = 0; h < hits.length; h++) {
          var hi = info(ws[hits[h]]);
          if (!frameMatches(hi, root.frame)) continue;
          var d = Math.abs(hi.x - root.frame.x) + Math.abs(hi.y - root.frame.y) + Math.abs(hi.w - root.frame.w) + Math.abs(hi.h - root.frame.h);
          if (d < bestDiff) { bestDiff = d; bestIndex = hits[h]; }
        }
        if (bestIndex >= 0) return { el: ws[bestIndex], index: bestIndex, ambiguous: false };
        return null;
      }
      if (hits.indexOf(root.index) >= 0) return { el: ws[root.index], index: root.index, ambiguous: true };
      return null;
    }
    return null;
  }
  if (root.index < ws.length) {
    var chosen = String(attr(ws[root.index], 'AXTitle') || ''), same = 0;
    for (var s = 0; s < ws.length; s++) if (String(attr(ws[s], 'AXTitle') || '') === chosen) same++;
    return { el: ws[root.index], index: root.index, ambiguous: same > 1 };
  }
  return null;
}
function walkPath(el, path) {
  for (var i = 0; i < path.length; i++) {
    var kids = children(el);
    if (path[i] >= kids.length) return null;
    el = kids[path[i]];
  }
  return el;
}
function frameMatches(i, f) {
  return typeof i.x === 'number' && typeof i.y === 'number' && typeof i.w === 'number' && typeof i.h === 'number' &&
    Math.abs(i.x - f.x) <= 1 && Math.abs(i.y - f.y) <= 1 && Math.abs(i.w - f.w) <= 1 && Math.abs(i.h - f.h) <= 1;
}
function resolveTarget(t) {
  var app = $.AXUIElementCreateApplication(t.pid);
  var root = resolveRoot(app, t.root);
  if (!root) return { stale: 'window' };
  var el = walkPath(root.el, t.path);
  if (!el) return { stale: 'path' };
  var i = info(el);
  // Rows, cells and popups are often known only by their value, so it counts.
  // No title is sent for a text field known only by the text in it.
  if (i.role !== t.role || (t.title !== undefined && t.title !== null && (t.title ? label(i) : namedLabel(i)) !== t.title)) return { stale: 'changed', now: i };
  if (t.frame && root.ambiguous && !frameMatches(i, t.frame)) return { stale: 'moved', now: i };
  return { el: el, info: i, app: app, root: root.el, window: t.root.kind === 'window' ? root.el : null };
}
// Controls whose value is their state, so a press may change it. What a row,
// cell or text shows is its content: another value there is another item.
var STATE_ROLES = ['AXButton', 'AXCheckBox', 'AXRadioButton', 'AXPopUpButton', 'AXMenuButton', 'AXDisclosureTriangle'];
function placeOf(el, path) {
  var out = [], kids = [];
  for (var i = 0; i < path.length; i++) {
    kids = children(el);
    out.push(kids.length);
    if (path[i] >= kids.length) return null;
    el = kids[path[i]];
  }
  // The texts next to it, such as the name in the same row. Other controls may
  // change with it, like the rest of a radio group.
  for (var j = 0; j < kids.length && j < 40; j++) {
    if (j === path[path.length - 1]) continue;
    var beside = info(kids[j]);
    if (STATE_ROLES.indexOf(beside.role) < 0) out.push(label(beside));
  }
  return { el: el, around: JSON.stringify(out) };
}
// Runs act and adds the label the element has now, if only its value named it.
// Not when it is another element, a list on the way to it got longer or
// shorter, or other texts stand beside it: apps reuse the elements of a list
// for other items.
function withNewLabel(t, path, act) {
  var before = !namedLabel(t.info) && STATE_ROLES.indexOf(t.info.role) >= 0 ? placeOf(t.root, path) : null;
  var done = act();
  if (!before || done.error || done.unanswered) return done;
  delay(0.05);
  var after = placeOf(t.root, path);
  if (after && after.around === before.around && $.CFEqual(after.el, t.el)) done.label = label(info(after.el));
  return done;
}
function activate(pid) {
  if (frontPid() === pid) return true;
  var a = runningApp(pid);
  if (a && !a.isNil()) a.activateWithOptions(2);
  for (var i = 0; i < 20 && frontPid() !== pid; i++) delay(0.05);
  if (frontPid() !== pid) {
    try { Application('System Events').processes.whose({ unixId: pid })[0].frontmost = true; } catch (e) {}
    for (var j = 0; j < 20 && frontPid() !== pid; j++) delay(0.05);
  }
  return frontPid() === pid;
}
function mouse(type, x, y, btn, clickState) {
  var e = $.CGEventCreateMouseEvent($(), type, { x: x, y: y }, btn);
  if (clickState) $.CGEventSetIntegerValueField(e, 1, clickState);
  $.CGEventPost(0, e);
}
function clickAt(x, y, button, count) {
  var right = button === 'right';
  mouse(5, x, y, 0, 0);
  delay(0.03);
  for (var c = 1; c <= (count || 1); c++) {
    mouse(right ? 3 : 1, x, y, right ? 1 : 0, c);
    delay(0.02);
    mouse(right ? 4 : 2, x, y, right ? 1 : 0, c);
    delay(0.03);
  }
}
function scrollAt(x, y, dx, dy) {
  mouse(5, x, y, 0, 0);
  delay(0.03);
  var e = $.CGEventCreateScrollWheelEvent2($(), 1, 2, Math.round(dy), Math.round(dx), 0);
  $.CGEventPost(0, e);
}
function centre(i) { return (typeof i.x === 'number' && typeof i.w === 'number' && i.w > 0 && i.h > 0) ? { x: Math.round(i.x + i.w / 2), y: Math.round(i.y + i.h / 2) } : null; }
function elementAt(x, y) {
  var r = Ref();
  return $.AXUIElementCopyElementAtPosition($.AXUIElementCreateSystemWide(), x, y, r) === 0 && r[0] ? r[0] : null;
}
function pidOf(el) { var r = Ref(); $.AXUIElementGetPid(el, r); return Number(r[0]); }
function withParents(el) {
  var out = [];
  for (var p = el; p && out.length < 100; p = rawAttr(p, 'AXParent')) out.push(p);
  return out;
}
// Whether a click at c, where hit is on top, reaches el: hit is el or a part
// of it. Some apps only report the container; that counts while c is not
// scrolled out of it.
function reaches(hit, el, c) {
  if (!hit) return false;
  var up = withParents(hit);
  for (var i = 0; i < up.length; i++) if ($.CFEqual(up[i], el)) return true;
  var around = withParents(el);
  for (var j = 1; j < around.length; j++) {
    var box = info(around[j]);
    if ((box.role === 'AXScrollArea' || box.role === 'AXWindow') && (c.x < box.x || c.y < box.y || c.x >= box.x + box.w || c.y >= box.y + box.h)) return false;
    if ($.CFEqual(around[j], hit)) return true;
    if (box.role === 'AXWindow') return false;
  }
  return false;
}
// A click lands on whatever is on top at that point, so make sure that is the
// element before clicking: bring its window up, else click nothing.
function clickElement(t, pid, c, button, count) {
  var front = activate(pid), hit = elementAt(c.x, c.y);
  if (!reaches(hit, t.el, c)) {
    if (t.window) $.AXUIElementPerformAction(t.window, $('AXRaise'));
    for (var i = 0; i < 10 && !reaches(hit, t.el, c); i++) { delay(0.1); hit = elementAt(c.x, c.y); }
    if (!reaches(hit, t.el, c)) return { error: 'covered', at: c, now: hit && !onHiddenPage(hit) ? info(hit) : null, app: hit ? appInfo(pidOf(hit)) : null };
  }
  clickAt(c.x, c.y, button, count);
  return { did: 'click', at: c, frontmost: front, info: t.info };
}
function isSecure(i) { return !!i && (i.subrole === 'AXSecureTextField' || i.role === 'AXSecureTextField'); }
function axErr(code) { return { error: 'ax', code: code }; }
// AXPress on el, or the error. -25204 means the app got the press but did not
// answer in time, as while the press shows a modal dialog: never press again.
function pressed(el, done) {
  var code = $.AXUIElementPerformAction(el, $('AXPress'));
  if (code === -25204) done.unanswered = true;
  return code === 0 || code === -25204 ? done : axErr(code);
}

function walkTree(el, depth, budget, maxDepth, path) {
  var node = info(el);
  if (depth === 0) node.path = path;
  budget.count++;
  if (depth >= maxDepth) { if (children(el).length) { node.more = true; budget.truncated = true; } return node; }
  var kids = children(el);
  if (!kids.length) return node;
  node.c = [];
  for (var i = 0; i < kids.length; i++) {
    if (budget.count >= budget.max) { node.more = true; budget.truncated = true; break; }
    node.c.push(walkTree(kids[i], depth + 1, budget, maxDepth, path.concat([i])));
  }
  return node;
}

function bundleAt(url) {
  if (!url || url.isNil()) return null;
  var b = $.NSBundle.bundleWithURL(url);
  var bid = b && !b.isNil() && !b.bundleIdentifier.isNil() ? b.bundleIdentifier.js : '';
  return { path: url.path.js, bundleId: bid, name: url.lastPathComponent.js.replace(/\.app$/, '') };
}
function handle(req) {
  if (req.mode === 'resolve_app') {
    var ws0 = $.NSWorkspace.sharedWorkspace, out0 = {};
    if (req.bundleId) out0.app = bundleAt(ws0.URLForApplicationWithBundleIdentifier(req.bundleId));
    else if (req.name) { var p0 = ws0.fullPathForApplication(req.name); out0.app = p0 && !p0.isNil() ? bundleAt($.NSURL.fileURLWithPath(p0)) : null; }
    if (req.target) {
      var u0 = /^[a-z][a-z0-9+.-]*:/i.test(req.target) ? $.NSURL.URLWithString(req.target) : $.NSURL.fileURLWithPath(req.target);
      out0.handler = u0 && !u0.isNil() ? bundleAt(ws0.URLForApplicationToOpenURL(u0)) : null;
    }
    return out0;
  }
  if (req.mode === 'apps') {
    var apps = $.NSWorkspace.sharedWorkspace.runningApplications, n = Number(apps.count), out = [], front = frontPid();
    for (var i = 0; i < n; i++) {
      var a = apps.objectAtIndex(i);
      if (Number(a.activationPolicy) !== 0) continue;
      var pid = Number(a.processIdentifier);
      var entry = { pid: pid, name: a.localizedName.isNil() ? '' : a.localizedName.js, bundleId: a.bundleIdentifier.isNil() ? '' : a.bundleIdentifier.js, frontmost: pid === front, hidden: !!a.hidden, windows: [] };
      if (hidesPages(pid)) entry.pagesHidden = true;
      var ws = windowsOf($.AXUIElementCreateApplication(pid));
      for (var w = 0; w < ws.length && w < 30; w++) {
        var wi = info(ws[w]);
        entry.windows.push({ index: w, title: wi.title || '', subrole: wi.subrole || '', minimized: attr(ws[w], 'AXMinimized') === true, main: attr(ws[w], 'AXMain') === true });
      }
      out.push(entry);
    }
    return { apps: out };
  }
  if (req.mode === 'tree') {
    var ai = appInfo(req.pid);
    if (!ai) return { error: 'no-process' };
    var app = $.AXUIElementCreateApplication(req.pid);
    var res = { app: ai, windows: [] };
    if (hidesPages(req.pid)) { res.pagesHidden = true; req.menus = false; }
    var ws2 = windowsOf(app);
    for (var k = 0; k < ws2.length && k < 30; k++) res.windows.push(String(attr(ws2[k], 'AXTitle') || ''));
    var budget = { count: 0, max: req.maxNodes, truncated: false };
    if (req.under) {
      var r0 = resolveRoot(app, req.under.root);
      var start = r0 ? walkPath(r0.el, req.under.path) : null;
      if (!start) return { error: 'stale' };
      res.root = req.under.root.kind === 'window' ? { kind: 'window', index: r0.index, title: String(attr(r0.el, 'AXTitle') || '') } : { kind: 'menubar' };
      if (res.root.kind === 'window') { var rf0 = frameOf(info(r0.el)); if (rf0) res.root.frame = rf0; }
      res.node = walkTree(start, 0, budget, req.maxDepth, req.under.path);
    } else {
      var pw = pickWindow(app, req.window);
      if (pw) {
        res.root = { kind: 'window', index: pw.index, title: pw.title };
        var rf1 = frameOf(info(pw.el)); if (rf1) res.root.frame = rf1;
        res.node = walkTree(pw.el, 0, budget, req.maxDepth, []);
      }
    }
    res.truncated = budget.truncated;
    if (req.menus) {
      var mb = rawAttr(app, 'AXMenuBar');
      if (mb) {
        var mbudget = { count: 0, max: req.maxMenuNodes, truncated: false };
        res.menubar = walkTree(mb, 0, mbudget, 3, []);
        res.menusTruncated = mbudget.truncated;
      }
    }
    return res;
  }
  if (req.mode === 'act') {
    var t = resolveTarget(req.target);
    if (t.stale) return { error: 'stale', reason: t.stale, now: t.now || null };
    var el = t.el, inf = t.info, c = centre(inf);
    if (req.op === 'info') return { did: 'info', info: inf };
    if ((req.op === 'set_value' || req.op === 'focus') && isSecure(inf)) return { refused: 'secure', info: inf };
    if (req.op === 'press') {
      return withNewLabel(t, req.target.path, function () {
        var press = pressed(el, { did: 'AXPress', info: inf });
        // Click only when the element has no press: anything else may have worked.
        if (!c || [-25205, -25206, -25208].indexOf(press.code) < 0) return press;
        return clickElement(t, req.target.pid, c, 'left', 1);
      });
    }
    if (req.op === 'click') {
      if (!c) return { error: 'no-frame', info: inf };
      return withNewLabel(t, req.target.path, function () { return clickElement(t, req.target.pid, c, req.button || 'left', req.count || 1); });
    }
    if (req.op === 'focus') {
      var fc = $.AXUIElementSetAttributeValue(el, $('AXFocused'), $.NSNumber.numberWithBool(true));
      return fc === 0 ? { did: 'focus', info: inf } : axErr(fc);
    }
    if (req.op === 'set_value') {
      $.AXUIElementSetAttributeValue(el, $('AXFocused'), $.NSNumber.numberWithBool(true));
      var sc = $.AXUIElementSetAttributeValue(el, $('AXValue'), $(req.value));
      if (sc !== 0) return axErr(sc);
      var after = attr(el, 'AXValue');
      return { did: 'set_value', after: typeof after === 'string' ? after : null, info: inf };
    }
    if (req.op === 'scroll') {
      if (!c) return { error: 'no-frame', info: inf };
      scrollAt(c.x, c.y, req.dx || 0, req.dy || 0);
      return { did: 'scroll', at: c, info: inf };
    }
    if (req.op === 'select') {
      var role = inf.role;
      if (role === 'AXRow' || role === 'AXCell' || role === 'AXOutlineRow' || role === 'AXStaticText' && req.value === undefined) {
        var target = el;
        if (role !== 'AXRow') { var p = rawAttr(el, 'AXParent'); while (p && attr(p, 'AXRole') !== 'AXRow') p = rawAttr(p, 'AXParent'); if (p) target = p; }
        var selc = $.AXUIElementSetAttributeValue(target, $('AXSelected'), $.NSNumber.numberWithBool(true));
        return selc === 0 ? { did: 'select-row', info: inf } : axErr(selc);
      }
      if (role === 'AXPopUpButton' || role === 'AXComboBox' || role === 'AXMenuButton') {
        if (req.value === undefined) return { error: 'need-value', info: inf };
        $.AXUIElementPerformAction(el, $('AXPress'));
        delay(0.25);
        var menus = children(el), items = [], hit = null;
        for (var m = 0; m < menus.length; m++) {
          var mk = children(menus[m]);
          for (var q = 0; q < mk.length; q++) {
            var mi = info(mk[q]);
            if (mi.role !== 'AXMenuItem' || !mi.title) continue;
            items.push(mi.title);
            if (!hit && mi.title === req.value) hit = { el: mk[q], info: mi };
          }
        }
        if (!hit || hit.info.enabled === false) {
          for (var z = 0; z < menus.length; z++) $.AXUIElementPerformAction(menus[z], $('AXCancel'));
          return { error: hit ? 'disabled' : 'no-option', options: items.slice(0, 80), info: inf };
        }
        return pressed(hit.el, { did: 'select-option', option: hit.info.title, info: inf });
      }
      if (role === 'AXRadioButton' || role === 'AXCheckBox' || role === 'AXTab' || role === 'AXMenuItem') {
        return withNewLabel(t, req.target.path, function () { return pressed(el, { did: 'AXPress', info: inf }); });
      }
      var gs = $.AXUIElementSetAttributeValue(el, $('AXSelected'), $.NSNumber.numberWithBool(true));
      return gs === 0 ? { did: 'select', info: inf } : axErr(gs);
    }
    return { error: 'unknown-op' };
  }
  if (req.mode === 'hit' || req.mode === 'click_at') {
    var he = elementAt(req.x, req.y);
    if (he && onHiddenPage(he)) return { refused: 'private-window' };
    var hi = he ? info(he) : null, hpid = he ? pidOf(he) : 0;
    var happ = hpid ? appInfo(hpid) : null;
    if (req.mode === 'hit') return { hit: hi, app: happ };
    if (req.expect && (!hi || hpid !== req.expect.pid || hi.role !== req.expect.role || label(hi) !== req.expect.title)) return { error: 'stale', reason: 'changed', now: hi };
    clickAt(req.x, req.y, req.button, req.count);
    return { did: 'click', at: { x: req.x, y: req.y }, hit: hi, app: happ };
  }
  if (req.mode === 'scroll_at') {
    scrollAt(req.x, req.y, req.dx, req.dy);
    return { did: 'scroll', at: { x: req.x, y: req.y } };
  }
  if (req.mode === 'menu') {
    var ma = appInfo(req.pid);
    if (!ma) return { error: 'no-process' };
    // Its menus list the open windows and tabs.
    if (hidesPages(req.pid)) return { refused: 'private-window' };
    activate(req.pid);
    var bar = rawAttr($.AXUIElementCreateApplication(req.pid), 'AXMenuBar');
    if (!bar) return { error: 'no-menubar' };
    var norm = function (s) { return String(s || '').replace(/\.\.\./g, '…').replace(/\s+/g, ' ').trim().toLowerCase(); };
    var level = children(bar), resolved = [], cur = null;
    for (var s = 0; s < req.path.length; s++) {
      var found = null, titles = [];
      for (var u = 0; u < level.length; u++) {
        var li = info(level[u]);
        if (!li.title) continue;
        titles.push(li.title);
        if (!found && norm(li.title) === norm(req.path[s])) found = { el: level[u], info: li };
      }
      if (!found) return { error: 'no-menu-item', level: s, resolved: resolved, options: titles.slice(0, 80) };
      resolved.push(found.info.title);
      cur = found;
      if (s < req.path.length - 1) {
        var sub = children(found.el);
        level = sub.length ? children(sub[0]) : [];
      }
    }
    if (cur.info.enabled === false) return { error: 'disabled', resolved: resolved };
    return pressed(cur.el, { did: 'menu', resolved: resolved, app: ma });
  }
  if (req.mode === 'focused' || req.mode === 'keys') {
    if (req.pid) {
      if (!appInfo(req.pid)) return { error: 'no-process' };
      if (!activate(req.pid)) return { error: 'not-frontmost', front: appInfo(frontPid()) };
    }
    var readFocus = function () {
      var fp = frontPid();
      var fa = fp ? appInfo(fp) : null;
      var fe = fp ? rawAttr($.AXUIElementCreateApplication(fp), 'AXFocusedUIElement') : null;
      var unseen = fp && hidesPages(fp) && (!fe || onHiddenPage(fe));
      var fi = fe && !unseen ? info(fe) : null;
      return { fa: fa, fi: fi, unseen: unseen };
    };
    var focus = readFocus();
    if (focus.unseen) return { refused: 'private-window', front: focus.fa };
    if (req.mode === 'focused') return { front: focus.fa, focused: focus.fi };
    if (focus.fa && req.blocked.indexOf(focus.fa.bundleId) >= 0) return { refused: 'blocked-app', front: focus.fa };
    var typing = req.text !== undefined || (req.key && req.key.char && req.key.modifiers.indexOf('command down') < 0 && req.key.modifiers.indexOf('control down') < 0);
    if (typing && isSecure(focus.fi)) return { refused: 'secure', front: focus.fa, focused: focus.fi };
    var se = Application('System Events');
    if (req.text !== undefined) {
      var text = String(req.text), buf = '', needCheck = false, typed = 0;
      var checkReady = function () {
        if (!needCheck) return null;
        needCheck = false;
        var now = readFocus();
        if (now.unseen) return { refused: 'private-window', front: now.fa, typed: typed };
        if (now.fa && req.blocked.indexOf(now.fa.bundleId) >= 0) return { refused: 'blocked-app', front: now.fa, typed: typed };
        if (isSecure(now.fi)) return { refused: 'secure', front: now.fa, focused: now.fi, typed: typed };
        focus = now;
        return null;
      };
      var flush = function () {
        var bad = checkReady();
        if (bad) return bad;
        if (!buf) return null;
        se.keystroke(buf);
        typed += buf.length;
        buf = '';
        return null;
      };
      for (var ti = 0; ti < text.length; ti++) {
        var ch = text.charAt(ti);
        if (ch === '\t' || ch === '\n' || ch === '\r') {
          var before = flush();
          if (before) return before;
          if (ch === '\r' && text.charAt(ti + 1) === '\n') ti++;
          se.keystroke(ch === '\r' ? '\n' : ch);
          typed = ti + 1;
          needCheck = true;
        } else buf += ch;
      }
      // A closing Tab or new line leaves nothing to type where it led.
      var last = buf ? flush() : null;
      if (last) return last;
    }
    else if (req.key.code !== undefined) se.keyCode(req.key.code, { using: req.key.modifiers });
    else se.keystroke(req.key.char, { using: req.key.modifiers });
    return { did: 'keys', front: focus.fa, focused: focus.fi };
  }
  if (req.mode === 'pages_on_screen') {
    var shownNow = $.CGWindowListCopyWindowInfo(1 | 16, 0);
    for (var sn = 0; sn < Number(shownNow.count); sn++) {
      var one = ObjC.deepUnwrap(shownNow.objectAtIndex(sn));
      if (Number(one.kCGWindowLayer) === 0 && hidesPages(Number(one.kCGWindowOwnerPID))) return { onScreen: true };
    }
    return { onScreen: false };
  }
  if (req.mode === 'window_id') {
    var wa = $.AXUIElementCreateApplication(req.pid);
    var pick = pickWindow(wa, req.window);
    if (!pick) return { error: 'no-window' };
    var wf = info(pick.el);
    var list2 = $.CGWindowListCopyWindowInfo(1 | 16, 0), best = null;
    var wantTitle = pick.title || '';
    for (var g = 0; g < Number(list2.count); g++) {
      var d = ObjC.deepUnwrap(list2.objectAtIndex(g));
      if (Number(d.kCGWindowOwnerPID) !== req.pid || Number(d.kCGWindowLayer) !== 0) continue;
      var b = d.kCGWindowBounds || {};
      var diff = Math.abs(b.X - wf.x) + Math.abs(b.Y - wf.y) + Math.abs(b.Width - wf.w) + Math.abs(b.Height - wf.h);
      var sameName = wantTitle !== '' && typeof d.kCGWindowName === 'string' && d.kCGWindowName === wantTitle && diff <= 8;
      if (!best || (sameName && !best.sameName) || (sameName === best.sameName && diff < best.diff)) best = { id: Number(d.kCGWindowNumber), diff: diff, sameName: sameName };
    }
    if (!best || best.diff > 8) return { error: 'no-window-id', window: { index: pick.index, title: pick.title } };
    return { id: best.id, window: { index: pick.index, title: pick.title }, bounds: { x: wf.x, y: wf.y, w: wf.w, h: wf.h } };
  }
  if (req.mode === 'find') {
    var fapp = $.AXUIElementCreateApplication(req.pid);
    if (!appInfo(req.pid)) return { error: 'no-process' };
    var fws = windowsOf(fapp), matches = [], seen = { count: 0 };
    var want = req.title ? String(req.title).toLowerCase() : null;
    for (var fw = 0; fw < fws.length && seen.count < req.maxNodes && matches.length < 10; fw++) {
      var wTitle = String(attr(fws[fw], 'AXTitle') || '');
      var wFrame = frameOf(info(fws[fw]));
      var queue = [{ el: fws[fw], path: [] }];
      for (var qi = 0; qi < queue.length && seen.count < req.maxNodes && matches.length < 10; qi++) {
        var item = queue[qi];
        seen.count++;
        var ii = info(item.el);
        var lab = label(ii).toLowerCase();
        if ((!req.role || ii.role === req.role) && (!want || lab.indexOf(want) >= 0)) { ii.window = { index: fw, title: wTitle, ...(wFrame && { frame: wFrame }) }; ii.path = item.path; matches.push(ii); }
        var ks = children(item.el);
        for (var y = 0; y < ks.length; y++) queue.push({ el: ks[y], path: item.path.concat([y]) });
      }
    }
    return { matches: matches, scanned: seen.count };
  }
  return { error: 'unknown-mode' };
}
`

/** One script run: parsed JSON, or a failure (permission, crash, abort). */
export type ScriptOutcome =
  | { ok: true; value: Record<string, unknown> }
  | {
      ok: false
      kind: 'accessibility' | 'automation' | 'no-process' | 'other'
      detail?: string
    }

export type ScriptRunner = (
  req: ScriptRequest & HiddenWindows,
  signal?: AbortSignal,
) => Promise<ScriptOutcome>

/** Parses the script's stdout; script-reported permission errors become failures. */
export function parseScriptOutput(stdout: string): ScriptOutcome {
  let value: unknown
  try {
    value = JSON.parse(stdout.trim())
  } catch {
    return {
      ok: false,
      kind: 'other',
      detail: 'unreadable accessibility output',
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      kind: 'other',
      detail: 'unexpected accessibility output',
    }
  }
  const record = value as Record<string, unknown>
  if (record.error === 'accessibility')
    return { ok: false, kind: 'accessibility' }
  if (record.error === 'no-process') return { ok: false, kind: 'no-process' }
  if (record.error === 'script') {
    const detail = String(record.detail ?? '')
    if (
      /not allowed to send keystrokes|-1743\b|not authori[sz]ed/i.test(detail)
    ) {
      return {
        ok: false,
        kind: /keystrokes/i.test(detail) ? 'accessibility' : 'automation',
      }
    }
    return { ok: false, kind: 'other', detail: detail.slice(0, 300) }
  }
  return { ok: true, value: record }
}

/** The real runner: one osascript per request; the signal kills it on Stop. */
export const runMacAppsScript: ScriptRunner = async (req, signal) => {
  const ran = await runJxa(
    MAC_APPS_SCRIPT,
    [JSON.stringify(req)],
    signal,
    16 * 1024 * 1024,
  )
  if ('failure' in ran) {
    const failure = ran.failure
    return failure.kind === 'other'
      ? { ok: false, kind: 'other', detail: failure.detail }
      : { ok: false, kind: failure.kind }
  }
  return parseScriptOutput(ran.stdout)
}
