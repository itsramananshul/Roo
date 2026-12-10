#!/usr/bin/env python3
# Copyright 2026 Roo contributors
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Draws the Windows installer's wizard images from Roo's panda icon.

    python3 packaging/windows/tools/make-installer-images.py [--font PATH]

Writes packaging/windows/installer/wizard-large-{100,150,200}.bmp (the side
panel on the welcome and finish pages) and wizard-small-{100,150,200}.bmp (the
corner of the other pages) at the sizes Inno Setup 6 picks from for 100%, 150%
and 200% display scaling. 24-bit BMP, which every Inno Setup 6 release reads.
Needs Pillow. The output is committed, so a build does not run this.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3]
ICON = ROOT / 'packaging/macos/assets/AppIcon.xcassets/AppIcon.appiconset/icon_1024.png'
OUT = ROOT / 'packaging/windows/installer'

LARGE = {100: (164, 314), 150: (246, 471), 200: (328, 628)}
SMALL = {100: (55, 55), 150: (83, 80), 200: (110, 106)}

TOP = (255, 255, 255)
BOTTOM = (226, 241, 222)  # a pale bamboo green, from the leaf in the icon
INK = (28, 28, 28)
MARK = (255, 0, 255)  # never in the icon


def gradient(size: tuple[int, int]) -> Image.Image:
    width, height = size
    image = Image.new('RGB', size, TOP)
    draw = ImageDraw.Draw(image)
    for y in range(height):
        t = y / max(1, height - 1)
        color = tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM))
        draw.line([(0, y), (width, y)], fill=color)
    return image


def panda(side: int) -> Image.Image:
    """The icon with its square white backdrop made transparent."""
    icon = Image.open(ICON).convert('RGBA')
    # Mark the backdrop by filling from the corners on an opaque copy. Only
    # the backdrop is reached: the face is white too, but the black outline
    # encloses it.
    marked = Image.new('RGB', icon.size, (255, 255, 255))
    marked.paste(icon, (0, 0), icon)
    for corner in [(0, 0), (icon.width - 1, 0), (0, icon.height - 1),
                   (icon.width - 1, icon.height - 1)]:
        ImageDraw.floodfill(marked, corner, MARK, thresh=40)
    backdrop = Image.new('L', icon.size, 0)
    backdrop.putdata([255 if px == MARK else 0 for px in marked.getdata()])
    alpha = Image.composite(Image.new('L', icon.size, 0), icon.getchannel('A'), backdrop)
    icon.putalpha(alpha)
    return icon.resize((side, side), Image.LANCZOS)


def font(path: str | None, size: int) -> ImageFont.ImageFont:
    candidates = [path] if path else []
    candidates += [
        '/System/Library/Fonts/SFNSRounded.ttf',
        '/System/Library/Fonts/HelveticaNeue.ttc',
        'C:/Windows/Fonts/segoeuib.ttf',
        'DejaVuSans-Bold.ttf',
    ]
    for candidate in candidates:
        try:
            return ImageFont.truetype(candidate, size)
        except OSError:
            continue
    return ImageFont.load_default()


def centered_text(draw: ImageDraw.ImageDraw, width: int, y: int, text: str,
                  face: ImageFont.ImageFont, fill: tuple[int, int, int]) -> None:
    left, _, right, _ = draw.textbbox((0, 0), text, font=face)
    draw.text(((width - (right - left)) / 2 - left, y), text, font=face, fill=fill)


def large(size: tuple[int, int], font_path: str | None) -> Image.Image:
    width, height = size
    image = gradient(size)
    side = round(width * 0.78)
    icon = panda(side)
    top = round(height * 0.2)
    image.paste(icon, ((width - side) // 2, top), icon)
    draw = ImageDraw.Draw(image)
    title_y = top + side + round(height * 0.05)
    centered_text(draw, width, title_y, 'Roo', font(font_path, round(width * 0.2)), INK)
    return image


def small(size: tuple[int, int]) -> Image.Image:
    width, height = size
    image = Image.new('RGB', size, TOP)
    side = min(width, height)
    icon = panda(side)
    image.paste(icon, ((width - side) // 2, (height - side) // 2), icon)
    return image


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--font', help='TrueType font for the title')
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    for scale, size in LARGE.items():
        large(size, args.font).save(OUT / f'wizard-large-{scale}.bmp')
    for scale, size in SMALL.items():
        small(size).save(OUT / f'wizard-small-{scale}.bmp')
    print(f'wrote {len(LARGE) + len(SMALL)} images to {OUT.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
