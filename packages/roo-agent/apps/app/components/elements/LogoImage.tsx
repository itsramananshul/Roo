import { type FC, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'

interface LogoImageProps {
  src?: string
  label: string
  size: number
  decorative?: boolean
  className?: string
}

interface Logo {
  url: string
  monochrome: boolean
}

const OPAQUE = 250
const TRANSPARENT = 16
const PLATE_TOLERANCE = 24
const MAX_PIXELS_PER_SIDE = 128

async function prepareLogo(src: string): Promise<Logo | undefined> {
  const image = new Image()
  image.src = src
  await image.decode()
  const scale = Math.min(
    1,
    MAX_PIXELS_PER_SIDE / Math.max(image.naturalWidth, image.naturalHeight),
  )
  const width = Math.round(image.naturalWidth * scale)
  const height = Math.round(image.naturalHeight * scale)
  if (width < 2 || height < 2) return undefined

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  ctx.drawImage(image, 0, 0, width, height)
  const pixels = ctx.getImageData(0, 0, width, height)
  const data = pixels.data
  const distance = (a: number, b: number) =>
    Math.max(
      Math.abs(data[a] - data[b]),
      Math.abs(data[a + 1] - data[b + 1]),
      Math.abs(data[a + 2] - data[b + 2]),
    )
  const plateAt = (inset: number) => {
    const left = inset
    const right = width - inset - 1
    const top = inset
    const bottom = height - inset - 1
    const corners = [
      top * width + left,
      top * width + right,
      bottom * width + left,
      bottom * width + right,
    ].map((index) => index * 4)
    return corners.every(
      (index) =>
        data[index + 3] >= OPAQUE &&
        distance(index, corners[0]) <= PLATE_TOLERANCE,
    )
      ? corners[0]
      : undefined
  }
  const minSide = Math.min(width, height)
  let plate = plateAt(0)
  if (plate === undefined && minSide >= 12) {
    // A rounded plate can leave clear corners while still touching every edge.
    const rounded = plateAt(Math.floor(minSide / 8))
    const sides = [
      Math.floor(width / 2),
      (height - 1) * width + Math.floor(width / 2),
      Math.floor(height / 2) * width,
      Math.floor(height / 2) * width + width - 1,
    ].map((index) => index * 4)
    if (
      rounded !== undefined &&
      sides.every(
        (side) =>
          data[side + 3] >= OPAQUE &&
          distance(side, rounded) <= PLATE_TOLERANCE,
      )
    ) {
      plate = rounded
    }
  }
  const outside = new Uint8Array(width * height)
  const queue: number[] = []
  const visit = (x: number, y: number) => {
    const index = y * width + x
    const offset = index * 4
    if (
      !outside[index] &&
      (data[offset + 3] <= TRANSPARENT ||
        (plate !== undefined && distance(offset, plate) <= PLATE_TOLERANCE))
    ) {
      outside[index] = 1
      queue.push(index)
    }
  }

  for (let x = 0; x < width; x++) {
    visit(x, 0)
    visit(x, height - 1)
  }
  for (let y = 1; y < height - 1; y++) {
    visit(0, y)
    visit(width - 1, y)
  }
  for (let i = 0; i < queue.length; i++) {
    const x = queue[i] % width
    const y = Math.floor(queue[i] / width)
    if (x > 0) visit(x - 1, y)
    if (x + 1 < width) visit(x + 1, y)
    if (y > 0) visit(x, y - 1)
    if (y + 1 < height) visit(x, y + 1)
  }
  if (queue.length < Math.max(2, Math.floor((width * height) / 50))) {
    return undefined
  }

  let left = width
  let right = -1
  let top = height
  let bottom = -1
  let monochrome = true
  for (let index = 0; index < outside.length; index++) {
    const offset = index * 4
    if (outside[index] || data[offset + 3] <= TRANSPARENT) {
      data[offset + 3] = 0
      continue
    }
    const x = index % width
    const y = Math.floor(index / width)
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
    const channels = [data[offset], data[offset + 1], data[offset + 2]]
    monochrome &&= Math.max(...channels) - Math.min(...channels) < 16
  }

  const inkWidth = right - left + 1
  const inkHeight = bottom - top + 1
  if (inkWidth < 2 || inkHeight < 2) return undefined
  ctx.putImageData(pixels, 0, 0)
  const output = document.createElement('canvas')
  output.width = Math.max(inkWidth, inkHeight)
  output.height = output.width
  output
    .getContext('2d')
    ?.drawImage(
      canvas,
      left,
      top,
      inkWidth,
      inkHeight,
      Math.floor((output.width - inkWidth) / 2),
      Math.floor((output.height - inkHeight) / 2),
      inkWidth,
      inkHeight,
    )
  return { url: output.toDataURL(), monochrome }
}

/** Draw only the artwork, using the existing browser cache or a bundled image. */
export const LogoImage: FC<LogoImageProps> = ({
  src,
  label,
  size,
  decorative,
  className,
}) => {
  const [loaded, setLoaded] = useState<{ src: string; logo: Logo }>()
  const logo = loaded?.src === src ? loaded?.logo : undefined

  useEffect(() => {
    if (!src) return
    let active = true
    void prepareLogo(src).then(
      (logo) => {
        if (active && logo) setLoaded({ src, logo })
      },
      () => undefined,
    )
    return () => {
      active = false
    }
  }, [src])

  return (
    <span
      aria-hidden={decorative}
      aria-label={decorative ? undefined : label}
      role="img"
      className={cn(
        'inline-grid shrink-0 place-items-center leading-none',
        className,
      )}
      style={{ width: size, height: size }}
    >
      {logo?.monochrome ? (
        <span
          aria-hidden="true"
          className="size-full bg-current"
          style={{ mask: `url(${logo.url}) center / contain no-repeat` }}
        />
      ) : logo ? (
        <img src={logo.url} alt="" className="size-full object-contain" />
      ) : (
        <span className="font-semibold" style={{ fontSize: size * 0.7 }}>
          {[...label.trim()][0]?.toLocaleUpperCase() ?? '•'}
        </span>
      )}
    </span>
  )
}
