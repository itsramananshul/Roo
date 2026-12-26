/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  LanguageModelV4FilePart,
  LanguageModelV4Message,
  LanguageModelV4Middleware,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { logger } from '../lib/logger'
import { TOOL_MEDIA_LABEL } from './message-normalization'

const LEFT_OUT = {
  type: 'text' as const,
  text: '[Image left out: the model provider refused a request with it. If you need it, take a smaller one, such as only the visible part of the page.]',
}

/**
 * Goes on without a tool's image that the provider refuses, for its size or
 * because there are too many. Images are sent again with every request, so one
 * that is refused would fail every later message of the chat too.
 *
 * What the user attached is never left out: that error is theirs to see.
 */
export function leaveOutRefusedImages(): LanguageModelV4Middleware {
  const refused = new Set<string>()
  return {
    specificationVersion: 'v4',
    wrapStream: async ({ params, model }) => {
      const send = (without: ReadonlySet<string>) =>
        model.doStream({
          ...params,
          prompt: withoutToolImages(params.prompt, without),
        })
      try {
        return await send(refused)
      } catch (error) {
        if (!isImageRefusal(error)) throw error
        const images = toolImages(params.prompt).filter(
          (image) => !refused.has(image),
        )
        if (images.length === 0) throw error
        // The newest is what the model has to see now, so it goes last.
        const attempts =
          images.length > 1 ? [images.slice(0, -1), images] : [images]
        let last: unknown = error
        for (const dropped of attempts) {
          const without = new Set([...refused, ...dropped])
          try {
            const result = await send(without)
            for (const image of dropped) refused.add(image)
            logger.warn('Left out images the model provider refused', {
              count: dropped.length,
            })
            return result
          } catch (next) {
            if (!isImageRefusal(next)) throw next
            last = next
          }
        }
        throw last
      }
    },
  }
}

function isImageRefusal(error: unknown): boolean {
  if (!APICallError.isInstance(error)) return false
  // Too large a request; the images are nearly all of its size.
  if (error.statusCode === 413) return true
  return (
    (error.statusCode === 400 || error.statusCode === 422) &&
    /image/i.test(`${error.message} ${error.responseBody ?? ''}`)
  )
}

/** Every image a tool returned, oldest first, by a hash of its data. */
function toolImages(prompt: LanguageModelV4Prompt): string[] {
  const found = new Set<string>()
  mapToolImages(prompt, (image) => {
    const key = keyOf(image)
    // Again at the end when it was sent twice.
    found.delete(key)
    found.add(key)
    return image
  })
  return [...found]
}

function withoutToolImages(
  prompt: LanguageModelV4Prompt,
  without: ReadonlySet<string>,
): LanguageModelV4Prompt {
  if (without.size === 0) return prompt
  return mapToolImages(prompt, (image) =>
    without.has(keyOf(image)) ? LEFT_OUT : image,
  )
}

type ImagePart = Pick<LanguageModelV4FilePart, 'type' | 'data' | 'mediaType'>

function keyOf({ data }: ImagePart): string {
  return String(
    Bun.hash(data.type === 'data' ? data.data : JSON.stringify(data)),
  )
}

function mapToolImages(
  prompt: LanguageModelV4Prompt,
  replace: <T extends ImagePart>(image: T) => T | typeof LEFT_OUT,
): LanguageModelV4Prompt {
  return prompt.map((message): LanguageModelV4Message => {
    if (message.role === 'tool') {
      return {
        ...message,
        content: message.content.map((part) =>
          part.type === 'tool-result' && part.output.type === 'content'
            ? {
                ...part,
                output: {
                  ...part.output,
                  value: part.output.value.map((item) =>
                    item.type === 'file' && isImage(item)
                      ? replace(item)
                      : item,
                  ),
                },
              }
            : part,
        ),
      }
    }
    if (message.role !== 'user') return message
    // Where a provider takes no images in tool results, they follow in a user
    // message, behind a label (normalizeMessagesForModel).
    let fromTool = false
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type === 'text') {
          fromTool = TOOL_MEDIA_LABEL.test(part.text)
          return part
        }
        return fromTool && isImage(part) ? replace(part) : part
      }),
    }
  })
}

function isImage(part: ImagePart): boolean {
  return part.mediaType === 'image' || part.mediaType.startsWith('image/')
}
