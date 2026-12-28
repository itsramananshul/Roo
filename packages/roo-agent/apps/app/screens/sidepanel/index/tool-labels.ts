/**
 * Plain-words descriptions of tool calls for the chat's step list, so a step
 * reads "Opened amazon.com" instead of "navigate".
 */

export type ToolIconKind =
  | 'open'
  | 'click'
  | 'type'
  | 'read'
  | 'look'
  | 'search'
  | 'tabs'
  | 'file'
  | 'terminal'
  | 'wait'
  | 'download'
  | 'other'

export interface ToolLabel {
  icon: ToolIconKind
  /** The action, e.g. "Opened". */
  verb: string
  /** What it acted on, shown muted, e.g. "amazon.com". */
  detail?: string
}

const MAX_DETAIL = 60

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1)}…` : flat
}

function quoted(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? `“${clip(value)}”`
    : undefined
}

/** "https://www.amazon.com/s?k=x" → "amazon.com". Non-URLs pass through. */
export function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url.trim()) return undefined
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return clip(url)
  }
}

function fileName(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.trim()) return undefined
  return path.split(/[\\/]/).filter(Boolean).pop()
}

/**
 * The bare tool name: MCP and agent prefixes ("mcp__roo__navigate",
 * "roo: navigate", "browser_navigate") are dropped and the result lowercased.
 */
export function baseToolName(name: string): string {
  const afterMcp = name.split('__').pop() ?? name
  const afterServer = afterMcp.replace(/^[^:\s]+:\s+/, '')
  return afterServer
    .replace(/^browser_/, '')
    .replace(/^roo_/, '')
    .toLowerCase()
}

/** Reads the primitive properties of an object literal in a tool script. */
function objectLiteralArgs(
  code: string,
  openParen: number,
): Record<string, unknown> {
  let start = openParen + 1
  while (/\s/.test(code[start] ?? '')) start += 1
  if (code[start] !== '{') return {}
  let depth = 0
  let quote: string | undefined
  let end = start
  for (let i = start; i < code.length; i += 1) {
    const char = code[i]
    if (quote) {
      if (char === '\\') i += 1
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const body = code.slice(start + 1, end)
  const args: Record<string, unknown> = {}
  const keyPattern = /(?:^|[,{\s])(["']?)([A-Za-z_$][\w$]*)\1\s*:\s*/g
  for (
    let match = keyPattern.exec(body);
    match;
    match = keyPattern.exec(body)
  ) {
    const key = match[2]
    if (!key) continue
    let at = keyPattern.lastIndex
    while (/\s/.test(body[at] ?? '')) at += 1
    const char = body[at]
    if (char === '"' || char === "'" || char === '`') {
      let value = ''
      for (let i = at + 1; i < body.length; i += 1) {
        const current = body[i]
        if (current === '\\') {
          const next = body[i + 1] ?? ''
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next
          i += 1
        } else if (current === char) {
          keyPattern.lastIndex = i + 1
          break
        } else {
          value += current
        }
      }
      args[key] = value
    } else if (char === '{' || char === '[') {
      const close = char === '{' ? '}' : ']'
      let nested = 0
      for (let i = at; i < body.length; i += 1) {
        if (body[i] === char) nested += 1
        else if (body[i] === close) {
          nested -= 1
          if (nested === 0) {
            keyPattern.lastIndex = i + 1
            break
          }
        }
      }
    } else {
      const token = /^(true|false|null|-?\d+(?:\.\d+)?)/.exec(body.slice(at))
      const plain = /^[^,}\s]+/.exec(body.slice(at))
      const raw = token?.[1] ?? plain?.[0]
      if (raw) {
        keyPattern.lastIndex = at + raw.length
        if (raw === 'true') args[key] = true
        else if (raw === 'false') args[key] = false
        else if (raw === 'null') args[key] = null
        else if (!Number.isNaN(Number(raw))) args[key] = Number(raw)
        else args[key] = raw
      }
    }
  }
  return args
}

