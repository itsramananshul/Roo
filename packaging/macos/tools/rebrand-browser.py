#!/usr/bin/env python3
"""Rebrand the prebuilt BrowserOS neo 0.52.1.1 Browser.app as Roo, in place.

    rebrand-browser.py /path/to/Roo.app/Contents/Resources/Browser.app

Idempotent: running it again on an already rebranded bundle changes nothing
and still verifies the result. It does not sign; build-macos.sh signs after.

What it does
  1. Deletes the crash reporter (Helpers/chrome_crashpad_handler) and the
     unused Keystone installer script. With the handler gone Chromium cannot
     start Crashpad, so no dumps are written and nothing is uploaded; the
     upload URL is also overwritten (step 2) so no copy of it remains.
  2. Patches every Mach-O file with same-length byte replacements:
       "BrowserOS neo"              -> "Roo Navigator"   (exe, framework, helpers)
       "com.browseros.BrowserClaw"  -> "com.roo.browser.navigator"
       "BrowserClaw"                -> "Roo Browser"     (keychain service
                                       "Roo Browser Safe Storage", account
                                       "Roo Browser"; see rebrand-migrate.sh)
       PostHog / Sentry endpoints and keys, cdn.browseros.com -> *.invalid
       visible UI strings (flags page, toolbar, errors) -> Roo
     Same length is required: these are compiled-in literals whose lengths the
     compiler may have folded into code. The salt "saltysalt" that sits right
     before the keychain service string is never touched (asserted).
  3. Renames the executable, framework, helper apps and their executables,
     the bundled-extension folder and the policy manifest.
  4. Rewrites Info.plists, InfoPlist.strings and the policy manifest.
  5. Rewrites the "BrowserOS"/"Roo browser" product strings in every locale
     pak (menu bar: About/Hide/Quit Roo) and the visible ones in resources.pak.

Internal identifiers stay (chrome.browserOS extension API, browseros.* pref
keys in the owner's profile, --browseros-* switches, BROWSEROS_DIR, ObjC/C++
class and trace names); renaming them would break the profile or the agent.
"""

import gzip
import os
import plistlib
import re
import shutil
import struct
import subprocess
import sys

OLD_NAME = "BrowserOS neo"
NEW_NAME = "Roo Navigator"           # 13 bytes, same as OLD_NAME
OLD_ID = "com.browseros.BrowserClaw"
NEW_ID = "com.roo.browser.navigator"  # 25 bytes, same as OLD_ID
OLD_PRODUCT = "BrowserClaw"
NEW_PRODUCT = "Roo Browser"          # 11 bytes; keychain service/account
DISPLAY_NAME = "Roo"
# CrProductDirName names Chromium's default data folder under Application
# Support. launch.sh always passes --user-data-dir=Roo/profile; this folder is
# only used if Browser.app is opened on its own (e.g. from a pinned Dock icon),
# and keeps such a bare launch off the owner's real profile so launch.sh can
# still start normally afterwards. It used to be "BrowserClaw".
PRODUCT_DIR = "Roo/browser-default"
OLD_EXT_DIR = "browseros_extensions"
NEW_EXT_DIR = "roo_extension_bundle"  # 20 bytes, same as OLD_EXT_DIR
SALT = b"saltysalt"
# Chromium starts its crash handler from Helpers/<this name> at every launch.
# When the file is missing, the forked launcher child aborts (SIGTRAP) and macOS
# shows "quit unexpectedly", so the literal is pointed at a placeholder that
# exits at once: the handshake then fails and Chromium runs without Crashpad.
CRASH_STUB = "crash_reporting_removed"   # 23 bytes, same as chrome_crashpad_handler
CRASH_STUB_SOURCE = """\
/* Roo ships without a crash reporter. Chromium still tries to start one at
   launch; this placeholder exits at once, so nothing is collected, written to
   disk or uploaded, and the browser carries on without Crashpad. */
int main(void) { return 0; }
"""

