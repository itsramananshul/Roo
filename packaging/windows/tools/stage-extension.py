#!/usr/bin/env python3
"""Give the staged extension Roo's fixed manifest key and check its id and version.

    stage-extension.py <manifest.json> <key> <expected id> <expected version>

The same check build-macos.sh runs inline: the key fixes the extension's id
when it is loaded unpacked with --load-extension, so the id must be the one the
launcher and the server trust.

Roo's own browser names its extension API chrome.roo, behind the "roo"
permission, so the extension's "browserOS" permission becomes "roo". The
extension itself picks chrome.roo when it exists (lib/browser/adapter.ts).
"""

import base64
import hashlib
import json
import sys


def main():
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    path, key, want_id, want_version = sys.argv[1:5]
    with open(path, encoding='utf-8') as f:
        manifest = json.load(f)
    manifest['key'] = key
    permissions = manifest.get('permissions', [])
    if 'browserOS' not in permissions:
        sys.exit('extension manifest has no browserOS permission to rename')
    manifest['permissions'] = ['roo' if p == 'browserOS' else p for p in permissions]
    digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
    got_id = ''.join(chr(ord('a') + int(c, 16)) for c in digest)
    if got_id != want_id:
        sys.exit(f'extension key gives id {got_id}, expected {want_id}')
    if manifest.get('version') != want_version:
        sys.exit(f"extension build is version {manifest.get('version')}, expected {want_version}")
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
    print(f"{manifest['name']} {manifest['version']}, id {got_id}")


if __name__ == '__main__':
    main()
