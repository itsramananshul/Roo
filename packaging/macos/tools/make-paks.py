#!/usr/bin/env python3
"""Rebuild the four rebranded resource paks in packaging/macos/assets/paks.

The paks are Chromium v5 data packs. Layout, derived from the real files and
verified by an exact round-trip of every untouched source pak:

    u32   version (5)
    u32   reserved (1 in every 0.52.1.1 pak)
    u16   resource_count
    u16   alias_count
    resource_count x { u16 resource_id, u32 absolute_offset }   # ids ascending
    1             x { u16 0,           u32 total_file_length }   # terminator
    alias_count   x { u16 from_id,     u16 to_id }
    resource payloads, in id order; the last one runs to the terminator

Two details cost two broken releases, so they are spelled out:

1. The resource table is `resource_count + 1` entries. The extra entry has id 0
   and its offset is the total length of the finished file. If it is left at the
   old length while the payloads grew or shrank, Chromium aborts with
   "Entry #N before Entry #N-1" or "Entry #N past end". Falling back to keeping
   those six bytes verbatim makes a byte-identical round-trip of the untouched
   pak look correct while the rebuilt pak is still wrong, which is exactly how
   this shipped broken twice.

2. The alias table sits after that terminator, and payloads start right after
   the alias table. There are no padding bytes anywhere.

Usage:
    make-paks.py --source-dir DIR --logo-1x PNG --logo-2x PNG --out DIR

DIR holds the untouched paks copied out of the BrowserOS DMG:
    resources.pak, chrome_100_percent.pak, chrome_200_percent.pak, locale.pak

Run it with --check-only to prove the reader/writer against the sources without
writing anything: that check must report identical=True for all four files.
"""

import argparse
import gzip
import hashlib
import json
import os
import struct
import sys

HEADER_LEN = 12

ABOUT_RESOURCE = 21257
LOGO_RESOURCE = 14307

ABOUT_TEXT_OLD = b'BrowserOS - '
ABOUT_TEXT_NEW = b'Roo browser - '
ABOUT_URL_OLD = b'http://docs.browseros.com/'
ABOUT_URL_NEW = b'https://github.com/itsramananshul/Roo'
LOCALE_OLD = b'BrowserOS neo'
LOCALE_NEW = b'Roo browser'


class Pak:
    def __init__(self, version, reserved, entries, aliases):
        self.version = version
        self.reserved = reserved
        self.entries = entries      # [(id, bytes)] in file order
        self.aliases = aliases      # [(u16, u16)]

    @classmethod
    def read(cls, path):
        d = open(path, 'rb').read()
        version, reserved = struct.unpack_from('<II', d, 0)
        count, alias_count = struct.unpack_from('<HH', d, 8)
        if version != 5:
            raise SystemExit(f"{path}: unsupported pak version {version}")
        pos = HEADER_LEN
        ids, offs = [], []
        for _ in range(count):
            rid, roff = struct.unpack_from('<HI', d, pos)
            ids.append(rid)
            offs.append(roff)
            pos += 6
        term_id, total = struct.unpack_from('<HI', d, pos)
        pos += 6
        if term_id != 0:
            raise SystemExit(f"{path}: expected a zero terminator id, found {term_id}")
        if total != len(d):
            raise SystemExit(f"{path}: terminator says {total} bytes, file is {len(d)}")
        if ids != sorted(ids):
            raise SystemExit(f"{path}: resource ids are not ascending")
        if offs != sorted(offs):
            raise SystemExit(f"{path}: offsets are not ascending")
        if not offs or offs[0] < pos + 4 * alias_count or offs[-1] >= total:
            raise SystemExit(f"{path}: offsets do not fit between the tables and EOF")
        aliases = []
        for _ in range(alias_count):
            aliases.append(struct.unpack_from('<HH', d, pos))
            pos += 4
        if pos != offs[0]:
            raise SystemExit(f"{path}: payloads start at {offs[0]}, tables end at {pos}")
        entries = []
        for i, rid in enumerate(ids):
            start = offs[i]
            end = offs[i + 1] if i + 1 < len(ids) else total
            if end < start:
                raise SystemExit(f"{path}: resource {rid} has a negative length")
            entries.append((rid, d[start:end]))
        return cls(version, reserved, entries, aliases)

    def to_bytes(self):
        if len(self.entries) > 0xFFFE or len(self.aliases) > 0xFFFF:
            raise SystemExit('resource or alias count exceeds the u16 limits')
        base = HEADER_LEN + 6 * (len(self.entries) + 1) + 4 * len(self.aliases)
        payload_total = sum(len(blob) for _, blob in self.entries)
        out = bytearray()
        out += struct.pack('<IIHH', self.version, self.reserved,
                           len(self.entries), len(self.aliases))
        running = base
        for rid, blob in self.entries:
            out += struct.pack('<HI', rid, running)
            running += len(blob)
        # Terminator: id 0 and the length of the finished file.
        out += struct.pack('<HI', 0, base + payload_total)
        for a, b in self.aliases:
            out += struct.pack('<HH', a, b)
        for _, blob in self.entries:
            out += blob
        return bytes(out)

    def replace(self, rid, blob):
        for i, (existing, _) in enumerate(self.entries):
            if existing == rid:
                self.entries[i] = (rid, blob)
                return
        raise SystemExit(f'resource {rid} not present')

    def get(self, rid):
        for existing, blob in self.entries:
            if existing == rid:
                return blob
        raise SystemExit(f'resource {rid} not present')


