/**
 * An animated GIF encoder, written for the `video` gif action (no
 * dependency). All frames share one 256-color palette chosen by median cut
 * over a sample of their pixels; pixels map to it through a 15-bit color
 * lookup table, and each frame is LZW-compressed (GIF89a, looping).
 */

export interface GifFrame {
  /** RGBA, width * height * 4 bytes. */
  rgba: Uint8Array
  /** How long the frame shows, in milliseconds. */
  delayMs: number
}

const BITS = 5
const LEVELS = 1 << BITS

function key15(r: number, g: number, b: number): number {
  return ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
}

interface Box {
  colors: number[]
  count: number
}

function channel(color: number, c: 0 | 1 | 2): number {
  return (color >> (10 - c * 5)) & (LEVELS - 1)
}

/** Median-cut palette (up to 256 colors, RGB triplets) from a color histogram. */
export function medianCutPalette(
  histogram: Uint32Array,
  size = 256,
): Uint8Array {
  const colors: number[] = []
  for (let color = 0; color < histogram.length; color++) {
    if ((histogram[color] as number) > 0) colors.push(color)
  }
  if (colors.length === 0) colors.push(0)
  const total = (list: number[]) =>
    list.reduce((sum, color) => sum + (histogram[color] as number), 0)
  const boxes: Box[] = [{ colors, count: total(colors) }]
  const spread = (box: Box): { c: 0 | 1 | 2; range: number } => {
    let best: { c: 0 | 1 | 2; range: number } = { c: 0, range: -1 }
    for (const c of [0, 1, 2] as const) {
      let lo = LEVELS
      let hi = -1
      for (const color of box.colors) {
        const v = channel(color, c)
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
      if (hi - lo > best.range) best = { c, range: hi - lo }
    }
    return best
  }
  while (boxes.length < size) {
    // Split the box with the most pixels times spread.
    let pick = -1
    let pickScore = 0
    let pickChannel: 0 | 1 | 2 = 0
    boxes.forEach((box, i) => {
      if (box.colors.length < 2) return
      const { c, range } = spread(box)
      const score = box.count * (range + 1)
      if (range > 0 && score > pickScore) {
        pick = i
        pickScore = score
        pickChannel = c
      }
    })
    if (pick < 0) break
    const box = boxes[pick] as Box
    box.colors.sort((a, b) => channel(a, pickChannel) - channel(b, pickChannel))
    let seen = 0
    let cut = 1
    for (let i = 0; i < box.colors.length - 1; i++) {
      seen += histogram[box.colors[i] as number] as number
      if (seen >= box.count / 2) {
        cut = i + 1
        break
      }
      cut = i + 1
    }
    const left = box.colors.slice(0, cut)
    const right = box.colors.slice(cut)
    boxes.splice(
      pick,
      1,
      { colors: left, count: total(left) },
      {
        colors: right,
        count: total(right),
      },
    )
  }
  const palette = new Uint8Array(size * 3)
  boxes.forEach((box, i) => {
    let r = 0
    let g = 0
    let b = 0
    let n = 0
    for (const color of box.colors) {
      const weight = Math.max(1, histogram[color] as number)
      r += (channel(color, 0) * 255 * weight) / (LEVELS - 1)
      g += (channel(color, 1) * 255 * weight) / (LEVELS - 1)
      b += (channel(color, 2) * 255 * weight) / (LEVELS - 1)
      n += weight
    }
    palette[i * 3] = Math.round(r / n)
    palette[i * 3 + 1] = Math.round(g / n)
    palette[i * 3 + 2] = Math.round(b / n)
  })
  return palette
}

/** For every 15-bit color, the index of the nearest palette entry. */
function nearestTable(palette: Uint8Array, used: number): Uint8Array {
  const table = new Uint8Array(1 << 15)
  for (let color = 0; color < table.length; color++) {
    const r = (channel(color, 0) * 255) / (LEVELS - 1)
    const g = (channel(color, 1) * 255) / (LEVELS - 1)
    const b = (channel(color, 2) * 255) / (LEVELS - 1)
    let best = 0
    let bestDistance = Number.POSITIVE_INFINITY
    for (let i = 0; i < used; i++) {
      const dr = r - (palette[i * 3] as number)
      const dg = g - (palette[i * 3 + 1] as number)
      const db = b - (palette[i * 3 + 2] as number)
      const distance = 2 * dr * dr + 4 * dg * dg + 3 * db * db
      if (distance < bestDistance) {
        bestDistance = distance
        best = i
      }
    }
    table[color] = best
  }
  return table
}

class ByteWriter {
  private chunks: Uint8Array[] = []
  private current = new Uint8Array(65536)
  private length = 0

  byte(value: number): void {
    if (this.length === this.current.length) {
      this.chunks.push(this.current)
      this.current = new Uint8Array(65536)
      this.length = 0
    }
    this.current[this.length++] = value & 0xff
  }

  bytes(values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i++) this.byte(values[i] as number)
  }

  u16(value: number): void {
    this.byte(value & 0xff)
    this.byte((value >> 8) & 0xff)
  }

  ascii(text: string): void {
    for (let i = 0; i < text.length; i++) this.byte(text.charCodeAt(i))
  }

  done(): Uint8Array {
    const size =
      this.chunks.reduce((sum, chunk) => sum + chunk.length, 0) + this.length
    const out = new Uint8Array(size)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    out.set(this.current.subarray(0, this.length), offset)
    return out
  }
}