for a, b in [(OLD_NAME, NEW_NAME), (OLD_ID, NEW_ID), (OLD_PRODUCT, NEW_PRODUCT),
             (OLD_EXT_DIR, NEW_EXT_DIR), ("chrome_crashpad_handler", CRASH_STUB)]:
    assert len(a) == len(b), (a, b)


def u16(s):
    return s.encode("utf-16-le")


# (old, new) same-length literal replacements, applied in this order to every
# Mach-O file. The bundle id goes before "BrowserClaw" so ids never get a space.
LITERALS = [
    (OLD_ID.encode(), NEW_ID.encode()),
    (OLD_NAME.encode(), NEW_NAME.encode()),
    (OLD_PRODUCT.encode(), NEW_PRODUCT.encode()),
    (b".browserclaw", b".roo/browser"),          # ~/.browserclaw/installation.json
    (b"browserclaw", b"roo-browser"),            # metric event prefix
    (OLD_EXT_DIR.encode(), NEW_EXT_DIR.encode()),
    (b"chrome_crashpad_handler", CRASH_STUB.encode()),
    (b"https://cdn.browseros.com/", b"https://no-update.invalid/"),
    (b"https://us.i.posthog.com/i/v0/e/", b"https://no-telemetry.invalid/e/x"),
    (b"BrowserOS_Mac", b"RooBrowserMac"),
    (b"BrowserOS server", b"Roo agent server"),
    (b"BrowserOS extension", b"Roo Agent extension"),
    (b"\0BrowserOS\0", b"\0Roo Agent\0"),       # updater company short name
    # chrome://flags entries: shorter text, padded with spaces HTML collapses.
    (b"BrowserOS Alpha Features", b"Roo Alpha Features      "),
    (b"Enables BrowserOS alpha features.", b"Enables Roo alpha features.      "),
    (b"BrowserOS Keyboard Shortcuts", b"Roo Keyboard Shortcuts      "),
    (b"Enables BrowserOS keyboard shortcuts", b"Enables Roo keyboard shortcuts      "),
    # UTF-16 UI strings (toolbar button and a status message).
    (u16("Ask BrowserOS"), u16("Ask Roo Agent")),
    (u16("BrowserOS Agent"), u16("Roo's assistant")),
]
for a, b in LITERALS:
    assert len(a) == len(b), (a, b)

# Third-party analytics keys and the crash upload URL are matched by shape so
# this script does not have to carry them.
PATTERNS = [
    (re.compile(rb"phc_[A-Za-z0-9]{20,64}"), lambda m: b"phc_" + b"0" * (len(m.group(0)) - 4)),
    (re.compile(rb"https://[a-z0-9]+\.ingest\.[a-z.]*sentry\.io/[\x21-\x7e]*"),
     lambda m: (b"https://no-crash-report.invalid/" + b"x" * 400)[:len(m.group(0))]),
]

# What must not remain in any Mach-O file afterwards (case-sensitive).
FORBIDDEN_AFTER = [OLD_NAME.encode(), OLD_ID.encode(), OLD_PRODUCT.encode(),
                   b"browserclaw", b"posthog.com", b"sentry.io", b"cdn.browseros.com",
                   OLD_EXT_DIR.encode(), u16("BrowserOS"), b"chrome_crashpad_handler"]


def log(msg):
    print(f"  {msg}")


def is_macho(path):
    try:
        with open(path, "rb") as f:
            magic = f.read(4)
    except OSError:
        return False
    return magic in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xce\xfa\xed\xfe")


def build_crash_stub(dest):
    """Compile the no-op placeholder (Command Line Tools clang, arm64)."""
    import tempfile
    cc = shutil.which("cc") or shutil.which("clang")
    if not cc:
        raise SystemExit("cc not found: install the Command Line Tools (xcode-select --install)")
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "stub.c")
        open(src, "w").write(CRASH_STUB_SOURCE)
        subprocess.run([cc, "-arch", "arm64", "-mmacosx-version-min=13.0", "-Os",
                        "-o", dest, src], check=True)
    os.chmod(dest, 0o755)


