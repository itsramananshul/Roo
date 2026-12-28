/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Roo as the default web browser.
 *
 * macOS: links go to the browser bundle inside Roo.app
 * (Roo.app/Contents/Resources/Browser.app). Its launcher catches a link that
 * starts Roo and hands it to launch.sh, so a click opens in Roo whether or not
 * Roo is running. Making it the default asks macOS, which shows its own
 * "Do you want to change your default web browser?" confirmation; nothing
 * changes until the user agrees there.
 *
 * Windows: the installer registers Roo as a browser, for the user's account or
 * for all users (StartMenuInternet\Roo, ProgID RooHTML -> Roo.exe, below HKCU
 * or HKLM). Windows only lets the user pick the default browser, so Roo opens
 * Settings > Default apps on Roo's page, where one click makes it the default.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { detectRunningAppBundle } from '../updates/current-version'
import { WINDOWS_LAUNCHER_NAME } from '../updates/installer'

/** The bundle id of the browser inside Roo.app; macOS sends links to it. */
export const ROO_BROWSER_BUNDLE_ID = 'com.roo.browser.navigator'
/** The ProgID the Windows installer registers for links and pages. */
export const ROO_WINDOWS_PROG_ID = 'RooHTML'
/** The name Roo is registered under in RegisteredApplications. */
export const ROO_WINDOWS_REGISTERED_NAME = 'Roo'

export interface DefaultBrowserStatus {
  /** False when this Roo cannot become the default (a dev build, Linux). */
  supported: boolean
  isDefault: boolean
  /** The browser that opens links now, when Roo can tell. */
  currentBrowser?: string
  /** What making Roo the default does on this platform. */
  method: 'system-prompt' | 'system-settings' | 'none'
  /** Why it is unsupported, for the settings page. */
  reason?: string
}

export interface MakeDefaultResult {
  /**
   * already-default: nothing to do. asked: macOS is showing its
   * confirmation. opened-settings: Windows Settings is open on Roo's page.
   */
  outcome: 'already-default' | 'asked' | 'opened-settings'
}

export class DefaultBrowserError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 500 = 400,
  ) {
    super(message)
    this.name = 'DefaultBrowserError'
  }
}

export interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
}

export type RunCommand = (
  command: string,
  args: string[],
) => Promise<CommandResult>

export interface DefaultBrowserServiceOptions {
  resourcesDir?: string
  execPath?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  run?: RunCommand
  /** Starts a program without waiting for it (Windows Settings). */
  launch?: (command: string, args: string[]) => void
  exists?: (path: string) => boolean
}

/** Reads which app opens https links, as `<bundle id>\t<app name>`. */
const MAC_STATUS_SCRIPT = `
ObjC.import('AppKit');
function run() {
  var ws = $.NSWorkspace.sharedWorkspace;
  var app = ws.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com/'));
  if (app.isNil()) return '';
  var bundle = $.NSBundle.bundleWithURL(app);
  var id = bundle.isNil() || bundle.bundleIdentifier.isNil() ? '' : bundle.bundleIdentifier.js;
  var name = '';
  var info = bundle.isNil() ? null : bundle.infoDictionary;
  if (info && !info.isNil()) {
    var display = info.objectForKey('CFBundleDisplayName');
    if (display.isNil()) display = info.objectForKey('CFBundleName');
    if (!display.isNil()) name = display.js;
  }
  return id + '\\t' + name;
}
`

/**
 * Asks macOS to send http and https links to the app at argv[0]. macOS shows
 * its confirmation for a new default browser and applies it once accepted.
 */
