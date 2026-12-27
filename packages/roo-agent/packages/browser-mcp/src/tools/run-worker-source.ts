/**
 * The thread a `run` script lives in, as source text so it also starts from
 * the compiled server. run-worker.ts is its other end and describes the
 * messages.
 *
 * `browser` is a stand-in here: reading a property or calling a method asks
 * the server and waits for the answer, so a method that returns at once still
 * does, and one that returns a promise returns a promise.
 */
export const RUN_WORKER_SOURCE = String.raw`
'use strict'
const { workerData, parentPort, receiveMessageOnPort } = require('node:worker_threads')
const { port, flag, code, noNativeAddons } = workerData

if (noNativeAddons) {
  process.dlopen = () => {
    throw new Error('Roo server disables native addon loading in compiled production builds')
  }
}
// As in the server: a promise nobody awaited does not end the script.
process.on('unhandledRejection', () => {})

const remoteIds = new WeakMap()
const remotes = new Map()
const promises = new Map()
const callbacks = []
let finished = false
let seen = 0

function ask(op) {
  port.postMessage(op)
  Atomics.wait(flag, 0, seen)
  seen = Atomics.load(flag, 0)
  const reply = receiveMessageOnPort(port).message
  if (reply.threw) throw decode(reply.threw)
  return decode(reply.value)
}

function decode(m) {
  if ('v' in m) return m.v
  if (m.a) return m.a.map(decode)
  if (m.o) return Object.fromEntries(Object.entries(m.o).map(([k, x]) => [k, decode(x)]))
  if (m.b) return Buffer.from(m.b)
  if (m.e) {
    const error = Object.assign(new Error(m.e.message), m.e.props)
    if (m.e.name !== 'Error') {
      Object.defineProperty(error, 'name', { value: m.e.name, configurable: true, writable: true })
    }
    if (m.e.stack) error.stack = m.e.stack
    return error
  }
  if (m.p !== undefined) {
    return new Promise((resolve, reject) => promises.set(m.p, { resolve, reject }))
  }
  return remote(m.h, m.fn)
}

function encode(v, stack = []) {
  if (typeof v === 'symbol') return { v: String(v) }
  if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return { v }
  if (remoteIds.has(v)) return { h: remoteIds.get(v) }
  if (typeof v === 'function') {
    let id = callbacks.indexOf(v)
    if (id < 0) id = callbacks.push(v) - 1
    return { cb: id }
  }
  if (Buffer.isBuffer(v)) return { b: new Uint8Array(v) }
  if (v instanceof Error) return { e: { name: v.name, message: v.message, stack: v.stack } }
  if (v instanceof Date || v instanceof RegExp || v instanceof Map || v instanceof Set || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return { v }
  if (stack.includes(v)) throw new TypeError('A circular object cannot be passed to the browser SDK')
  const inner = [...stack, v]
  if (Array.isArray(v)) return { a: Array.from(v, (x) => encode(x, inner)) }
  return { o: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x, inner)])) }
}

const WELL_KNOWN = new Map(
  Object.getOwnPropertyNames(Symbol)
    .filter((name) => typeof Symbol[name] === 'symbol')
    .map((name) => [Symbol[name], name]),
)
function keyOf(key) {
  if (typeof key === 'string') return { key }
  return WELL_KNOWN.has(key) ? { symbol: WELL_KNOWN.get(key) } : undefined
}

function remote(id, isFunction) {
  const known = remotes.get(id)
  if (known) return known
  const get = (key) => {
    const named = keyOf(key)
    return named && ask({ op: 'get', id, ...named })
  }
  const has = (key) => {
    const named = keyOf(key)
    return named ? ask({ op: 'has', id, ...named }) : false
  }
  const stand = new Proxy(isFunction ? () => {} : {}, {
    get: (_target, key) => get(key),
    has: (_target, key) => has(key),
    set: (_target, key, value) => {
      const named = keyOf(key)
      if (named) ask({ op: 'set', id, ...named, value: encode(value) })
      return true
    },
    ownKeys: () => ask({ op: 'keys', id }),
    getOwnPropertyDescriptor: (_target, key) =>
      typeof key === 'string' && ask({ op: 'keys', id }).includes(key)
        ? { value: get(key), enumerable: true, configurable: true, writable: true }
        : undefined,
    apply: (_target, self, args) =>
      ask({ op: 'call', id, self: encode(self), args: args.map((x) => encode(x)) }),
  })
  remotes.set(id, stand)
  remoteIds.set(stand, id)
  return stand
}

/** Once the script has returned, the thread ends when nothing it started is left. */
function release() {
  if (finished && promises.size === 0) parentPort.unref()
}

parentPort.on('message', (m) => {
  if (m.cb !== undefined) {
    callbacks[m.cb](...m.args.map(decode))
    return
  }
  const waiting = promises.get(m.settled)
  promises.delete(m.settled)
  if (m.rejected) waiting.reject(decode(m.rejected))
  else waiting.resolve(decode(m.value))
  // After the script's own steps that waited for this.
  setImmediate(release)
})

function errorLabel(error) {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    if (error instanceof Error || (typeof error.name === 'string' && typeof error.message === 'string')) {
      const name = typeof error.name === 'string' && error.name ? error.name : 'Error'
      return error.message ? name + ': ' + error.message : name
    }
    try {
      const json = JSON.stringify(error)
      if (json !== undefined) return json
    } catch {}
  }
  return String(error)
}

function jsonSafe(value, stack) {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return String(value)
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) return errorLabel(value)
  if (stack.includes(value)) return '[Circular]'
  const inner = stack.concat([value])
  if (value instanceof Date) return value.getTime() === value.getTime() ? value.toISOString() : String(value)
  if (value instanceof RegExp) return String(value)
  if (typeof value.toJSON === 'function') {
    try {
      const json = value.toJSON()
      if (json !== value) return jsonSafe(json, inner)
    } catch {}
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
    if (entries.every(([key]) => typeof key === 'string')) {
      const out = {}
      for (const [key, item] of entries) Object.defineProperty(out, key, { value: jsonSafe(item, inner), enumerable: true, writable: true, configurable: true })
      return out
    }
    return entries.map(([key, item]) => [jsonSafe(key, inner), jsonSafe(item, inner)])
  }
  if (value instanceof Set) return [...value].map((item) => jsonSafe(item, inner))
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item, inner))
  const out = {}
  for (const [key, item] of Object.entries(value)) Object.defineProperty(out, key, { value: jsonSafe(item, inner), enumerable: true, writable: true, configurable: true })
  return out
}

function safeStringify(value) {
  if (value === undefined) return 'undefined'
  if (value instanceof Error) return errorLabel(value)
  try {
    return JSON.stringify(jsonSafe(value, []), null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function jsonSafeValue(value) {
  try {
    const encoded = JSON.stringify(jsonSafe(value, []))
    return encoded === undefined ? undefined : JSON.parse(encoded)
  } catch {
    return safeStringify(value)
  }
}

const sink = (level) => (...parts) => {
  parentPort.postMessage({
    log: level + parts.map((part) => (typeof part === 'string' ? part : safeStringify(part))).join(' '),
  })
}
const captured = {
  log: sink(''),
  info: sink(''),
  warn: sink('warn: '),
  error: sink('error: '),
  debug: sink(''),
  table: sink(''),
  dir: sink(''),
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
const script = new AsyncFunction('browser', 'console', '"use strict";\n' + code)
const finish = (message) => {
  parentPort.postMessage(message)
  finished = true
  release()
}
script(remote(0, false), captured)
  .then((value) => {
    if (value === undefined) return finish({ done: true })
    const safe = jsonSafeValue(value)
    finish({
      done: true,
      text: safeStringify(value),
      json: safe === undefined ? undefined : safeStringify(safe),
    })
  })
  .catch((err) => {
    finish({ failed: errorLabel(err) })
  })
`
