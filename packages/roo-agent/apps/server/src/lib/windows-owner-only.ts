/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Folders and files on Windows that only this user, the system and
 * administrators can open.
 *
 * Windows ignores POSIX modes: a new file takes over the rights of its folder,
 * and other programs add accounts to folders such as the temp folder. Setting
 * the rights afterwards would leave a moment in which anyone they let in can
 * open the file, so Windows gets them in the call that creates it. They are
 * read back before anything is written, because a drive without rights (FAT)
 * ignores them silently. Nothing else is started for this, so no window opens.
 */

import { dlopen, type Pointer, read } from 'bun:ffi'
import { rmdirSync, unlinkSync } from 'node:fs'

/** The rights could not be set, so nothing was written. */
export class OwnerOnlyError extends Error {
  constructor(what: string) {
    super(`Windows could not keep a ${what} private to this user`)
    this.name = 'OwnerOnlyError'
  }
}

/** Reads the rights of a file or folder as Windows reports them. */
export type RightsReader = (path: string) => string

const INVALID_HANDLE = -1n
const TOKEN_QUERY = 0x0008
const TOKEN_USER = 1
const SDDL_REVISION = 1
const SE_FILE_OBJECT = 1
const DACL_SECURITY_INFORMATION = 4
const GENERIC_WRITE = 0x40000000
const CREATE_NEW = 1
const FILE_ATTRIBUTE_NORMAL = 0x80

function load() {
  const { symbols: kernel } = dlopen('kernel32.dll', {
    GetCurrentProcess: { args: [], returns: 'i64' },
    CloseHandle: { args: ['i64'], returns: 'i32' },
    LocalFree: { args: ['ptr'], returns: 'ptr' },
    CreateDirectoryW: { args: ['ptr', 'ptr'], returns: 'i32' },
    CreateFileW: {
      args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'i64'],
      returns: 'i64',
    },
    WriteFile: { args: ['i64', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  })
  const { symbols: security } = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['i64', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: {
      args: ['i64', 'i32', 'ptr', 'u32', 'ptr'],
      returns: 'i32',
    },
    ConvertSidToStringSidW: { args: ['ptr', 'ptr'], returns: 'i32' },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: ['ptr', 'u32', 'ptr', 'ptr'],
      returns: 'i32',
    },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: ['ptr', 'u32', 'u32', 'ptr', 'ptr'],
      returns: 'i32',
    },
    GetNamedSecurityInfoW: {
      args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
      returns: 'u32',
    },
  })
  return { ...kernel, ...security }
}

let loaded: ReturnType<typeof load> | undefined
function windows(): ReturnType<typeof load> {
  loaded ??= load()
  return loaded
}

const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le')

/** Room for one pointer that Windows fills in. */
const slot = () => new BigUint64Array(1)
const pointerIn = (filled: BigUint64Array) => Number(filled[0]) as Pointer

/** Takes over a text that Windows allocated. */
function takeText(filled: BigUint64Array): string {
  const start = pointerIn(filled)
  let text = ''
  for (let at = 0; ; at += 2) {
    const unit = read.u16(start, at)
    if (unit === 0) break
    text += String.fromCharCode(unit)
  }
  windows().LocalFree(start)
  return text
}

/** The account number (SID) Roo runs as. */
function currentUser(): string {
  const api = windows()
  const token = new BigInt64Array(1)
  if (!api.OpenProcessToken(api.GetCurrentProcess(), TOKEN_QUERY, token)) {
    throw new OwnerOnlyError('file')
  }
  try {
    // A pointer to the SID, then the SID itself (68 bytes at most).
    const user = new BigUint64Array(16)
    const size = new Uint32Array(1)
    const sid = slot()
    if (
      !api.GetTokenInformation(
        token[0] as bigint,
        TOKEN_USER,
        user,
        user.byteLength,
        size,
      ) ||
      !api.ConvertSidToStringSidW(pointerIn(user), sid)
    ) {
      throw new OwnerOnlyError('file')
    }
    return takeText(sid)
  } finally {
    api.CloseHandle(token[0] as bigint)
  }
}

function describeRights(descriptor: Pointer): string {
  const text = slot()
  const ok = windows().ConvertSecurityDescriptorToStringSecurityDescriptorW(
    descriptor,
    SDDL_REVISION,
    DACL_SECURITY_INFORMATION,
    text,
    null,
  )
  return ok ? takeText(text) : ''
}

const readRights: RightsReader = (path) => {
  const descriptor = slot()
  const failed = windows().GetNamedSecurityInfoW(
    wide(path),
    SE_FILE_OBJECT,
    DACL_SECURITY_INFORMATION,
    null,
    null,
    null,
    null,
    descriptor,
  )
  if (failed) return ''
  const rights = describeRights(pointerIn(descriptor))
  windows().LocalFree(pointerIn(descriptor))
  return rights
}

/**
 * Runs `create` with the rights for a new file or folder, and returns them the
 * way Windows writes them down. "P": the folder above adds nothing.
 */
function withOwnerOnlyRights<T>(
  what: 'file' | 'folder',
  create: (attributes: Uint8Array, rights: string) => T,
): T {
  const api = windows()
  const flags = what === 'folder' ? 'OICI' : ''
  const entries = ['SY', 'BA', currentUser()].map(
    (account) => `(A;${flags};FA;;;${account})`,
  )
  const descriptor = slot()
  if (
    !api.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      wide(`D:P${entries.join('')}`),
      SDDL_REVISION,
      descriptor,
      null,
    )
  ) {
    throw new OwnerOnlyError(what)
  }
  try {
    // SECURITY_ATTRIBUTES: its size, the descriptor, not inherited by programs.
    const attributes = new BigUint64Array([24n, descriptor[0] as bigint, 0n])
    return create(
      new Uint8Array(attributes.buffer),
      describeRights(pointerIn(descriptor)),
    )
  } finally {
    api.LocalFree(pointerIn(descriptor))
  }
}

/** Creates a folder; what is made in it later gets the same rights. */
export function createOwnerOnlyFolder(
  path: string,
  rightsOf: RightsReader = readRights,
): void {
  withOwnerOnlyRights('folder', (attributes, rights) => {
    if (!windows().CreateDirectoryW(wide(path), attributes)) {
      throw new Error('Windows could not create a private folder')
    }
    if (rightsOf(path) === rights) return
    rmdirSync(path)
    throw new OwnerOnlyError('folder')
  })
}

/** Creates a file with `content`; one that is there already is an error. */
export function writeOwnerOnlyFile(
  path: string,
  content: string,
  rightsOf: RightsReader = readRights,
): void {
  const api = windows()
  withOwnerOnlyRights('file', (attributes, rights) => {
    // Shared with nobody, so it cannot be moved or opened until it is closed.
    const file = api.CreateFileW(
      wide(path),
      GENERIC_WRITE,
      0,
      attributes,
      CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL,
      0n,
    )
    if (file === INVALID_HANDLE) {
      throw new Error('Windows could not create a private file')
    }
    let failure: Error | undefined
    if (rightsOf(path) !== rights) {
      failure = new OwnerOnlyError('file')
    } else {
      const bytes = Buffer.from(content)
      const written = new Uint32Array(1)
      const ok =
        bytes.length === 0 ||
        api.WriteFile(file, bytes, bytes.length, written, null)
      if (!ok || written[0] !== bytes.length) {
        failure = new Error('Windows could not write a private file')
      }
    }
    api.CloseHandle(file)
    if (!failure) return
    unlinkSync(path)
    throw failure
  })
}