# --- keychain account name ------------------------------------------------
# The macOS keychain ACCOUNT name ("BrowserClaw") is not only a string
# literal: clang builds the 11-byte std::string from an 8-byte load of the
# literal plus a 4-byte immediate ("Claw") stored at offset 7:
# 
#     mov  wR, #0x6c43            ; "Cl"
#     movk wR, #0x7761, lsl #16   ; "aw"
#     stur wR, [xN, #7]
# 
# A plain string patch therefore yields "Roo Browlaw". This rewrites the
# immediates so bytes 7..10 match the new 11-byte product name.

def _movz_w(imm, rd): return 0x52800000 | (imm << 5) | rd
def _movk_w16(imm, rd): return 0x72A00000 | (imm << 5) | rd

def _is_stur_w_off7(w, rd):
    # STUR Wt, [Xn, #7]: 1011 1000 000 imm9 00 Rn Rt
    return (w & 0xFFE00C00) == 0xB8000000 and ((w >> 12) & 0x1FF) == 7 and (w & 0x1F) == rd

def account_sites(data, tail4):
    lo, hi = struct.unpack('<HH', tail4)
    sites = []
    for rd in range(31):
        pair = struct.pack('<II', _movz_w(lo, rd), _movk_w16(hi, rd))
        start = 0
        while True:
            i = data.find(pair, start)
            if i < 0:
                break
            start = i + 1
            if i % 4 == 0 and _is_stur_w_off7(struct.unpack_from('<I', data, i + 8)[0], rd):
                sites.append((i, rd))
    return sites

def patch_account_tail(data, old_name, new_name, expected=2):
    """Returns (data, n_patched). Idempotent: 0 when already patched."""
    assert len(old_name) == len(new_name) == 11
    old_sites = account_sites(data, old_name[7:11].encode())
    if not old_sites:
        if len(account_sites(data, new_name[7:11].encode())) == expected:
            return data, 0
        raise SystemExit(f"keychain account immediates not found (neither {old_name!r} nor {new_name!r})")
    if len(old_sites) != expected:
        raise SystemExit(f"expected {expected} account-name sites, found {len(old_sites)}")
    lo, hi = struct.unpack('<HH', new_name[7:11].encode())
    buf = bytearray(data)
    for i, rd in old_sites:
        struct.pack_into('<II', buf, i, _movz_w(lo, rd), _movk_w16(hi, rd))
    return bytes(buf), len(old_sites)


def patch_binary(path):
    with open(path, "rb") as f:
        data = f.read()
    orig = data
    salt_before = data.count(SALT + b"BrowserClaw Safe Storage") + data.count(SALT + b"Roo Browser Safe Storage")
    counts = []
    for old, new in LITERALS:
        n = data.count(old)
        if n:
            data = data.replace(old, new)
            counts.append(f"{old[:24]!r}x{n}")
    if salt_before:
        data, n = patch_account_tail(data, OLD_PRODUCT, NEW_PRODUCT)
        if n:
            counts.append(f"keychain account immediates x{n}")
    for rx, fn in PATTERNS:
        data, n = rx.subn(fn, data)
        if n:
            counts.append(f"{rx.pattern[:16]!r}x{n}")
    assert len(data) == len(orig), path
    salt_after = data.count(SALT + b"Roo Browser Safe Storage")
    if salt_before:
        assert salt_after == salt_before, f"{path}: salt/keychain neighbourhood changed unexpectedly"
    for bad in FORBIDDEN_AFTER:
        assert bad not in data, f"{path}: {bad!r} still present after patching"
    if data != orig:
        mode = os.stat(path).st_mode
        tmp = path + ".rebrand-tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        log(f"patched {os.path.basename(path)}: {', '.join(counts)}")
    return data != orig