def gunzip(blob, path, rid):
    if not blob.startswith(b'\x1f\x8b'):
        return blob
    try:
        return gzip.decompress(blob)
    except Exception as exc:
        raise SystemExit(f'{path}: resource {rid} is not valid gzip: {exc}')


def gzip_bytes(data):
    # mtime=0 keeps the output deterministic between machines.
    return gzip.compress(data, compresslevel=9, mtime=0)


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def roundtrip_check(sources):
    ok = True
    for name, path in sources.items():
        original = open(path, 'rb').read()
        rebuilt = Pak.read(path).to_bytes()
        same = original == rebuilt
        ok = ok and same
        print(f"  {name}: {len(original)} bytes, round-trip identical={same}")
        if not same:
            for i, (a, b) in enumerate(zip(original, rebuilt)):
                if a != b:
                    print(f"    first difference at byte {i}: "
                          f"{original[i:i+12].hex()} vs {rebuilt[i:i+12].hex()}")
                    break
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--source-dir', required=True,
                    help='directory holding the untouched paks from the DMG')
    ap.add_argument('--logo-1x', help='PNG for chrome_100_percent.pak resource 14307')
    ap.add_argument('--logo-2x', help='PNG for chrome_200_percent.pak resource 14307')
    ap.add_argument('--out', help='directory to write the four patched paks into')
    ap.add_argument('--check-only', action='store_true',
                    help='only prove the reader/writer against the sources')
    ap.add_argument('--version', default='0.52.1.1', help='BrowserOS version for the report')
    args = ap.parse_args()

    sources = {
        'resources.pak': os.path.join(args.source_dir, 'resources.pak'),
        'chrome_100_percent.pak': os.path.join(args.source_dir, 'chrome_100_percent.pak'),
        'chrome_200_percent.pak': os.path.join(args.source_dir, 'chrome_200_percent.pak'),
        'locale.pak': os.path.join(args.source_dir, 'locale.pak'),
    }
    for name, path in sources.items():
        if not os.path.isfile(path):
            raise SystemExit(f'missing source pak: {path}')

    print(f'Round-trip check against the untouched {args.version} paks:')
    if not roundtrip_check(sources):
        raise SystemExit('reader/writer does not reproduce the sources; refusing to write paks')
    if args.check_only:
        print('check-only: no files written')
        return

    if not (args.logo_1x and args.logo_2x and args.out):
        raise SystemExit('--logo-1x, --logo-2x and --out are required when building')
    for path in (args.logo_1x, args.logo_2x):
        if not open(path, 'rb').read(8) == b'\x89PNG\r\n\x1a\n':
            raise SystemExit(f'{path} is not a PNG')
    os.makedirs(args.out, exist_ok=True)

    outputs = {}

    # 1. resources.pak: the About row and the About link in the about page.
    pak = Pak.read(sources['resources.pak'])
    about = gunzip(pak.get(ABOUT_RESOURCE), 'resources.pak', ABOUT_RESOURCE)
    if about.count(ABOUT_TEXT_OLD) != 1:
        raise SystemExit(f"resources.pak: expected one {ABOUT_TEXT_OLD!r}, "
                         f"found {about.count(ABOUT_TEXT_OLD)}")
    if about.count(ABOUT_URL_OLD) != 1:
        raise SystemExit(f"resources.pak: expected one {ABOUT_URL_OLD!r}, "
                         f"found {about.count(ABOUT_URL_OLD)}")
    about = about.replace(ABOUT_TEXT_OLD, ABOUT_TEXT_NEW).replace(ABOUT_URL_OLD, ABOUT_URL_NEW)
    pak.replace(ABOUT_RESOURCE, gzip_bytes(about))
    outputs['resources.pak'] = pak

    # 2. The two logo paks.
    for name, logo in (('chrome_100_percent.pak', args.logo_1x),
                       ('chrome_200_percent.pak', args.logo_2x)):
        pak = Pak.read(sources[name])
        pak.replace(LOGO_RESOURCE, open(logo, 'rb').read())
        outputs[name] = pak

    # 3. The English locale: every "BrowserOS neo" becomes "Roo browser".
    pak = Pak.read(sources['locale.pak'])
    replaced = 0
    for rid, blob in list(pak.entries):
        plain = gunzip(blob, 'locale.pak', rid)
        if LOCALE_OLD not in plain:
            continue
        plain = plain.replace(LOCALE_OLD, LOCALE_NEW)
        pak.replace(rid, gzip_bytes(plain) if blob.startswith(b'\x1f\x8b') else plain)
        replaced += 1
    print(f'  locale.pak: rewrote {replaced} resources')
    outputs['en.lproj-locale.pak'] = pak

    # Write, then prove each output parses and carries the intended content.
    print()
    report = {}
    for name, pak in outputs.items():
        out_path = os.path.join(args.out, name)
        data = pak.to_bytes()
        open(out_path, 'wb').write(data)

        reread = Pak.read(out_path)
        if [(rid, len(b)) for rid, b in reread.entries] != [(rid, len(b)) for rid, b in pak.entries]:
            raise SystemExit(f'{name}: re-read does not match what was written')
        if reread.aliases != pak.aliases:
            raise SystemExit(f'{name}: the alias table changed on write')
        if os.path.getsize(out_path) != Pak.read(out_path).to_bytes().__len__():
            raise SystemExit(f'{name}: written length is inconsistent')

        if name == 'resources.pak':
            check = gunzip(reread.get(ABOUT_RESOURCE), name, ABOUT_RESOURCE)
            if ABOUT_TEXT_NEW not in check or ABOUT_URL_NEW not in check:
                raise SystemExit('resources.pak: About text or link missing from the output')
            if ABOUT_TEXT_OLD in check or ABOUT_URL_OLD in check:
                raise SystemExit('resources.pak: old About text or link still present')
        elif name.startswith('chrome_'):
            if not reread.get(LOGO_RESOURCE).startswith(b'\x89PNG\r\n\x1a\n'):
                raise SystemExit(f'{name}: logo resource is not a PNG')
        else:
            for rid, blob in reread.entries:
                plain = gunzip(blob, name, rid)
                if LOCALE_OLD in plain:
                    raise SystemExit(f'{name}: resource {rid} still says {LOCALE_OLD!r}')

        digest = sha256(out_path)
        report[name] = digest
        print(f'  {name:28} {len(data):>10} bytes  sha256 {digest}')

    print()
    print('Update assets/paks/manifest.json "output_sha256" and the four')
    print('*_OUT_SHA256 constants in build-macos.sh with the values above.')


if __name__ == '__main__':
    main()
