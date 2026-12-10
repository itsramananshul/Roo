#!/usr/bin/env python3
"""Rebuild the rebranded Windows resource paks in packaging/windows/assets/paks.

Reuses the macOS tools unchanged:
  1. packaging/macos/tools/make-paks.py builds the four patched paks (About row
     and link, the 1x/2x logo, "BrowserOS neo" -> "Roo browser" in English).
  2. rewrite_pak() from packaging/macos/tools/rebrand-browser.py then applies
     the same product-string pass the macOS build gives every pak ("BrowserOS"
     and "Roo browser" -> "Roo"), so English menus and pages match macOS.

The one Windows difference: the theme paks number their resources differently,
so the product logo is resource 14306 here (14307 on macOS is another image).
The logo id is checked against the hash of the upstream BrowserOS logo before
anything is written.

    make-windows-paks.py --source-dir <Chrome-bin/155.0.8318.26> --out assets/paks

--source-dir is the version folder extracted from the upstream installer
(resources.pak, chrome_100_percent.pak, chrome_200_percent.pak and
Locales/en-US.pak). Node must be on PATH: resources.pak has brotli entries.
Paste the hashes it prints into build-windows.ps1; it also writes manifest.json.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
MAC_TOOLS = os.path.join(REPO, 'packaging', 'macos', 'tools')
LOGOS = os.path.join(REPO, 'packaging', 'macos', 'assets', 'paks', 'logos')

WINDOWS_LOGO_RESOURCE = 14306
# sha256 of the untouched upstream logo PNG at resource 14306, so a different
# browser build cannot get a random image replaced.
UPSTREAM_LOGO_SHA256 = {
    'chrome_100_percent.pak': '2d778857893d229d4290ff4f5e7a83c5810233a22a3c922a5018e3920f5efe5b',
    'chrome_200_percent.pak': 'f79d000a641f6bf83744e77c6d197c3087b71c59896e5c6b7f7e17d221809c95',
}

SOURCES = {
    # output name: path under the version folder
    'resources.pak': 'resources.pak',
    'chrome_100_percent.pak': 'chrome_100_percent.pak',
    'chrome_200_percent.pak': 'chrome_200_percent.pak',
    'en-US.pak': os.path.join('Locales', 'en-US.pak'),
}


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(MAC_TOOLS, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha256(path):
    with open(path, 'rb') as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--source-dir', required=True)
    ap.add_argument('--out', required=True)
    args = ap.parse_args()

    make_paks = load('make_paks', 'make-paks.py')
    rebrand = load('rebrand_browser', 'rebrand-browser.py')
    if not shutil.which('node'):
        raise SystemExit('node is required (brotli entries in resources.pak)')

    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, 'src')
        built = os.path.join(tmp, 'built')
        os.makedirs(src)
        # make-paks.py expects these four names in one folder.
        names = {'resources.pak': 'resources.pak',
                 'chrome_100_percent.pak': 'chrome_100_percent.pak',
                 'chrome_200_percent.pak': 'chrome_200_percent.pak',
                 'en-US.pak': 'locale.pak'}
        source_sha = {}
        for out_name, rel in SOURCES.items():
            path = os.path.join(args.source_dir, rel)
            if not os.path.isfile(path):
                raise SystemExit(f'missing source pak: {path}')
            shutil.copyfile(path, os.path.join(src, names[out_name]))
            source_sha[out_name] = sha256(path)

        for pak_name, want in UPSTREAM_LOGO_SHA256.items():
            blob = make_paks.Pak.read(os.path.join(src, pak_name)).get(WINDOWS_LOGO_RESOURCE)
            got = hashlib.sha256(blob).hexdigest()
            if got != want:
                raise SystemExit(f'{pak_name}: resource {WINDOWS_LOGO_RESOURCE} is not the upstream '
                                 f'logo (sha256 {got}); find the logo id for this build first')

        make_paks.LOGO_RESOURCE = WINDOWS_LOGO_RESOURCE
        sys.argv = ['make-paks.py', '--source-dir', src,
                    '--logo-1x', os.path.join(LOGOS, '1x-14307.png'),
                    '--logo-2x', os.path.join(LOGOS, '2x-14307.png'),
                    '--out', built]
        make_paks.main()
        os.replace(os.path.join(built, 'en.lproj-locale.pak'), os.path.join(built, 'en-US.pak'))

        print('\nProduct-string pass (rebrand-browser.py):')
        rebrand.APP = built
        for out_name in SOURCES:
            rebrand.rewrite_pak(os.path.join(built, out_name))

        os.makedirs(args.out, exist_ok=True)
        manifest = {}
        print()
        for out_name, rel in SOURCES.items():
            dest = os.path.join(args.out, out_name)
            shutil.copyfile(os.path.join(built, out_name), dest)
            make_paks.Pak.read(dest)  # proves the offset table and terminator
            manifest[out_name] = {
                'source_path': rel.replace(os.sep, '/'),
                'source_sha256': source_sha[out_name],
                'output_sha256': sha256(dest),
            }
            print(f'  {out_name:24} source {source_sha[out_name]}')
            print(f'  {"":24} output {manifest[out_name]["output_sha256"]}')
        manifest['logo_resource'] = WINDOWS_LOGO_RESOURCE
        with open(os.path.join(args.out, 'manifest.json'), 'w', newline='\n') as fh:
            json.dump(manifest, fh, indent=2)
            fh.write('\n')
    print('\nPaste these hashes into the $Paks table in build-windows.ps1.')


if __name__ == '__main__':
    main()