def rename_component(name):
    new = name.replace(OLD_NAME, NEW_NAME).replace(OLD_ID, NEW_ID)
    if new == OLD_EXT_DIR:
        new = NEW_EXT_DIR
    return new


def rename_tree(root):
    """Rename every file, folder and symlink (deepest first) and repoint links."""
    for dirpath, dirnames, filenames in os.walk(root, topdown=False):
        for name in filenames + dirnames:
            src = os.path.join(dirpath, name)
            if os.path.islink(src):
                target = os.readlink(src)
                new_target = "/".join(rename_component(p) for p in target.split("/"))
                if new_target != target:
                    os.unlink(src)
                    os.symlink(new_target, src)
            new = rename_component(name)
            if new != name:
                dst = os.path.join(dirpath, new)
                if os.path.lexists(dst):
                    raise SystemExit(f"rename target exists: {dst}")
                os.rename(src, dst)
                log(f"renamed {name} -> {new}")


def fix_string(s, key=None):
    if key == "CFBundleExecutable":
        return s.replace(OLD_NAME, NEW_NAME)
    if key == "CrProductDirName":
        return PRODUCT_DIR
    s = s.replace(OLD_ID, NEW_ID)
    s = s.replace(OLD_NAME + " Helper", NEW_NAME + " Helper")
    s = s.replace(OLD_NAME + " Framework", NEW_NAME + " Framework")
    s = s.replace(OLD_NAME + " Brand", NEW_NAME + " Brand")
    s = s.replace(OLD_NAME, DISPLAY_NAME)
    s = re.sub(r"Roo browser(?: browser)?", DISPLAY_NAME, s)
    s = re.sub(r"(?<![A-Za-z0-9_.])BrowserOS(?![A-Za-z0-9_])", DISPLAY_NAME, s)
    return s


def fix_value(v, key=None):
    if isinstance(v, str):
        return fix_string(v, key)
    if isinstance(v, list):
        return [fix_value(x) for x in v]
    if isinstance(v, dict):
        return {fix_string(k): fix_value(x, k) for k, x in v.items()}
    return v


def rewrite_plist(path, top_level=None):
    raw = open(path, "rb").read()
    try:
        data = plistlib.loads(raw)
        fmt = plistlib.FMT_BINARY if raw.startswith(b"bplist") else plistlib.FMT_XML
    except Exception:
        # Old-style .strings text: let plutil convert it, then parse.
        subprocess.run(["plutil", "-convert", "xml1", path], check=True)
        raw = open(path, "rb").read()
        data = plistlib.loads(raw)
        fmt = plistlib.FMT_XML
    new = fix_value(data)
    if top_level:
        new.update(top_level)
    out = plistlib.dumps(new, fmt=fmt, sort_keys=False)
    if out != raw:
        open(path, "wb").write(out)
        log(f"rewrote {os.path.relpath(path, APP)}")


# --- paks -------------------------------------------------------------------

def pak_read(path):
    d = open(path, "rb").read()
    version, reserved = struct.unpack_from("<II", d, 0)
    count, alias_count = struct.unpack_from("<HH", d, 8)
    if version != 5:
        raise SystemExit(f"{path}: unsupported pak version {version}")
    pos, ids, offs = 12, [], []
    for _ in range(count + 1):
        rid, roff = struct.unpack_from("<HI", d, pos)
        ids.append(rid)
        offs.append(roff)
        pos += 6
    if offs[-1] != len(d):
        raise SystemExit(f"{path}: terminator {offs[-1]} != file length {len(d)}")
    aliases = [struct.unpack_from("<HH", d, pos + 4 * i) for i in range(alias_count)]
    entries = [[ids[i], d[offs[i]:offs[i + 1]]] for i in range(count)]
    return d, (version, reserved, entries, aliases)


