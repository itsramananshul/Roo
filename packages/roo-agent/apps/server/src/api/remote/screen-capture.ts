/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Frames for the phone's screen view.
 *
 * "Tab" captures the active browser tab through the same BrowserSession the
 * agent tools use, so the phone sees what the agent sees. "Whole screen" runs
 * one long-lived gdigrab encoder and keeps only the newest JPEG: starting
 * ffmpeg per frame would add a process spawn to every poll, and the phone only
 * ever displays the latest frame anyway. Both paths produce JPEG bytes so the
 * gateway can answer with a plain image response.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import type { BrowserSession } from '@roo/browser-core/core/session'

const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff])
const JPEG_EOI = Buffer.from([0xff, 0xd9])
const DESKTOP_WIDTH = 1280
const DESKTOP_FRAMES_PER_SECOND = 3
/** Stop the encoder when the phone stops asking; an idle ffmpeg still costs CPU. */
const DESKTOP_IDLE_STOP_MS = 30_000

/**
 * One long-running MJPEG encoder for the desktop. `latest` holds the most
 * recent complete JPEG; readers that arrive between frames wait briefly for the
 * next one instead of receiving a stale still.
 */
class DesktopFramePump {
  private process: ChildProcess | null = null
  private pending: Buffer = Buffer.alloc(0)
  private latest: Buffer | null = null
  private waiters: Array<(frame: Buffer | null) => void> = []
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  nextFrame(timeoutMs = 4000): Promise<Buffer | null> {
    this.touch()
    this.ensureRunning()
    if (this.latest) return Promise.resolve(this.latest)

    return new Promise((resolve) => {
      const waiter = (frame: Buffer | null) => {
        clearTimeout(timer)
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        resolve(frame)
      }
      const timer = setTimeout(() => waiter(null), timeoutMs)
      this.waiters.push(waiter)
    })
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.stop()
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.dispose(), DESKTOP_IDLE_STOP_MS)
  }

  private ensureRunning(): void {
    if (this.process) return

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'gdigrab',
      '-framerate',
      String(DESKTOP_FRAMES_PER_SECOND),
      '-i',
      'desktop',
      '-vf',
      `scale=${DESKTOP_WIDTH}:-2`,
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-q:v',
      '6',
      'pipe:1',
    ]
    const encoder = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    encoder.stdout?.on('data', (chunk: Buffer) => this.consume(chunk))
    encoder.on('error', () => this.stop())
    encoder.on('close', () => {
      this.process = null
      this.pending = Buffer.alloc(0)
      this.latest = null
      this.flush(null)
    })
    this.process = encoder
  }

  /** Splits the encoder's byte stream into whole JPEGs; partial frames wait. */
  private consume(chunk: Buffer): void {
    this.pending = this.pending.length
      ? Buffer.concat([this.pending, chunk])
      : chunk

    for (;;) {
      const start = this.pending.indexOf(JPEG_SOI)
      if (start < 0) {
        // Keep the last two bytes: a marker can straddle two data events.
        this.pending = this.pending.subarray(
          Math.max(0, this.pending.length - 2),
        )
        return
      }
      const end = this.pending.indexOf(JPEG_EOI, start + 2)
      if (end < 0) {
        this.pending = this.pending.subarray(start)
        return
      }
      const frame = this.pending.subarray(start, end + JPEG_EOI.length)
      this.pending = this.pending.subarray(end + JPEG_EOI.length)
      this.latest = frame
      this.flush(frame)
    }
  }

  private flush(frame: Buffer | null): void {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter(frame)
  }

  private stop(): void {
    const encoder = this.process
    this.process = null
    if (encoder && !encoder.killed) encoder.kill()
  }
}

/**
 * Frame source for the paired phone. The tab half is stateless; the desktop
 * half keeps one encoder alive across polls and stops it when idle.
 */
export class ScreenCapture {
  private desktop: DesktopFramePump | null = null

  constructor(private readonly browserSession: BrowserSession) {}

  /** The active tab's current viewport, as JPEG bytes. */
  async captureActiveTab(): Promise<Buffer | null> {
    const active = await this.browserSession.pages.getActive()
    if (!active) return null
    const shot = await this.browserSession.screenshot(active.pageId, {
      format: 'jpeg',
      quality: 60,
      annotate: false,
    })
    return Buffer.from(shot.data, 'base64')
  }

  /** The whole Windows desktop, as JPEG bytes. Null when gdigrab is unavailable. */
  async captureDesktop(): Promise<Buffer | null> {
    if (process.platform !== 'win32') return null
    this.desktop ??= new DesktopFramePump()
    return this.desktop.nextFrame()
  }

  dispose(): void {
    this.desktop?.dispose()
    this.desktop = null
  }
}
