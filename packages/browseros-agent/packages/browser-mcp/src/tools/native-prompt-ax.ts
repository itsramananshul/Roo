/**
 * macOS Accessibility (AX) plumbing for `native_prompt`.
 *
 * Some browser UI is neither page content nor reachable over CDP: the "Add
 * extension?" bubble, extension permission prompts, "Save password?",
 * system print sheets. On macOS these are AX elements of the browser
 * process, readable through System Events from JXA (`osascript -l
 * JavaScript`). One script lists the prompt-like windows of one process (by
 * the pid CDP reports for the browser) and can press one button in one of
 * them. Everything here except `runAxScript` is pure, so the selection and
 * error rules are unit-tested with fixtures.
 *
 * Main browser windows (AXStandardWindow) are skipped apart from their
 * sheets, since their toolbars and tab strips are not prompts and walking
 * them over Apple Events is slow. Walks are bounded in depth and node count.
 */

import { execFile } from 'node:child_process'

export interface AxButton {
  title: string
  enabled: boolean
}

export interface AxPrompt {
  /** "w2" for the 2nd window, "w1s1" for the 1st sheet of window 1. */
  id: string
  title: string
  role: string
  subrole: string
  texts: string[]
  buttons: AxButton[]
}

export interface AxListing {
  processName: string
  prompts: AxPrompt[]
}

export type AxFailure =
  | { kind: 'accessibility' }
  | { kind: 'automation' }
  | { kind: 'no-process' }
  | { kind: 'other'; detail: string }

const MAX_TEXT = 300
const MAX_ITEMS = 60

/**
 * The JXA program. argv: [mode, pid, promptId?, buttonTitle?]. It prints one
 * JSON object: {name, prompts} for list, {pressed, matches} for press, or
 * {error}. Thrown AX errors surface on stderr for classifyAxError().
 */
export const AX_SCRIPT = `
function run(argv) {
  var mode = argv[0], pid = Number(argv[1]), wantId = argv[2] || '', wantButton = argv[3] || '';
  var se = Application('System Events');
  var procs = se.processes.whose({ unixId: pid });
  if (procs.length === 0) return JSON.stringify({ error: 'no-process' });
  var proc = procs[0];
  var MAX_NODES = 400, MAX_DEPTH = 12;
  var BUTTON_ROLES = { AXButton: 1, AXCheckBox: 1, AXRadioButton: 1, AXPopUpButton: 1, AXLink: 1 };
  function get(f, d) { try { var v = f(); return v === null || v === undefined ? d : v; } catch (e) { return d; } }
  function label(el) {
    return String(get(function () { return el.title(); }, '') || get(function () { return el.name(); }, '') || get(function () { return el.description(); }, ''));
  }
  function walk(el, depth, acc) {
    if (depth > MAX_DEPTH || acc.count >= MAX_NODES) return;
    var kids = get(function () { return el.uiElements(); }, []);
    for (var i = 0; i < kids.length && acc.count < MAX_NODES; i++) {
      var k = kids[i]; acc.count++;
      var role = String(get(function () { return k.role(); }, ''));
      if (BUTTON_ROLES[role]) {
        var title = label(k);
        acc.buttons.push({ title: title, enabled: get(function () { return k.enabled(); }, true) !== false });
        if (mode === 'press' && title === wantButton) acc.matches.push(k);
      } else if (role === 'AXStaticText' || role === 'AXHeading') {
        var text = String(get(function () { return k.value(); }, '') || label(k));
        if (text) acc.texts.push(text);
      }
      walk(k, depth + 1, acc);
    }
  }
  function describe(el, id) {
    var acc = { count: 0, texts: [], buttons: [], matches: [] };
    walk(el, 0, acc);
    return {
      prompt: {
        id: id,
        title: String(get(function () { return el.title(); }, '') || get(function () { return el.name(); }, '')),
        role: String(get(function () { return el.role(); }, '')),
        subrole: String(get(function () { return el.subrole(); }, '')),
        texts: acc.texts,
        buttons: acc.buttons
      },
      matches: acc.matches
    };
  }
  var found = [];
  var windows = get(function () { return proc.windows(); }, []);
  for (var w = 0; w < windows.length; w++) {
    var win = windows[w];
    var subrole = String(get(function () { return win.subrole(); }, ''));
    if (subrole !== 'AXStandardWindow') found.push({ id: 'w' + (w + 1), el: win });
    var roles = get(function () { return win.uiElements.role(); }, []);
    var kids = null, sheet = 0;
    for (var r = 0; r < roles.length; r++) {
      if (roles[r] !== 'AXSheet') continue;
      if (!kids) kids = win.uiElements();
      sheet++;
      found.push({ id: 'w' + (w + 1) + 's' + sheet, el: kids[r] });
    }
  }
  if (mode === 'list') {
    var prompts = [];
    for (var p = 0; p < found.length; p++) prompts.push(describe(found[p].el, found[p].id).prompt);
    return JSON.stringify({ name: String(get(function () { return proc.name(); }, '')), prompts: prompts });
  }
  for (var q = 0; q < found.length; q++) {
    if (found[q].id !== wantId) continue;
    var d = describe(found[q].el, found[q].id);
    if (d.matches.length !== 1) return JSON.stringify({ pressed: false, matches: d.matches.length, prompt: d.prompt });
    d.matches[0].actions.byName('AXPress').perform();
    return JSON.stringify({ pressed: true, matches: 1, prompt: d.prompt });
  }
  return JSON.stringify({ error: 'no-prompt' });
}
`

