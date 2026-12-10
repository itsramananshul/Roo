#!/usr/bin/env python3
"""Rebrand the extracted Windows browser (installer payload Chrome-bin) as Roo.

    rebrand-windows.py patch  <browser dir>   rename, patch binaries and paks
    rebrand-windows.py verify <browser dir>   fail on any upstream name left

<browser dir> holds chrome.exe (or RooNav.exe once patched) and the version
folder. build-windows.ps1 runs `patch`, then stamps version resources and icons
with rcedit, then `verify`. The Windows counterpart of
packaging/macos/tools/rebrand-browser.py, whose pak rewriting it reuses as is.

What `patch` does
  1. Deletes the upstream agent server folder and the Start-tile images
     (VisualElements, unused without the installer's manifest), and renames the
     bundled-extension folder to roo_extension_bundle.
  2. Renames chrome.exe to RooNav.exe. The browser finds itself by module path;
     the few places that name the executable (in-place update renames, App
     Paths, the PWA proxy and the notification helper) get the same-length
     "chrome.exe" -> "RooNav.exe" patch below, so they stay consistent.
  3. Patches every PE file (exe, dll) with same-length byte replacements, in
     both ASCII and UTF-16LE (Windows UI strings are UTF-16). Same length is
     required: these are compiled-in literals whose lengths the compiler may
     have folded into code.
       install constants (chrome_elf.dll, notification_helper.exe):
         product path "BrowserClaw"  -> "Roo\\browser"  default data folder
             %LOCALAPPDATA%\\Roo\\browser\\User Data for a bare launch, and the
             registry root HKCU\\Software\\Roo\\browser
         app id "BrowserClaw"        -> "Roo-Browser"   taskbar/toast AppUserModelID
         app name "BrowserOS neo"    -> "Roo Navigator"
         ProgIDs "BClawHTML"/"BClawPDF" -> "RooBrHTML"/"RooBrPDF"
         URL scheme "browserclaw"    -> "roo-browser"
       everywhere else: the macOS table (names, flags page, toolbar, errors),
       PostHog / Sentry endpoints and keys, cdn.browseros.com -> *.invalid.
     The Sentry minidump URL in chrome_elf.dll is Crashpad's upload target, so
     no crash report can leave the machine.
  4. Rewrites the product strings in every pak with rebrand-browser.py's
     rewrite_pak (gzip and brotli entries; brotli goes through node), then a
     few Windows extras (PAK_EXTRA): the onboarding page's "neo" suffix (the
     "Hi, I'm ... neo" scene and its copy) and the Lighthouse Sentry DSN.

`verify` fails on any file or folder name, PE string (ASCII or UTF-16) or
visible pak string from FORBIDDEN, except Lighthouse's third-party catalogue
entries for sentry.io (PAK_ALLOWED), which are data about websites, not a
telemetry endpoint.

For the browser built from source (packages/browser), the names are already
Roo, so only two modes apply:

    rebrand-windows.py stage      <browser dir>   rename chrome.exe, drop unused folders
    rebrand-windows.py verify-roo <browser dir>   strict check, listed exceptions only

`stage` deletes the bundled server (Roo ships its own server folder) and the
Start-tile images, renames chrome.exe to RooNav.exe and applies only the
same-length "chrome.exe" -> "RooNav.exe" patch. `verify-roo` fails on any
"BrowserOS", "browseros", "BrowserClaw", "browserclaw" (any case), BClaw,
browseros.com, posthog.com or sentry.io in file names, PE files (ASCII and
UTF-16) and pak text, except the strings in ROO_ALLOWED.

Internal identifiers stay: the chrome.browserOS extension API, browseros.* pref
keys, --browseros-* switches, BROWSEROS_DIR / BROWSERCLAW_* environment names,
source paths and trace/enum names. Renaming them would break the profile or the
agent, and none is shown to a user.
"""

import gzip
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MAC_TOOLS = os.path.join(HERE, '..', '..', 'macos', 'tools')

OLD_EXE = 'chrome.exe'
NEW_EXE = 'RooNav.exe'
OLD_EXT_DIR = 'browseros_extensions'
NEW_EXT_DIR = 'roo_extension_bundle'
PRODUCT_PATH = 'Roo\\browser'
APP_ID = 'Roo-Browser'
GZIP = b'\x1f\x8b'
BROTLI = b'\x1e\x9b'


def u16(s):
    return s.encode('utf-16-le')