/** The step behind OpenCode's script `execute` tool, read from its first call. */
function describeExecute(code: string): ToolLabel | undefined {
  const callPattern =
    /\btools\.(?:([A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\s*\(/g
  for (
    let match = callPattern.exec(code);
    match;
    match = callPattern.exec(code)
  ) {
    const toolName = match[2]
    if (!toolName || baseToolName(toolName) === 'execute') continue
    return describeTool(
      toolName,
      objectLiteralArgs(code, match.index + match[0].length - 1),
    )
  }
  return undefined
}

function sentenceCase(name: string): string {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase()
  return words.replace(/^./, (c) => c.toUpperCase())
}

/** "fix the Foo-Bar API" is a title in words, not a name to take apart. */
function readableName(name: string): string {
  const title = name.trim()
  return /\s/.test(title)
    ? title.replace(/^./, (c) => c.toUpperCase())
    : sentenceCase(baseToolName(title))
}

/**
 * The tool behind the title Claude Code gives a step: a placeholder while the
 * input arrives ("Terminal", "Preparing file…"), then the command itself or
 * "Write notes.md". The input tells such a title from a tool of that name.
 */
function toolBehindTitle(
  name: string,
  args: Record<string, unknown>,
): string | undefined {
  const title = name.trim()
  if (typeof args.command === 'string') {
    if (title === 'Terminal' || title === args.command.trim()) return 'bash'
  }
  if (typeof (args.file_path ?? args.path) === 'string') {
    if (title === 'Preparing file…' || title.startsWith('Write ')) {
      return 'write'
    }
    if (title.startsWith('Read ')) return 'read'
    if (title.startsWith('Edit ')) return 'edit'
  }
  if (typeof args.pattern === 'string' && /^(?:Find|grep) /.test(title)) {
    return 'grep'
  }
  if (typeof args.url === 'string' && /^Fetch(?: |$)/.test(title)) {
    return 'webfetch'
  }
  if (
    typeof args.query === 'string' &&
    /^(?:Web search$|Search ")/.test(title)
  ) {
    return 'websearch'
  }
  return undefined
}

function describeAct(input: Record<string, unknown>): ToolLabel {
  switch (input.kind) {
    case 'click':
    case 'click_at':
      return { icon: 'click', verb: 'Clicked on the page' }
    case 'type':
    case 'type_at':
      return { icon: 'type', verb: 'Typed', detail: quoted(input.text) }
    case 'fill': {
      const count = Array.isArray(input.fields) ? input.fields.length : 0
      return count > 1
        ? { icon: 'type', verb: `Filled in ${count} fields` }
        : { icon: 'type', verb: 'Filled in', detail: quoted(input.value) }
    }
    case 'select':
      return { icon: 'click', verb: 'Picked', detail: quoted(input.value) }
    case 'press':
      return {
        icon: 'type',
        verb: 'Pressed',
        detail: typeof input.key === 'string' ? input.key : undefined,
      }
    case 'scroll':
      return {
        icon: 'look',
        verb: 'Scrolled',
        detail:
          typeof input.direction === 'string' ? input.direction : undefined,
      }
    case 'check':
      return { icon: 'click', verb: 'Ticked a box' }
    case 'uncheck':
      return { icon: 'click', verb: 'Unticked a box' }
    case 'hover':
    case 'hover_at':
      return { icon: 'click', verb: 'Pointed at something' }
    case 'drag':
    case 'drag_at':
      return { icon: 'click', verb: 'Dragged on the page' }
    default:
      return { icon: 'click', verb: 'Worked on the page' }
  }
}

function describeTabs(args: Record<string, unknown>): ToolLabel {
  if (args.action === 'new') {
    const host = hostOf(args.url)
    return {
      icon: 'tabs',
      verb: 'Opened a new tab',
      ...(host ? { detail: `on ${host}` } : {}),
    }
  }
  if (args.action === 'show' || args.action === 'focus') {
    return { icon: 'tabs', verb: 'Showed you a tab' }
  }
  if (args.action === 'close') {
    const count = Array.isArray(args.pages) ? args.pages.length : 0
    return {
      icon: 'tabs',
      verb: count > 1 ? `Closed ${count} tabs` : 'Closed a tab',
    }
  }
  if (args.action === 'release') {
    return { icon: 'tabs', verb: 'Gave back a tab' }
  }
  if (args.action === 'handoff') {
    return { icon: 'tabs', verb: 'Handed over a tab' }
  }
  return { icon: 'tabs', verb: 'Checked your tabs' }
}

export function describeTool(
  name: string,
  input: Record<string, unknown> | undefined,
): ToolLabel {
  const args = input ?? {}
  switch (toolBehindTitle(name, args) ?? baseToolName(name)) {
    case 'navigate':
      if (args.action === 'back') return { icon: 'open', verb: 'Went back' }
      if (args.action === 'forward')
        return { icon: 'open', verb: 'Went forward' }
      if (args.action === 'reload')
        return { icon: 'open', verb: 'Reloaded the page' }
      return { icon: 'open', verb: 'Opened', detail: hostOf(args.url) }
    case 'act':
      return describeAct(args)
    case 'read':
    case 'slow_read':
      // Coding agents' Read takes a file path; Roo's browser read does not.
      if (args.file_path ?? args.path) {
        return {
          icon: 'file',
          verb: 'Read',
          detail: fileName(args.file_path ?? args.path),
        }
      }
      return { icon: 'read', verb: 'Read the page' }
    case 'web_read':
    case 'webfetch':
      return { icon: 'read', verb: 'Read', detail: hostOf(args.url) }
    case 'snapshot':
    case 'screenshot':
    case 'screenshot_marks':
      return { icon: 'look', verb: 'Looked at the page' }
    case 'find':
    case 'grep':
      return {
        icon: 'search',
        verb: 'Searched for',
        detail: quoted(args.query ?? args.text ?? args.pattern),
      }
    case 'websearch':
    case 'web_search':
      return {
        icon: 'search',
        verb: 'Searched the web for',
        detail: quoted(args.query),
      }
    case 'tabs':
      return describeTabs(args)
    case 'tabs_read':
      return { icon: 'tabs', verb: 'Checked your tabs' }
    case 'extract':
      return { icon: 'read', verb: 'Pulled data from the page' }
    case 'crawl':
      return { icon: 'read', verb: 'Went through the site' }
    case 'wait':
      return { icon: 'wait', verb: 'Waited for the page' }
    case 'download':
      return { icon: 'download', verb: 'Downloaded a file' }
    case 'upload':
      return { icon: 'file', verb: 'Uploaded a file' }
    case 'search_flights':
      return { icon: 'search', verb: 'Searched flights' }
    case 'bash':
    case 'shell':
      return { icon: 'terminal', verb: 'Ran', detail: quoted(args.command) }
    case 'execute': {
      if (typeof args.code === 'string') {
        return describeExecute(args.code) ?? { icon: 'other', verb: 'Ran code' }
      }
      return { icon: 'other', verb: 'Ran code' }
    }
    case 'edit':
    case 'multiedit':
      return {
        icon: 'file',
        verb: 'Edited',
        detail: fileName(args.file_path ?? args.path),
      }
    case 'write':
      return {
        icon: 'file',
        verb: 'Wrote',
        detail: fileName(args.file_path ?? args.path),
      }
    case 'glob':
    case 'ls':
      return { icon: 'file', verb: 'Looked through files' }
    default:
      return { icon: 'other', verb: readableName(name) }
  }
}

/** The site a batch is working on: the last page it opened, if any. */
export function workingHost(
  tools: readonly { toolName: string; input: Record<string, unknown> }[],
): string | undefined {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i]
    if (baseToolName(tool.toolName) === 'navigate') {
      const host = hostOf(tool.input?.url)
      if (host) return host
    }
  }
  return undefined
}

const PRESENT: Record<string, string> = {
  Opened: 'Opening',
  Showed: 'Showing',
  Closed: 'Closing',
  Gave: 'Giving',
  Handed: 'Handing',
  Went: 'Going',
  Reloaded: 'Reloading',
  Clicked: 'Clicking',
  Typed: 'Typing',
  Filled: 'Filling',
  Picked: 'Picking',
  Pressed: 'Pressing',
  Scrolled: 'Scrolling',
  Ticked: 'Ticking',
  Unticked: 'Unticking',
  Pointed: 'Pointing',
  Dragged: 'Dragging',
  Worked: 'Working',
  Read: 'Reading',
  Looked: 'Looking',
  Searched: 'Searching',
  Checked: 'Checking',
  Pulled: 'Pulling',
  Waited: 'Waiting',
  Downloaded: 'Downloading',
  Uploaded: 'Uploading',
  Ran: 'Running',
  Edited: 'Editing',
  Wrote: 'Writing',
}

/** "Clicked on the page" → "Clicking on the page", for a step still running. */
export function presentTense(verb: string): string {
  const [first, ...rest] = verb.split(' ')
  const now = PRESENT[first]
  return now ? [now, ...rest].join(' ') : verb
}

const INFINITIVE: Record<string, string> = {
  Opened: 'open',
  Showed: 'show',
  Closed: 'close',
  Gave: 'give',
  Handed: 'hand',
  Went: 'go',
  Reloaded: 'reload',
  Clicked: 'click',
  Typed: 'type',
  Filled: 'fill',
  Picked: 'pick',
  Pressed: 'press',
  Scrolled: 'scroll',
  Ticked: 'tick',
  Unticked: 'untick',
  Pointed: 'point',
  Dragged: 'drag',
  Worked: 'work',
  Read: 'read',
  Looked: 'look',
  Searched: 'search',
  Checked: 'check',
  Pulled: 'pull',
  Waited: 'wait',
  Downloaded: 'download',
  Uploaded: 'upload',
  Ran: 'run',
  Edited: 'edit',
  Wrote: 'write',
}

/** A failed step must not read as if it had worked. */
export function failureLabel(label: ToolLabel): ToolLabel {
  const [first, ...rest] = label.verb.split(' ')
  const base = first ? INFINITIVE[first] : undefined
  return {
    ...label,
    verb: base
      ? `Could not ${[base, ...rest].join(' ')}`
      : `Failed: ${label.verb}`,
  }
}