function boundedText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
}

/** Normalizes one prompt from the script: trims, drops empties and repeats, bounds sizes. */
export function normalizePrompt(raw: unknown): AxPrompt | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.id !== 'string' || !/^w\d+(s\d+)?$/.test(value.id)) {
    return null
  }
  const texts = [
    ...new Set(
      (Array.isArray(value.texts) ? value.texts : [])
        .map(boundedText)
        .filter(Boolean),
    ),
  ].slice(0, MAX_ITEMS)
  const buttons = (Array.isArray(value.buttons) ? value.buttons : [])
    .map((button) => {
      const b = (button ?? {}) as Record<string, unknown>
      return { title: boundedText(b.title), enabled: b.enabled !== false }
    })
    .filter((button) => button.title)
    .slice(0, MAX_ITEMS)
  return {
    id: value.id,
    title: boundedText(value.title),
    role: typeof value.role === 'string' ? value.role : '',
    subrole: typeof value.subrole === 'string' ? value.subrole : '',
    texts,
    buttons,
  }
}

/** Parses the list output, keeping only prompts that show something. */
export function parseAxListing(stdout: string): AxListing | AxFailure {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(stdout.trim()) as Record<string, unknown>
  } catch {
    return { kind: 'other', detail: 'unreadable accessibility output' }
  }
  if (value.error === 'no-process') return { kind: 'no-process' }
  if (typeof value.error === 'string') {
    return { kind: 'other', detail: value.error }
  }
  const prompts = (Array.isArray(value.prompts) ? value.prompts : [])
    .map(normalizePrompt)
    .filter(
      (prompt): prompt is AxPrompt =>
        prompt !== null &&
        (prompt.buttons.length > 0 || prompt.texts.length > 0),
    )
  return {
    processName: typeof value.name === 'string' ? value.name : '',
    prompts,
  }
}

export type ButtonSelection =
  | { ok: true; prompt: AxPrompt; button: AxButton }
  | { ok: false; reason: string }

/**
 * Picks the button to press: the prompt must be in the latest listing, the
 * title must match exactly one enabled button of that prompt, and (when
 * given) the prompt title must still be the one the agent saw.
 */