# (old, new) text replacements, applied in order, each in ASCII and UTF-16LE.
# Longer strings first so a shorter one never splits them.
TEXT = [
    ('com.browseros.BrowserClaw', 'com.roo.browser.navigator'),
    ('https://cdn.browseros.com/', 'https://no-update.invalid/'),
    ('https://us.i.posthog.com/i/v0/e/', 'https://no-telemetry.invalid/e/x'),
    ('Your computer has run out of resources and cannot start BrowserOS neo.',
     'Your computer has run out of resources and cannot start Roo Navigator.'),
    ('BrowserOS Agent', "Roo's assistant"),
    ('Ask BrowserOS', 'Ask Roo Agent'),
    ('BrowserOS server', 'Roo agent server'),
    ('BrowserOS extension', 'Roo Agent extension'),
    ('BrowserOS Alpha Features', 'Roo Alpha Features      '),
    ('Enables BrowserOS alpha features.', 'Enables Roo alpha features.      '),
    ('BrowserOS Keyboard Shortcuts', 'Roo Keyboard Shortcuts      '),
    ('Enables BrowserOS keyboard shortcuts', 'Enables Roo keyboard shortcuts      '),
    ('BrowserOS_Mac', 'RooBrowserMac'),
    ('Copyright 2026 BrowserOS. All rights reserved.',
     'Copyright 2026 Roo contributors. All rights   '),
    ('BrowserOS neo', 'Roo Navigator'),
    ('browseros-claw-server', 'roo-browser-agent-srv'),
    ('BClawHTML', 'RooBrHTML'),
    ('BClawPDF', 'RooBrPDF'),
    ('Software\\BrowserClaw\\WinSparkle', 'Software\\' + PRODUCT_PATH + '\\WinSparkle'),
    ('BrowserClaw', APP_ID),
    ('.browserclaw', '.roo\\browser'),
    ('browserclaw', 'roo-browser'),
    (OLD_EXT_DIR, NEW_EXT_DIR),
]
for a, b in TEXT:
    assert len(a) == len(b), (a, b)

# Third-party analytics keys and the crash upload URL are matched by shape, as
# in rebrand-browser.py, so this script does not have to carry them.
ASCII_PATTERNS = [
    (re.compile(rb'phc_[A-Za-z0-9]{20,64}'), lambda m: b'phc_' + b'0' * (len(m.group(0)) - 4)),
    (re.compile(rb'https://[a-z0-9]+\.ingest\.[a-z.]*sentry\.io/[\x21-\x7e]*'),
     lambda m: (b'https://no-crash-report.invalid/' + b'x' * 400)[:len(m.group(0))]),
]

# Checked in every file after rcedit (case-sensitive), ASCII and UTF-16LE.
FORBIDDEN = ['BrowserOS neo', 'BrowserClaw', 'browserclaw', 'posthog.com', 'sentry.io',
             'cdn.browseros.com', 'BClaw']
# Checked in UTF-16LE only: Windows UI text. ASCII "BrowserOS" stays in
# internal names (BrowserOSToast, source paths, log tags).
FORBIDDEN_U16 = ['BrowserOS']
# Pak text, after decompression. "BrowserOS" counts only as a visible word, the
# way rebrand-browser.py's PAK_TEXT matches it: $i18n{aboutBrowserOSVersion}
# and similar keys are identifiers.
FORBIDDEN_PAK = ['BrowserOS', 'BrowserClaw', 'browserclaw', 'posthog.com', 'sentry.io']
# Stock Chromium text that may keep "sentry.io": DevTools' Lighthouse ships a
# catalogue of third-party services (name, homepage, domains) to classify the
# requests of an audited page. It is data, not an endpoint. Lighthouse's own
# error-reporting DSN in the same bundle is neutralised by PAK_EXTRA.
PAK_ALLOWED = ['homepage:"https://sentry.io/"', '"*.sentry.io"']
# Extra pak rewrites (all entry kinds, brotli included), as
# (only in entries containing this marker, or None; pattern; replacement).
# The first-run onboarding app (the entry with its "hi-scene" step) calls the
# product "neo" on its own: the heading is "Hi, I'm BrowserOS" plus a separate
# italic "neo", and the demo text says "Use neo", "neo is typing" and so on.
# Only visible words change; ids such as from:"neo" stay.
ONBOARDING = b'id:"hi-scene"'
NEO_VISIBLE = rb'(?:(?<=[ "])neo(?= )|(?<= )neo(?=[,.;:!?]))'
PAK_EXTRA = [
    (None, re.compile(rb'([0-9a-f]{32}(?::[0-9a-f]{32})?)@sentry\.io/'), rb'\1@sentry.invalid/'),
    (ONBOARDING, re.compile(rb'," ",\w+\.jsx\("em",\{className:"[^"]*",children:"neo"\}\)'), b''),
    (ONBOARDING, re.compile(NEO_VISIBLE), b'Roo'),
]