def pak_write(pak):
    version, reserved, entries, aliases = pak
    count = len(entries)
    out = bytearray(struct.pack("<IIHH", version, reserved, count, len(aliases)))
    off = 12 + 6 * (count + 1) + 4 * len(aliases)
    for rid, data in entries:
        out += struct.pack("<HI", rid, off)
        off += len(data)
    out += struct.pack("<HI", 0, off)
    for a, b in aliases:
        out += struct.pack("<HH", a, b)
    for _, data in entries:
        out += data
    assert len(out) == off
    return bytes(out)


PAK_TEXT = [
    (re.compile(rb"BrowserOS neo Helper"), NEW_NAME.encode() + b" Helper"),
    (re.compile(rb"BrowserOS neo"), DISPLAY_NAME.encode()),
    (re.compile(rb"Roo browser(?: browser)?"), DISPLAY_NAME.encode()),
    (re.compile(rb"(?<![A-Za-z0-9_.{])BrowserOS(?![A-Za-z0-9_])"), DISPLAY_NAME.encode()),
]


def fix_text(b):
    for rx, rep in PAK_TEXT:
        b = rx.sub(rep, b)
    return b


NODE_SCAN = r"""
const fs=require('fs'),z=require('zlib');const d=fs.readFileSync(process.argv[1]);
const n=d.readUInt16LE(8);const out={};
for(let i=0;i<n;i++){const id=d.readUInt16LE(12+6*i),o=d.readUInt32LE(14+6*i),e=d.readUInt32LE(14+6*(i+1));
 if(d[o]===0x1e&&d[o+1]===0x9b){const p=z.brotliDecompressSync(d.subarray(o+8,e));
  if(/BrowserOS|Roo browser/.test(p.toString('latin1')))out[id]=p.toString('base64');}}
process.stdout.write(JSON.stringify(out));"""
NODE_COMPRESS = r"""
const z=require('zlib');const c=[];process.stdin.on('data',x=>c.push(x));
process.stdin.on('end',()=>process.stdout.write(z.brotliCompressSync(Buffer.concat(c),
 {params:{[z.constants.BROTLI_PARAM_QUALITY]:11}})));"""


def brotli_candidates(path):
    """Brotli entries whose text needs rewriting, decompressed through node's
    zlib (the macOS python has no brotli module). None when node is missing."""
    node = shutil.which("node")
    if not node:
        return None
    import base64, json
    res = subprocess.run([node, "-e", NODE_SCAN, path], capture_output=True, check=True)
    return {int(k): base64.b64decode(v) for k, v in json.loads(res.stdout).items()}


def brotli_compress(data):
    return subprocess.run([shutil.which("node"), "-e", NODE_COMPRESS], input=data,
                          capture_output=True, check=True).stdout


def rewrite_pak(path):
    raw, pak = pak_read(path)
    assert pak_write(pak) == raw, f"{path}: pak round-trip mismatch, refusing to edit"
    has_brotli = any(d[:2] == b"\x1e\x9b" for _, d in pak[2])
    br = brotli_candidates(path) if has_brotli else {}
    changed = 0
    for entry in pak[2]:
        rid, data = entry
        if data[:2] == b"\x1f\x8b":
            plain = gzip.decompress(data)
            new = fix_text(plain)
            if new != plain:
                entry[1] = gzip.compress(new, compresslevel=9, mtime=0)
                changed += 1
        elif data[:2] == b"\x1e\x9b":
            if br and rid in br:
                new = fix_text(br[rid])
                if new != br[rid]:
                    entry[1] = b"\x1e\x9b" + len(new).to_bytes(6, "little") + brotli_compress(new)
                    changed += 1
        else:
            new = fix_text(data)
            if new != data:
                entry[1] = new
                changed += 1
    if changed:
        tmp = path + ".rebrand-tmp"
        open(tmp, "wb").write(pak_write(pak))
        pak_read(tmp)  # re-parse: proves the offset table and terminator
        os.replace(tmp, path)
        log(f"pak {os.path.relpath(path, APP)}: {changed} entries rewritten")
    if has_brotli and br is None:
        log(f"WARNING {os.path.relpath(path, APP)}: node not found, brotli entries left as they were")