export function selectButton(
  listing: AxListing,
  promptId: string,
  buttonTitle: string,
  expectedPromptTitle?: string,
): ButtonSelection {
  const prompt = listing.prompts.find((candidate) => candidate.id === promptId)
  if (!prompt) {
    return {
      ok: false,
      reason: `No prompt ${promptId} is open now. List again; prompts are renumbered when windows change.`,
    }
  }
  if (
    expectedPromptTitle !== undefined &&
    prompt.title !== expectedPromptTitle.trim()
  ) {
    return {
      ok: false,
      reason: `Prompt ${promptId} is now ${JSON.stringify(prompt.title)}, not ${JSON.stringify(expectedPromptTitle)}. List again.`,
    }
  }
  const matches = prompt.buttons.filter(
    (button) => button.title === buttonTitle,
  )
  if (matches.length === 0) {
    return {
      ok: false,
      reason: `Prompt ${promptId} has no button titled exactly ${JSON.stringify(buttonTitle)}. Its buttons: ${prompt.buttons.map((b) => JSON.stringify(b.title)).join(', ') || '(none)'}.`,
    }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `Prompt ${promptId} has ${matches.length} buttons titled ${JSON.stringify(buttonTitle)}; refusing to guess.`,
    }
  }
  const [button] = matches as [AxButton]
  if (!button.enabled) {
    return {
      ok: false,
      reason: `The ${JSON.stringify(buttonTitle)} button is disabled.`,
    }
  }
  return { ok: true, prompt, button }
}

/** Maps osascript failures to the permission the user must grant. */
export function classifyAxError(stderr: string): AxFailure {
  if (
    /assistive access|-25211\b|not allowed to use accessibility|not allowed to send keystrokes/i.test(
      stderr,
    )
  ) {
    return { kind: 'accessibility' }
  }
  if (/-1743\b|not authori[sz]ed to send apple events/i.test(stderr)) {
    return { kind: 'automation' }
  }
  return {
    kind: 'other',
    detail:
      stderr.trim().split('\n').at(-1)?.slice(0, 300) || 'osascript failed',
  }
}

export function formatAxFailure(failure: AxFailure): string {
  switch (failure.kind) {
    case 'accessibility':
      return 'Roo needs Accessibility permission to read browser prompts. Ask the user to turn on Roo in System Settings → Privacy & Security → Accessibility, then try again. Do not retry until they have.'
    case 'automation':
      return 'Roo needs permission to control System Events. Ask the user to allow it in System Settings → Privacy & Security → Automation → Roo → System Events, then try again. Do not retry until they have.'
    case 'no-process':
      return 'The browser process was not found among running apps.'
    case 'other':
      return `Reading browser prompts failed: ${failure.detail}`
  }
}

export function formatListing(listing: AxListing): string {
  if (listing.prompts.length === 0) {
    return 'No browser prompts, bubbles or sheets are open.'
  }
  return listing.prompts
    .map((prompt) => {
      const kind = prompt.subrole || prompt.role || 'window'
      const texts = prompt.texts.length
        ? `\n  text: ${prompt.texts.map((t) => JSON.stringify(t)).join(' | ')}`
        : ''
      const buttons = prompt.buttons.length
        ? `\n  buttons: ${prompt.buttons.map((b) => `${JSON.stringify(b.title)}${b.enabled ? '' : ' (disabled)'}`).join(', ')}`
        : ''
      return `[${prompt.id}] ${kind}${prompt.title ? ` ${JSON.stringify(prompt.title)}` : ''}${texts}${buttons}`
    })
    .join('\n')
}

/**
 * Runs the JXA program once (no retry loop: a missing permission is reported,
 * not polled). The abort signal kills osascript when the user stops.
 */
export function runAxScript(
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string } | { failure: AxFailure }> {
  return runJxa(AX_SCRIPT, args, signal)
}

/**
 * Runs any JXA program once with string argv (inputs are never interpolated
 * into the source) and maps osascript failures with classifyAxError. Shared
 * with the server's mac_apps tool.
 */
export function runJxa(
  script: string,
  args: string[],
  signal?: AbortSignal,
  maxBuffer = 4 * 1024 * 1024,
): Promise<{ stdout: string } | { failure: AxFailure }> {
  return new Promise((resolve) => {
    execFile(
      'osascript',
      ['-l', 'JavaScript', '-e', script, ...args],
      { signal, maxBuffer },
      (error, stdout, stderr) => {
        if (error) {
          if (signal?.aborted) {
            resolve({ failure: { kind: 'other', detail: 'stopped' } })
            return
          }
          resolve({ failure: classifyAxError(`${stderr}\n${error.message}`) })
          return
        }
        resolve({ stdout })
      },
    )
  })
}