def log(msg):
    print(f'  {msg}')


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(MAC_TOOLS, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def is_pe(path):
    try:
        with open(path, 'rb') as fh:
            return fh.read(2) == b'MZ'
    except OSError:
        return False


def version_dir(root):
    dirs = [d for d in os.listdir(root)
            if re.fullmatch(r'\d+\.\d+\.\d+\.\d+', d) and os.path.isdir(os.path.join(root, d))]
    if len(dirs) != 1:
        raise SystemExit(f'expected one version folder in {root}, found {dirs}')
    return os.path.join(root, dirs[0])


def replace_install_constants(data, path):
    """chrome_elf.dll and notification_helper.exe carry the install-mode table.
    The product path literal sits right after "\\Application"; the other
    "BrowserClaw" in the table is the AppUserModelID base."""
    old = u16('BrowserClaw') + b'\0\0'
    count = 0
    pos = 0
    while True:
        i = data.find(old, pos)
        if i < 0:
            break
        before = data[max(0, i - 40):i]
        new = PRODUCT_PATH if u16('\\Application') in before else APP_ID
        data[i:i + len(old)] = u16(new) + b'\0\0'
        count += 1
        pos = i + len(old)
    return count


def patch_pe(path):
    with open(path, 'rb') as fh:
        data = bytearray(fh.read())
    original = bytes(data)
    if os.path.basename(path).lower() in ('chrome_elf.dll', 'notification_helper.exe'):
        n = replace_install_constants(data, path)
        if n and n != 2:
            raise SystemExit(f'{path}: expected the product path and app id, found {n} install constants')
    for a, b in TEXT:
        for old, new in ((a.encode('latin1'), b.encode('latin1')), (u16(a), u16(b))):
            data[:] = data.replace(old, new)
    # Remaining standalone UTF-16 "BrowserOS" (company and updater names).
    data[:] = re.sub(re.escape(u16('BrowserOS')) + rb'(?=\0\0)', u16('Roo Agent'), bytes(data))
    data[:] = re.sub(rb'\0BrowserOS\0', b'\0Roo Agent\0', bytes(data))
    for rx, fn in ASCII_PATTERNS:
        data[:] = rx.sub(fn, bytes(data))
    # The executable's own name, wherever the browser refers to it.
    data[:] = data.replace(u16(OLD_EXE), u16(NEW_EXE))
    if len(data) != len(original):
        raise SystemExit(f'{path}: size changed while patching')
    if bytes(data) != original:
        with open(path, 'wb') as fh:
            fh.write(data)
        return 1
    return 0


def patch(root):
    rebrand = load('rebrand_browser', 'rebrand-browser.py')
    vdir = version_dir(root)

    print('==> Removing unused upstream parts')
    for leftover in ('BrowserClawServer', 'VisualElements'):
        p = os.path.join(vdir, leftover)
        if os.path.isdir(p):
            shutil.rmtree(p)
            log(f'deleted {leftover}')
    old_ext, new_ext = os.path.join(vdir, OLD_EXT_DIR), os.path.join(vdir, NEW_EXT_DIR)
    if os.path.isdir(old_ext):
        os.replace(old_ext, new_ext)
        log(f'renamed {OLD_EXT_DIR} -> {NEW_EXT_DIR}')

    print('==> Renaming the browser executable')
    old_exe, new_exe = os.path.join(root, OLD_EXE), os.path.join(root, NEW_EXE)
    if os.path.isfile(old_exe):
        os.replace(old_exe, new_exe)
        log(f'{OLD_EXE} -> {NEW_EXE}')
    if not os.path.isfile(new_exe):
        raise SystemExit(f'browser executable not found: {new_exe}')

    print('==> Patching compiled-in names (same length, ASCII and UTF-16)')
    changed = 0
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            p = os.path.join(dirpath, name)
            if is_pe(p):
                changed += patch_pe(p)
    log(f'{changed} PE file(s) changed')

    print('==> Rewriting product strings in resource paks')
    rebrand.APP = root
    for dirpath, _, filenames in os.walk(root):
        for name in sorted(filenames):
            if name.endswith('.pak'):
                rebrand.rewrite_pak(os.path.join(dirpath, name))
                rewrite_pak_extra(rebrand, os.path.join(dirpath, name))


NODE_PAK_DUMP = r"""
const fs=require('fs'),z=require('zlib');const d=fs.readFileSync(process.argv[1]);
const rx=new RegExp(process.argv[2]);const n=d.readUInt16LE(8);const out={};
for(let i=0;i<n;i++){const id=d.readUInt16LE(12+6*i),o=d.readUInt32LE(14+6*i),e=d.readUInt32LE(14+6*(i+1));
 if(d[o]===0x1e&&d[o+1]===0x9b){const p=z.brotliDecompressSync(d.subarray(o+8,e));
  if(rx.test(p.toString('latin1')))out[id]=p.toString('base64');}}
process.stdout.write(JSON.stringify(out));"""


def rewrite_pak_extra(rebrand, path):
    import base64
    raw, pak = rebrand.pak_read(path)
    entries = pak[2]
    brotli = {}
    if any(d[:2] == BROTLI for _, d in entries):
        res = subprocess.run([shutil.which('node'), '-e', NODE_PAK_DUMP, path,
                              r'sentry\.io/|id:"hi-scene"'],
                             capture_output=True, check=True)
        brotli = {int(k): base64.b64decode(v) for k, v in json.loads(res.stdout).items()}
    changed = 0
    for entry in entries:
        rid, data = entry
        if data[:2] == GZIP:
            plain, kind = gzip.decompress(data), 'gz'
        elif data[:2] == BROTLI:
            if rid not in brotli:
                continue
            plain, kind = brotli[rid], 'br'
        else:
            plain, kind = data, 'raw'
        new = plain
        for marker, rx, rep in PAK_EXTRA:
            if marker is None or marker in plain:
                new = rx.sub(rep, new)
        if new == plain:
            continue
        if kind == 'gz':
            entry[1] = gzip.compress(new, compresslevel=9, mtime=0)
        elif kind == 'br':
            entry[1] = BROTLI + len(new).to_bytes(6, 'little') + rebrand.brotli_compress(new)
        else:
            entry[1] = new
        changed += 1
    if changed:
        tmp = path + '.rebrand-tmp'
        with open(tmp, 'wb') as fh:
            fh.write(rebrand.pak_write(pak))
        rebrand.pak_read(tmp)
        os.replace(tmp, path)
        log(f'pak {os.path.basename(path)}: {changed} more entries rewritten '
            '(reporting endpoint, onboarding text)')


NODE_PAK_SCAN = r"""
const fs=require('fs'),z=require('zlib');const d=fs.readFileSync(process.argv[1]);
const needles=JSON.parse(process.argv[2]),allowed=JSON.parse(process.argv[3]);const n=d.readUInt16LE(8);const hits=[];
for(let i=0;i<n;i++){const id=d.readUInt16LE(12+6*i),o=d.readUInt32LE(14+6*i),e=d.readUInt32LE(14+6*(i+1));
 let p=d.subarray(o,e);
 try{ if(p[0]===0x1e&&p[1]===0x9b)p=z.brotliDecompressSync(p.subarray(8)); else if(p[0]===0x1f&&p[1]===0x8b)p=z.gunzipSync(p);}catch(x){}
 let t8=p.toString('latin1'),t16=p.toString('utf16le');
 for(const a of allowed){t8=t8.split(a).join('');t16=t16.split(a).join('');}
 for(const s of needles){const rx=s==='BrowserOS'?/(?<![A-Za-z0-9_.{])BrowserOS(?![A-Za-z0-9_])/:null;
  if(rx?(rx.test(t8)||rx.test(t16)):(t8.includes(s)||t16.includes(s)))hits.push(id+':'+s);}
 if(t8.includes('id:"hi-scene"')&&(/(?:(?<=[ "])neo(?= )|(?<= )neo(?=[,.;:!?]))/.test(t8)||t8.includes('children:"neo"')))
  hits.push(id+':onboarding still says neo');}
process.stdout.write(JSON.stringify(hits));"""


def verify(root):
    problems = []
    node = shutil.which('node')
    if not node:
        raise SystemExit('node is required to check brotli-compressed pak entries')
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            if re.search(r'(?i)browseros|browserclaw|claw', name):
                problems.append(f'name: {os.path.relpath(os.path.join(dirpath, name), root)}')
        for name in filenames:
            p = os.path.join(dirpath, name)
            rel = os.path.relpath(p, root)
            if name.endswith('.pak'):
                res = subprocess.run([node, '-e', NODE_PAK_SCAN, p, json.dumps(FORBIDDEN_PAK),
                                      json.dumps(PAK_ALLOWED)],
                                     capture_output=True, check=True)
                for hit in json.loads(res.stdout):
                    problems.append(f'{rel}: resource {hit}')
                continue
            with open(p, 'rb') as fh:
                data = fh.read()
            for s in FORBIDDEN:
                for enc, needle in (('ascii', s.encode('latin1')), ('utf-16', u16(s))):
                    if needle in data:
                        problems.append(f'{rel}: {enc} {s!r} x{data.count(needle)}')
            for s in FORBIDDEN_U16:
                if u16(s) in data:
                    problems.append(f'{rel}: utf-16 {s!r} x{data.count(u16(s))}')
    if not os.path.isfile(os.path.join(root, NEW_EXE)):
        problems.append(f'missing {NEW_EXE}')
    if problems:
        raise SystemExit('Rebrand incomplete:\n  ' + '\n  '.join(problems))
    print('Rebrand verified: no upstream names left.')


# --- The browser built from source -------------------------------------------

def stage(root):
    vdir = version_dir(root)
    print('==> Removing unused parts')
    for leftover in ('RooServer', 'VisualElements'):
        p = os.path.join(vdir, leftover)
        if os.path.isdir(p):
            shutil.rmtree(p)
            log(f'deleted {leftover}')
    print('==> Renaming the browser executable')
    old_exe, new_exe = os.path.join(root, OLD_EXE), os.path.join(root, NEW_EXE)
    if os.path.isfile(old_exe):
        os.replace(old_exe, new_exe)
        log(f'{OLD_EXE} -> {NEW_EXE}')
    if not os.path.isfile(new_exe):
        raise SystemExit(f'browser executable not found: {new_exe}')
    print('==> Pointing the browser at its renamed executable')
    changed = 0
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            p = os.path.join(dirpath, name)
            if not is_pe(p):
                continue
            with open(p, 'rb') as fh:
                data = fh.read()
            new = data.replace(u16(OLD_EXE), u16(NEW_EXE))
            if new != data:
                with open(p, 'wb') as fh:
                    fh.write(new)
                changed += 1
    log(f'{changed} PE file(s) changed')


# Anything matching this is a problem unless its whole string is in ROO_ALLOWED.
ROO_FORBIDDEN = re.compile(rb'(?i)browser_?os|browserclaw|bclaw|posthog\.com|sentry\.io')
# Strings that must stay, each with its reason. Every entry is reported.
ROO_ALLOWED = {
    'browseros': 'pref root read once to move old browseros.* settings to roo.*',
    'BROWSEROS_DIR': 'old data-folder variable, read once as a fallback',
    '.browseros': 'old data folder, read once as a fallback',
}
ROO_ALLOWED_PAK = PAK_ALLOWED
# C++ names the owner kept (the browseros:: namespace, BrowserOS* classes and
# functions) reach the binary only as MSVC RTTI type names and as the function
# names base::Location records. Those are allowed and listed; the bare product
# words never are.
RTTI_NAME = re.compile(r'^\.\?A[VUW]')
CPP_NAME = re.compile(r'^~?[A-Za-z_][A-Za-z0-9_]*(?:::~?[A-Za-z_][A-Za-z0-9_]*)*$')
PRODUCT_WORDS = {'browseros', 'browserclaw', 'bclaw'}


def cpp_name_kind(text):
    if RTTI_NAME.match(text):
        return 'RTTI type name'
    # Chromium names classes and functions in CamelCase; lowercase snake_case
    # strings are data keys and stay problems.
    camel = '::' in text or any(c.isupper() for c in text)
    if CPP_NAME.match(text) and camel and text.lower() not in PRODUCT_WORDS and not text.isupper():
        return 'C++ function or class name'
    return None

NODE_PAK_HITS = r"""
const fs=require('fs'),z=require('zlib');const d=fs.readFileSync(process.argv[1]);
const rx=new RegExp(process.argv[2],'gi');const allowed=JSON.parse(process.argv[3]);const n=d.readUInt16LE(8);const hits=[];
for(let i=0;i<n;i++){const id=d.readUInt16LE(12+6*i),o=d.readUInt32LE(14+6*i),e=d.readUInt32LE(14+6*(i+1));
 let p=d.subarray(o,e);
 try{ if(p[0]===0x1e&&p[1]===0x9b)p=z.brotliDecompressSync(p.subarray(8)); else if(p[0]===0x1f&&p[1]===0x8b)p=z.gunzipSync(p);}catch(x){}
 for(let t of [p.toString('latin1'),p.toString('utf16le')]){
  for(const a of allowed)t=t.split(a).join('');
  let m;rx.lastIndex=0;while((m=rx.exec(t))!==null){hits.push(id+': '+t.slice(Math.max(0,m.index-40),m.index+60).replace(/\s+/g,' '));}}}
process.stdout.write(JSON.stringify(hits));"""


def _runs(data, step):
    """Yields (offset, text) of each string run of printable ASCII (step 1) or
    UTF-16LE (step 2) that contains a forbidden match."""
    seen = set()
    if step == 1:
        for m in ROO_FORBIDDEN.finditer(data):
            a = m.start()
            while a > 0 and 0x20 <= data[a - 1] < 0x7f:
                a -= 1
            b = m.end()
            while b < len(data) and 0x20 <= data[b] < 0x7f:
                b += 1
            if a not in seen:
                seen.add(a)
                yield a, data[a:b].decode('latin1')
    else:
        for shift in (0, 1):
            t = data[shift:]
            t = t[:len(t) - len(t) % 2].decode('utf-16-le', errors='replace')
            for m in re.finditer(ROO_FORBIDDEN.pattern.decode(), t, re.I):
                a = m.start()
                while a > 0 and 0x20 <= ord(t[a - 1]) < 0x7f:
                    a -= 1
                b = m.end()
                while b < len(t) and 0x20 <= ord(t[b]) < 0x7f:
                    b += 1
                key = (shift, a)
                if key not in seen:
                    seen.add(key)
                    yield a, t[a:b]


def verify_roo(root):
    problems, allowed_hits, cpp_hits = [], {}, {}
    node = shutil.which('node')
    if not node:
        raise SystemExit('node is required to check brotli-compressed pak entries')
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            if ROO_FORBIDDEN.search(name.encode('utf-8')):
                problems.append(f'name: {os.path.relpath(os.path.join(dirpath, name), root)}')
        for name in filenames:
            p = os.path.join(dirpath, name)
            rel = os.path.relpath(p, root)
            if name.endswith('.pak'):
                res = subprocess.run([node, '-e', NODE_PAK_HITS, p, ROO_FORBIDDEN.pattern.decode()[4:],
                                      json.dumps(ROO_ALLOWED_PAK)], capture_output=True, check=True)
                for hit in json.loads(res.stdout):
                    problems.append(f'{rel}: resource {hit}')
                continue
            with open(p, 'rb') as fh:
                data = fh.read()
            for step, enc in ((1, 'ascii'), (2, 'utf-16')):
                for _, text in _runs(data, step):
                    kind = cpp_name_kind(text) if step == 1 else None
                    if text in ROO_ALLOWED:
                        allowed_hits.setdefault(text, set()).add(rel)
                    elif kind:
                        cpp_hits.setdefault((kind, text), set()).add(rel)
                    else:
                        problems.append(f'{rel}: {enc} {text[:160]!r}')
    if not os.path.isfile(os.path.join(root, NEW_EXE)):
        problems.append(f'missing {NEW_EXE}')
    for (kind, text), files in sorted(cpp_hits.items()):
        print(f'allowed {kind} {text!r}: {", ".join(sorted(files))}')
    for text, files in sorted(allowed_hits.items()):
        print(f'allowed {text!r} ({ROO_ALLOWED[text]}): {", ".join(sorted(files))}')
    if problems:
        raise SystemExit(f'{len(problems)} upstream name(s) left:\n  ' + '\n  '.join(sorted(set(problems))))
    print('Verified: no upstream names left outside the listed exceptions.')


def main():
    modes = {'patch': patch, 'verify': verify, 'stage': stage, 'verify-roo': verify_roo}
    if len(sys.argv) != 3 or sys.argv[1] not in modes:
        raise SystemExit(__doc__)
    modes[sys.argv[1]](os.path.abspath(sys.argv[2]))


if __name__ == '__main__':
    main()