const MAC_SET_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
  var app = $.NSURL.fileURLWithPath(argv[0]);
  var ws = $.NSWorkspace.sharedWorkspace;
  ws.setDefaultApplicationAtURLToOpenURLsWithSchemeCompletionHandler(app, 'http', null);
  ws.setDefaultApplicationAtURLToOpenURLsWithSchemeCompletionHandler(app, 'https', null);
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(1));
  return 'ok';
}
`

/**
 * Where the installer registers Roo, and the Settings parameter that opens
 * Roo's page for that registration: per user first, then all users.
 * https://learn.microsoft.com/windows/apps/develop/launch/launch-default-apps-settings
 */
const WINDOWS_REGISTRATIONS = [
  {
    key: 'HKCU\\Software\\RegisteredApplications',
    settingsParameter: 'registeredAppUser',
  },
  {
    key: 'HKLM\\Software\\RegisteredApplications',
    settingsParameter: 'registeredAppMachine',
  },
] as const

const HTTPS_ASSOCIATION_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https'

/**
 * Where Windows keeps the browser the user picked, the one it follows first:
 * newer Windows 11 builds use UserChoiceLatest and leave the old key stale.
 */
const USER_CHOICE_KEYS = [
  `${HTTPS_ASSOCIATION_KEY}\\UserChoiceLatest\\ProgId`,
  `${HTTPS_ASSOCIATION_KEY}\\UserChoice`,
]

/** Friendly names for the ProgIDs other browsers register. */
const WINDOWS_PROG_ID_NAMES: Array<[RegExp, string]> = [
  [/^MSEdgeHTM/i, 'Microsoft Edge'],
  [/^ChromeHTML/i, 'Google Chrome'],
  [/^ChromeBHTML/i, 'Google Chrome Beta'],
  [/^ChromeDHTML/i, 'Google Chrome Dev'],
  [/^ChromeSSHTM/i, 'Google Chrome Canary'],
  [/^BraveHTML/i, 'Brave'],
  [/^FirefoxURL/i, 'Firefox'],
  [/^OperaStable/i, 'Opera'],
  [/^Comet/i, 'Comet'],
  [/^VivaldiHTM/i, 'Vivaldi'],
  [/^ArcHTML/i, 'Arc'],
  [/^(RooHTML|RooBrHTML)/i, 'Roo'],
]

function knownWindowsBrowserName(progId: string): string | undefined {
  for (const [pattern, name] of WINDOWS_PROG_ID_NAMES) {
    if (pattern.test(progId)) return name
  }
  return undefined
}

export function windowsBrowserName(progId: string): string {
  return knownWindowsBrowserName(progId) ?? progId
}

/** True for Roo's installer ProgID and the browser's own registrations. */
export function isRooProgId(progId: string): boolean {
  return /^(RooHTML|RooBrHTML)/i.test(progId)
}

/** Parses `reg query <key> /v <name>` output; null when the value is absent. */
export function parseRegValue(stdout: string, name: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s+(\S+)\s+REG_\w+\s+(.*)$/)
    if (match && match[1].toLowerCase() === name.toLowerCase()) {
      return match[2].trim()
    }
  }
  return null
}

const defaultRun: RunCommand = (command, args) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { windowsHide: true })
    } catch (error) {
      resolve({ code: null, stdout, stderr: String(error) })
      return
    }
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) =>
      resolve({ code: null, stdout, stderr: String(error) }),
    )
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })

const defaultLaunch = (command: string, args: string[]) => {
  const child = spawn(command, args, {
    detached: false,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on('error', () => {})
  child.unref()
}

export class DefaultBrowserService {
  private readonly platform: NodeJS.Platform
  private readonly run: RunCommand
  private readonly launch: (command: string, args: string[]) => void
  private readonly exists: (path: string) => boolean
  /** Names read from the registry, so status polls do not start reg.exe for them. */
  private readonly browserNames = new Map<string, string>()

  constructor(private readonly options: DefaultBrowserServiceOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.run = options.run ?? defaultRun
    this.launch = options.launch ?? defaultLaunch
    this.exists = options.exists ?? existsSync
  }

  /** The browser bundle inside the running Roo.app, or null outside one. */
  macBrowserApp(): string | null {
    const outer = detectRunningAppBundle({
      resourcesDir: this.options.resourcesDir,
      execPath: this.options.execPath ?? process.execPath,
      env: this.options.env,
    })
    if (!outer) return null
    const inner = join(outer, 'Contents', 'Resources', 'Browser.app')
    return this.exists(inner) ? inner : null
  }

  /** The folder holding Roo.exe (see detectWindowsInstallDir), or null. */
  windowsInstallDir(): string | null {
    const override = (
      this.options.env ?? process.env
    ).ROO_APP_INSTALL_DIR?.trim()
    const candidate = override
      ? resolve(override)
      : this.options.resourcesDir
        ? resolve(this.options.resourcesDir, '..', '..')
        : null
    if (!candidate) return null
    return this.exists(join(candidate, WINDOWS_LAUNCHER_NAME))
      ? candidate
      : null
  }

  async getStatus(): Promise<DefaultBrowserStatus> {
    if (this.platform === 'darwin') return await this.macStatus()
    if (this.platform === 'win32') return await this.windowsStatus()
    return {
      supported: false,
      isDefault: false,
      method: 'none',
      reason: 'Roo can be the default browser on macOS and Windows.',
    }
  }

  async makeDefault(): Promise<MakeDefaultResult> {
    const status = await this.getStatus()
    if (!status.supported) {
      throw new DefaultBrowserError(
        status.reason ?? 'Roo cannot be the default browser here.',
      )
    }
    if (status.isDefault) return { outcome: 'already-default' }
    if (this.platform === 'darwin') {
      const app = this.macBrowserApp()
      if (!app) {
        throw new DefaultBrowserError(
          'Roo could not find its browser app.',
          500,
        )
      }
      const result = await this.run('/usr/bin/osascript', [
        '-l',
        'JavaScript',
        '-e',
        MAC_SET_SCRIPT,
        app,
      ])
      if (result.code !== 0) {
        throw new DefaultBrowserError(
          `macOS did not accept the request: ${result.stderr.trim() || `exit ${result.code}`}`,
          500,
        )
      }
      return { outcome: 'asked' }
    }
    // Windows 11 opens Roo's own page; older versions open Default apps.
    const parameter = await this.windowsSettingsParameter()
    this.launch('explorer.exe', [
      `ms-settings:defaultapps${parameter ? `?${parameter}=${ROO_WINDOWS_REGISTERED_NAME}` : ''}`,
    ])
    return { outcome: 'opened-settings' }
  }

  private async macStatus(): Promise<DefaultBrowserStatus> {
    const app = this.macBrowserApp()
    if (!app) {
      return {
        supported: false,
        isDefault: false,
        method: 'none',
        reason: 'Open Roo from the Roo app to make it the default browser.',
      }
    }
    const result = await this.run('/usr/bin/osascript', [
      '-l',
      'JavaScript',
      '-e',
      MAC_STATUS_SCRIPT,
    ])
    const [bundleId = '', name = ''] = result.stdout.trim().split('\t')
    return {
      supported: true,
      isDefault: bundleId === ROO_BROWSER_BUNDLE_ID,
      ...(name && { currentBrowser: name }),
      method: 'system-prompt',
    }
  }

  /** The Settings parameter for Roo's registration; null when it has none. */
  private async windowsSettingsParameter(): Promise<string | null> {
    for (const { key, settingsParameter } of WINDOWS_REGISTRATIONS) {
      const { stdout } = await this.run('reg', [
        'query',
        key,
        '/v',
        ROO_WINDOWS_REGISTERED_NAME,
      ])
      if (parseRegValue(stdout, ROO_WINDOWS_REGISTERED_NAME) !== null) {
        return settingsParameter
      }
    }
    return null
  }

  /** The ProgID Windows opens https links with; null when none was picked. */
  private async windowsUserChoice(): Promise<string | null> {
    for (const key of USER_CHOICE_KEYS) {
      const { stdout } = await this.run('reg', ['query', key, '/v', 'ProgId'])
      const progId = parseRegValue(stdout, 'ProgId')
      if (progId) return progId
    }
    return null
  }

  private async windowsStatus(): Promise<DefaultBrowserStatus> {
    const installDir = this.windowsInstallDir()
    if (!installDir || (await this.windowsSettingsParameter()) === null) {
      return {
        supported: false,
        isDefault: false,
        method: 'none',
        reason:
          'Roo is not registered as a browser on this PC. Reinstall Roo with its installer, then try again.',
      }
    }
    const progId = await this.windowsUserChoice()
    const currentBrowser = progId
      ? await this.windowsBrowserNameFor(progId)
      : undefined
    return {
      supported: true,
      isDefault: progId !== null && isRooProgId(progId),
      ...(currentBrowser && { currentBrowser }),
      method: 'system-settings',
    }
  }

  /** The browser's name: a known one, or its own ApplicationName value. */
  private async windowsBrowserNameFor(
    progId: string,
  ): Promise<string | undefined> {
    const known =
      knownWindowsBrowserName(progId) ?? this.browserNames.get(progId)
    if (known) return known
    try {
      const { stdout } = await this.run('reg', [
        'query',
        `HKCR\\${progId}\\Application`,
        '/v',
        'ApplicationName',
      ])
      const name = parseRegValue(stdout, 'ApplicationName')?.trim()
      if (name) this.browserNames.set(progId, name)
      return name || undefined
    } catch {
      return undefined
    }
  }
}
