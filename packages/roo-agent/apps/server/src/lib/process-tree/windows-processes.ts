/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { dlopen, JSCallback, type Pointer } from 'bun:ffi'
import { closeSync, openSync, readSync } from 'node:fs'
import { basename } from 'node:path'

/** An open handle. While it is held, Windows gives its number to no one else. */
export type ProcessHandle = Pointer

export interface ProcessEntry {
  pid: number
  parentPid: number
}

export interface ProcessImage {
  /** File name, such as `ping.exe`. */
  name: string
  /** Built as a console program; false for programs with windows. */
  console: boolean
}

/** The few Windows calls process-tree.ts needs; tests put a stand-in here. */
export interface WindowsProcesses {
  /** Undefined when the process is gone or may not be opened. */
  open(pid: number): ProcessHandle | undefined
  /** When it started, in Windows time (100 ns steps); undefined if unknown. */
  startedAt(handle: ProcessHandle): bigint | undefined
  /** The current Windows time. */
  now(): bigint
  /** Every process running at this moment. */
  list(): ProcessEntry[]
  /** What it runs; undefined when that cannot be read. */
  image(handle: ProcessHandle): ProcessImage | undefined
  /** Processes that show a window (also minimised); undefined if unknown. */
  withWindow(): Set<number> | undefined
  /** Whether it can be ended together with a program that started it. */
  inJob(handle: ProcessHandle): boolean
  running(handle: ProcessHandle): boolean
  terminate(handle: ProcessHandle): void
  close(handle: ProcessHandle): void
}

const PROCESS_TERMINATE = 0x0001
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const SYNCHRONIZE = 0x00100000
const WAIT_TIMEOUT = 0x102
const TH32CS_SNAPPROCESS = 0x2
/** PROCESSENTRY32W on 64-bit Windows. */
const ENTRY_BYTES = 568
const ENTRY_PID = 8
const ENTRY_PARENT_PID = 32

const MAX_PATH_CHARS = 32_768
/** In a program file: where the PE header's offset is, and what is in it. */
const PE_OFFSET = 0x3c
const PE_SUBSYSTEM = 24 + 68
const SUBSYSTEM_CONSOLE = 3
/** Stands for a console program's window inside Windows Terminal. */
const TERMINAL_WINDOW_CLASS = 'PseudoConsoleWindow'

function isConsoleProgram(path: string): boolean {
  const file = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(4)
    readSync(file, bytes, 0, 4, PE_OFFSET)
    readSync(file, bytes, 0, 2, bytes.readUInt32LE(0) + PE_SUBSYSTEM)
    return bytes.readUInt16LE(0) === SUBSYSTEM_CONSOLE
  } finally {
    closeSync(file)
  }
}

function openUser32() {
  return dlopen('user32.dll', {
    EnumWindows: { args: ['ptr', 'ptr'], returns: 'i32' },
    IsWindowVisible: { args: ['ptr'], returns: 'i32' },
    GetClassNameW: { args: ['ptr', 'ptr', 'i32'], returns: 'i32' },
    GetWindowThreadProcessId: { args: ['ptr', 'ptr'], returns: 'u32' },
  }).symbols
}

function openKernel32() {
  return dlopen('kernel32.dll', {
    OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' },
    GetProcessTimes: {
      args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
      returns: 'i32',
    },
    GetSystemTimePreciseAsFileTime: { args: ['ptr'], returns: 'void' },
    CreateToolhelp32Snapshot: { args: ['u32', 'u32'], returns: 'ptr' },
    Process32FirstW: { args: ['ptr', 'ptr'], returns: 'i32' },
    Process32NextW: { args: ['ptr', 'ptr'], returns: 'i32' },
    QueryFullProcessImageNameW: {
      args: ['ptr', 'u32', 'ptr', 'ptr'],
      returns: 'i32',
    },
    IsProcessInJob: { args: ['ptr', 'ptr', 'ptr'], returns: 'i32' },
    WaitForSingleObject: { args: ['ptr', 'u32'], returns: 'u32' },
    TerminateProcess: { args: ['ptr', 'u32'], returns: 'i32' },
    CloseHandle: { args: ['ptr'], returns: 'i32' },
  }).symbols
}

let kernel32: ReturnType<typeof openKernel32> | undefined
let user32: ReturnType<typeof openUser32> | undefined

/** Throws when Windows cannot be called; the caller then does without. */
export function windowsProcesses(): WindowsProcesses {
  kernel32 ??= openKernel32()
  user32 ??= openUser32()
  const k = kernel32
  const u = user32
  return {
    open: (pid) =>
      (k.OpenProcess(
        PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
        0,
        pid,
      ) || undefined) as ProcessHandle | undefined,
    startedAt: (handle) => {
      const times = new BigUint64Array(4)
      const [start, exit, kernel, user] = [0, 1, 2, 3].map((at) =>
        times.subarray(at, at + 1),
      )
      return k.GetProcessTimes(handle, start, exit, kernel, user)
        ? times[0]
        : undefined
    },
    now: () => {
      const time = new BigUint64Array(1)
      k.GetSystemTimePreciseAsFileTime(time)
      return time[0] ?? 0n
    },
    list: () => {
      const entries: ProcessEntry[] = []
      const snapshot = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
      if (!snapshot) return entries
      const entry = new DataView(new ArrayBuffer(ENTRY_BYTES))
      const bytes = new Uint8Array(entry.buffer)
      entry.setUint32(0, ENTRY_BYTES, true)
      let more = k.Process32FirstW(snapshot, bytes)
      while (more) {
        entries.push({
          pid: entry.getUint32(ENTRY_PID, true),
          parentPid: entry.getUint32(ENTRY_PARENT_PID, true),
        })
        more = k.Process32NextW(snapshot, bytes)
      }
      k.CloseHandle(snapshot)
      return entries
    },
    image: (handle) => {
      const chars = new Uint16Array(MAX_PATH_CHARS)
      const length = new Uint32Array([chars.length])
      if (!k.QueryFullProcessImageNameW(handle, 0, chars, length)) {
        return undefined
      }
      const path = Buffer.from(chars.buffer, 0, (length[0] ?? 0) * 2).toString(
        'utf16le',
      )
      try {
        return { name: basename(path), console: isConsoleProgram(path) }
      } catch {
        return undefined
      }
    },
    withWindow: () => {
      const found = new Set<number>()
      const pid = new Uint32Array(1)
      const name = new Uint16Array(64)
      const visit = new JSCallback(
        (window: Pointer) => {
          const length = u.GetClassNameW(window, name, name.length)
          const className = String.fromCharCode(...name.subarray(0, length))
          if (
            u.IsWindowVisible(window) ||
            className === TERMINAL_WINDOW_CLASS
          ) {
            // For a console window this is the program running in it.
            u.GetWindowThreadProcessId(window, pid)
            found.add(pid[0] ?? 0)
          }
          return 1
        },
        { args: ['ptr', 'ptr'], returns: 'i32' },
      )
      try {
        return u.EnumWindows(visit.ptr, null) ? found : undefined
      } finally {
        visit.close()
      }
    },
    inJob: (handle) => {
      const result = new Int32Array(1)
      return !k.IsProcessInJob(handle, null, result) || result[0] !== 0
    },
    running: (handle) => k.WaitForSingleObject(handle, 0) === WAIT_TIMEOUT,
    terminate: (handle) => {
      k.TerminateProcess(handle, 1)
    },
    close: (handle) => {
      k.CloseHandle(handle)
    },
  }
}
