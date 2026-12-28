import { AsyncResource } from 'node:async_hooks'
import { types } from 'node:util'
import { MessageChannel, Worker } from 'node:worker_threads'
import { RUN_WORKER_SOURCE } from './run-worker-source'

/**
 * Runs a `run` script in a thread of its own, so that Stop, the script's time
 * limit, an endless loop or an error in one of its timers ends the script and
 * nothing else. The live `browser` stays here; the thread holds stand-ins and
 * sends each property read and method call over (`Ask`), waiting for the
 * answer. Promises are answered at once and settled later.
 */

export interface ScriptOutcome {
  ok: boolean
  /** The returned value as text; undefined when the script returned nothing. */
  valueText?: string
  /** The returned value made JSON-safe, as text. */
  jsonText?: string
  error?: Error
}

/** A value on its way between the threads; see `encode`. */
type Wire =
  | { v: unknown }
  | { a: Wire[] }
  | { o: Record<string, Wire> }
  | { b: Uint8Array }
  | {
      e: {
        name: string
        message: string
        stack?: string
        props?: Record<string, unknown>
      }
    }
  | { p: number }
  | { h: number; fn?: boolean }
  | { cb: number }

type Key = { key?: string; symbol?: string }
type Ask =
  | ({ op: 'get' | 'has'; id: number } & Key)
  | ({ op: 'set'; id: number; value: Wire } & Key)
  | { op: 'keys'; id: number }
  | { op: 'call'; id: number; self: Wire; args: Wire[] }

type FromScript =
  | { log: string }
  | { done: true; text?: string; json?: string }
  | { failed: string }

export function runScript(options: {
  code: string
  browser: unknown
  timeoutMs?: number
  signal?: AbortSignal
  onLog: (line: string) => void
}): Promise<ScriptOutcome> {
  const { signal, timeoutMs } = options
  const { port1, port2 } = new MessageChannel()
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(RUN_WORKER_SOURCE, {
    eval: true,
    workerData: {
      port: port2,
      flag,
      code: options.code,
      noNativeAddons: '__rooNativeAddonGuardInstalled' in process,
    },
    transferList: [port2],
  })
  let ended = false
  const objects = new ObjectTable(options.browser, (message) => {
    if (!ended) worker.postMessage(message)
  })

  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = (outcome: ScriptOutcome) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onStop)
      resolve(outcome)
    }
    // From here on nothing the script still asks for is carried out.
    const end = (error: Error) => {
      ended = true
      port1.close()
      void worker.terminate()
      settle({ ok: false, error })
    }
    const onStop = () => end(new Error('run was stopped'))

    // The browser calls belong to this tool call, also when they arrive later.
    port1.on(
      'message',
      AsyncResource.bind((ask: Ask) => {
        if (ended) return
        port1.postMessage(objects.answer(ask))
        Atomics.add(flag, 0, 1)
        Atomics.notify(flag, 0)
      }),
    )
    worker.on('message', (message: FromScript) => {
      if (ended) return
      if ('log' in message) options.onLog(message.log)
      else if ('failed' in message) {
        settle({ ok: false, error: new Error(message.failed) })
      } else {
        settle({ ok: true, valueText: message.text, jsonText: message.json })
      }
    })
    worker.on('error', (error) =>
      end(error instanceof Error ? error : new Error(String(error))),
    )
    worker.on('exit', () => end(new Error('the script ended its own process')))

    if (
      timeoutMs !== undefined &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0
    ) {
      // setTimeout overflows on delays above a signed 32-bit millisecond count.
      const delay = Math.min(timeoutMs, 2_147_483_647)
      timer = setTimeout(
        () => end(new Error(`run exceeded ${timeoutMs}ms`)),
        delay,
      )
    }
    if (signal?.aborted) onStop()
    else signal?.addEventListener('abort', onStop, { once: true })
  })
}

/** The live objects a script holds stand-ins for. Number 0 is `browser`. */
class ObjectTable {
  private readonly objects: object[] = []
  private readonly ids = new Map<object, number>()
  private promises = 0

  constructor(
    browser: unknown,
    private readonly post: (message: unknown) => void,
  ) {
    this.idOf(browser as object)
  }