/** GIF LZW: variable-width codes, LSB first, packed into 255-byte sub-blocks. */
export function lzwEncode(
  indices: Uint8Array,
  minCodeSize: number,
): Uint8Array {
  const out = new ByteWriter()
  const block: number[] = []
  let bitBuffer = 0
  let bitCount = 0
  const flushBlock = () => {
    if (block.length === 0) return
    out.byte(block.length)
    out.bytes(block)
    block.length = 0
  }
  const emit = (code: number, size: number) => {
    bitBuffer |= code << bitCount
    bitCount += size
    while (bitCount >= 8) {
      block.push(bitBuffer & 0xff)
      if (block.length === 255) flushBlock()
      bitBuffer >>>= 8
      bitCount -= 8
    }
  }
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let codeSize = minCodeSize + 1
  let next = eoi + 1
  let table = new Map<number, number>()
  emit(clear, codeSize)
  if (indices.length > 0) {
    let prefix = indices[0] as number
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i] as number
      const key = (prefix << 8) | k
      const found = table.get(key)
      if (found !== undefined) {
        prefix = found
        continue
      }
      emit(prefix, codeSize)
      if (next === 4096) {
        emit(clear, codeSize)
        next = eoi + 1
        codeSize = minCodeSize + 1
        table = new Map()
      } else {
        if (next >= 1 << codeSize) codeSize++
        table.set(key, next++)
      }
      prefix = k
    }
    emit(prefix, codeSize)
  }
  emit(eoi, codeSize)
  if (bitCount > 0) {
    block.push(bitBuffer & 0xff)
    if (block.length === 255) flushBlock()
  }
  flushBlock()
  out.byte(0)
  return out.done()
}

/** Encodes frames of one size as a looping GIF89a. */
export function encodeGif(
  frames: GifFrame[],
  width: number,
  height: number,
): Uint8Array {
  if (frames.length === 0) throw new Error('no frames to encode')
  // Palette from up to ~200k sampled pixels across all frames.
  const histogram = new Uint32Array(1 << 15)
  const pixels = width * height
  const stride = Math.max(1, Math.floor((pixels * frames.length) / 200_000))
  for (const frame of frames) {
    for (let p = 0; p < pixels; p += stride) {
      const o = p * 4
      const color = key15(
        frame.rgba[o] as number,
        frame.rgba[o + 1] as number,
        frame.rgba[o + 2] as number,
      )
      histogram[color] = (histogram[color] as number) + 1
    }
  }
  const palette = medianCutPalette(histogram)
  const table = nearestTable(palette, 256)

  const out = new ByteWriter()
  out.ascii('GIF89a')
  out.u16(width)
  out.u16(height)
  out.byte(0xf7) // global color table, 8 bits per color, 256 entries
  out.byte(0)
  out.byte(0)
  out.bytes(palette)
  // Loop forever.
  out.bytes([0x21, 0xff, 0x0b])
  out.ascii('NETSCAPE2.0')
  out.bytes([0x03, 0x01, 0x00, 0x00, 0x00])
  const indices = new Uint8Array(pixels)
  for (const frame of frames) {
    for (let p = 0; p < pixels; p++) {
      const o = p * 4
      indices[p] = table[
        key15(
          frame.rgba[o] as number,
          frame.rgba[o + 1] as number,
          frame.rgba[o + 2] as number,
        )
      ] as number
    }
    const delay = Math.max(2, Math.round(frame.delayMs / 10))
    out.bytes([0x21, 0xf9, 0x04, 0x00])
    out.u16(delay)
    out.bytes([0x00, 0x00])
    out.byte(0x2c)
    out.u16(0)
    out.u16(0)
    out.u16(width)
    out.u16(height)
    out.byte(0)
    out.byte(8)
    out.bytes(lzwEncode(indices, 8))
  }
  out.byte(0x3b)
  return out.done()
}