# --- main -------------------------------------------------------------------

def main():
    global APP
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    APP = os.path.abspath(sys.argv[1])
    contents = os.path.join(APP, "Contents")
    if not os.path.isfile(os.path.join(contents, "Info.plist")):
        raise SystemExit(f"Not an app bundle: {APP}")

    print("==> Removing the crash reporter and the Keystone installer script")
    for dirpath, dirnames, filenames in os.walk(contents):
        for name in filenames:
            p = os.path.join(dirpath, name)
            keystone = name == "install.sh" and os.path.basename(dirpath) == "Resources" and ".framework/" in p
            if name == "chrome_crashpad_handler" or keystone:
                os.remove(p)
                log(f"deleted {os.path.relpath(p, APP)}")
    for helpers in [os.path.join(dp, d) for dp, dns, _ in os.walk(contents) for d in dns if d == "Helpers"]:
        if os.path.islink(helpers) or not os.path.isdir(helpers):
            continue
        stub = os.path.join(helpers, CRASH_STUB)
        if not is_macho(stub):
            build_crash_stub(stub)
            log(f"built placeholder {os.path.relpath(stub, APP)}")
    for leftover in ["Contents/Resources/BrowserClawServer", "Contents/Resources/RooServer"]:
        p = os.path.join(APP, leftover)
        if os.path.exists(p):
            shutil.rmtree(p)
            log(f"deleted {leftover}")

    print("==> Patching compiled-in names (same-length)")
    n = 0
    for dirpath, dirnames, filenames in os.walk(contents):
        for name in filenames:
            p = os.path.join(dirpath, name)
            if not os.path.islink(p) and is_macho(p):
                n += patch_binary(p)
    log(f"{n} Mach-O file(s) changed")

    print("==> Renaming bundles, executables and folders")
    rename_tree(contents)

    print("==> Rewriting Info.plists, strings and the policy manifest")
    for dirpath, dirnames, filenames in os.walk(contents):
        for name in filenames:
            p = os.path.join(dirpath, name)
            if os.path.islink(p):
                continue
            if name in ("Info.plist", "app_mode-Info.plist", "InfoPlist.strings") or name.endswith(".manifest"):
                top = None
                if p == os.path.join(contents, "Info.plist"):
                    top = {"CFBundleName": DISPLAY_NAME, "CFBundleDisplayName": DISPLAY_NAME,
                           "CFBundleExecutable": NEW_NAME, "CFBundleIdentifier": NEW_ID,
                           "CrProductDirName": PRODUCT_DIR}
                rewrite_plist(p, top)

    print("==> Rewriting product strings in resource paks")
    for dirpath, dirnames, filenames in os.walk(contents):
        for name in filenames:
            if name.endswith(".pak"):
                rewrite_pak(os.path.join(dirpath, name))

    print("==> Verifying")
    problems = []
    for dirpath, dirnames, filenames in os.walk(contents):
        for name in dirnames + filenames:
            if re.search(r"(?i)browseros|browserclaw", name):
                problems.append(f"name: {os.path.relpath(os.path.join(dirpath, name), APP)}")
    main_plist = plistlib.load(open(os.path.join(contents, "Info.plist"), "rb"))
    exe = os.path.join(contents, "MacOS", main_plist["CFBundleExecutable"])
    if not os.path.isfile(exe):
        problems.append(f"missing executable {exe}")
    if problems:
        raise SystemExit("Rebrand incomplete:\n  " + "\n  ".join(problems))
    log(f"bundle id {main_plist['CFBundleIdentifier']}, executable {main_plist['CFBundleExecutable']}")
    print("Rebrand complete.")


APP = ""
if __name__ == "__main__":
    main()