  answer(ask: Ask): { value: Wire } | { threw: Wire } {
    try {
      return { value: this.encode(this.perform(ask)) }
    } catch (error) {
      return { threw: this.encode(error) }
    }
  }

  private perform(ask: Ask): unknown {
    const target = this.objects[ask.id] as object
    switch (ask.op) {
      case 'get':
        return Reflect.get(target, keyOf(ask))
      case 'has':
        return Reflect.has(target, keyOf(ask))
      case 'set':
        return Reflect.set(target, keyOf(ask), this.decode(ask.value))
      case 'keys':
        return Object.keys(target)
      case 'call':
        return Reflect.apply(
          target as (...args: unknown[]) => unknown,
          this.decode(ask.self),
          ask.args.map((arg) => this.decode(arg)),
        )
    }
  }

  private idOf(object: object): number {
    let id = this.ids.get(object)
    if (id === undefined) {
      id = this.objects.push(object) - 1
      this.ids.set(object, id)
    }
    return id
  }

  /** Data is copied, a promise is followed, anything live stays here. */
  private encode(value: unknown, stack: readonly object[] = []): Wire {
    if (typeof value === 'symbol') return { v: String(value) }
    if (typeof value === 'function') return { h: this.idOf(value), fn: true }
    if (typeof value !== 'object' || value === null) return { v: value }
    if (types.isProxy(value) || stack.includes(value)) {
      return { h: this.idOf(value) }
    }
    if (value instanceof Promise) return this.follow(value)
    if (Buffer.isBuffer(value)) return { b: new Uint8Array(value) }
    if (value instanceof Error) return encodeError(value)
    if (isData(value)) return { v: value }
    const inner = [...stack, value]
    if (Array.isArray(value)) {
      return { a: value.map((item) => this.encode(item, inner)) }
    }
    // A plain object with methods is live: they may need it as `this`.
    const entries = isPlainObject(value) ? Object.entries(value) : undefined
    if (!entries || entries.some(([, item]) => typeof item === 'function')) {
      return { h: this.idOf(value) }
    }
    return {
      o: Object.fromEntries(
        entries.map(([key, item]) => [key, this.encode(item, inner)]),
      ),
    }
  }

  private follow(promise: Promise<unknown>): Wire {
    const id = this.promises++
    promise.then(
      (value) => this.post({ settled: id, value: this.encode(value) }),
      (error) => this.post({ settled: id, rejected: this.encode(error) }),
    )
    return { p: id }
  }

  private decode(wire: Wire): unknown {
    if ('v' in wire) return wire.v
    if ('a' in wire) return wire.a.map((item) => this.decode(item))
    if ('o' in wire) {
      return Object.fromEntries(
        Object.entries(wire.o).map(([key, item]) => [key, this.decode(item)]),
      )
    }
    if ('b' in wire) return Buffer.from(wire.b)
    if ('e' in wire) {
      return Object.assign(new Error(wire.e.message), { name: wire.e.name })
    }
    if ('h' in wire) return this.objects[wire.h]
    if ('cb' in wire) {
      return (...args: unknown[]) => {
        this.post({ cb: wire.cb, args: args.map((arg) => this.encode(arg)) })
      }
    }
    return undefined
  }
}

function keyOf(key: Key): PropertyKey {
  if (key.symbol === undefined) return key.key as string
  return (Symbol as unknown as Record<string, symbol>)[key.symbol] as symbol
}

function encodeError(error: Error): Wire {
  const props = Object.fromEntries(
    Object.entries(error).filter(([, value]) => isData(value)),
  )
  return {
    e: { name: error.name, message: error.message, stack: error.stack, props },
  }
}

export function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Whether a structured clone of `value` loses nothing. */
export function isData(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === 'function' || typeof value === 'symbol') return false
  if (typeof value !== 'object' || value === null) return true
  if (types.isProxy(value) || Buffer.isBuffer(value)) return false
  if (seen.has(value)) return true
  seen.add(value)
  if (Array.isArray(value)) return value.every((item) => isData(item, seen))
  if (value instanceof Map) {
    return [...value].every((entry) => isData(entry, seen))
  }
  if (value instanceof Set) {
    return [...value].every((item) => isData(item, seen))
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return true
  }
  return (
    isPlainObject(value) &&
    Object.values(value).every((item) => isData(item, seen))
  )
}
