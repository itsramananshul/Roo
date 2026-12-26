/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileIdentity } from '@roo/browser-mcp/tools/downloaded-file'
import { z } from 'zod/v4'
import { getDataDir } from '../data-dir'
import { logger } from '../logger'
import { writePrivateFile } from '../vault/secret-vault'

const FILE_NAME = 'open-download-questions.json'

const OpenQuestionSchema = z.object({
  guid: z.string(),
  conversationId: z.string(),
  name: z.string(),
  url: z.string(),
  /** Where the file is, once it has arrived. */
  path: z.string().optional(),
  /** Where it belongs after a yes, when `path` is only its waiting name. */
  asideFrom: z.string().optional(),
  file: z
    .object({
      disk: z.string(),
      number: z.string(),
      size: z.number(),
      writtenAt: z.string(),
    } satisfies Record<keyof FileIdentity, z.ZodType>)
    .optional(),
  /** It may be the user's own download, so the file is never touched. */
  unclear: z.boolean().optional(),
  /** The chat already says that the question was cut off. */
  told: z.boolean().optional(),
})

/** A file by an agent that the user is being asked about. */
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>

/**
 * The questions about downloads that are open now, on disk, so that a file
 * nobody has answered for is not forgotten when the server stops.
 */
export class OpenQuestions {
  private loaded: Map<string, OpenQuestion> | undefined
  /** Those from before this process, not asked again yet. */
  private readonly earlier = new Set<string>()
  /** Writes run one after another so an older state never lands last. */
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly path = join(getDataDir(), FILE_NAME)) {}

  /** The questions a restart has cut off. */
  cutOff(): OpenQuestion[] {
    const all = this.entries()
    return [...this.earlier].flatMap((guid) => all.get(guid) ?? [])
  }

  get(guid: string): OpenQuestion | undefined {
    return this.entries().get(guid)
  }

  async set(question: OpenQuestion): Promise<void> {
    this.entries().set(question.guid, question)
    await this.save()
  }

  /** It is being asked again, by this process. */
  takeUp(guid: string): void {
    this.earlier.delete(guid)
  }

  async delete(guid: string): Promise<void> {
    this.earlier.delete(guid)
    if (this.entries().delete(guid)) await this.save()
  }

  private entries(): Map<string, OpenQuestion> {
    if (this.loaded) return this.loaded
    this.loaded = new Map()
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch {
      // No question has ever been open.
      return this.loaded
    }
    try {
      for (const question of z
        .array(OpenQuestionSchema)
        .parse(JSON.parse(text))) {
        this.loaded.set(question.guid, question)
        this.earlier.add(question.guid)
      }
    } catch {
      logger.warn('The list of open download questions is unreadable')
    }
    return this.loaded
  }

  private save(): Promise<void> {
    this.writes = this.writes.then(async () => {
      const all = [...this.entries().values()]
      try {
        await writePrivateFile(this.path, `${JSON.stringify(all)}\n`)
      } catch (error) {
        logger.warn('Could not write down the open download questions', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
    return this.writes
  }
}
