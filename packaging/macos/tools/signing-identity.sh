#!/bin/bash
# Prints the signing identity and keychain Roo's macOS builds are signed with,
# creating them on first use.
#
# macOS remembers privacy permissions (microphone, speech recognition, access
# to other apps' data, Full Disk Access) by an app's designated requirement.
# An ad hoc signature's requirement is its exact build hash, so every update
# looked like a new app and asked again. A certificate kept on the build Mac
# gives every build the same requirement ("identifier X and certificate leaf
# = H"), so a permission granted once carries over to later updates.
#
# The certificate is self-signed: no Apple account, no notarization, nothing
# sent anywhere. It does not carry an Apple team ID, so the keychain item the
# browser keeps its storage key in still asks once after each update (the
# keychain tracks apps without a team by their build hash).
#
# Everything lives in its own keychain file, never the login keychain, and that
# keychain is not added to the search list. Its password is a random value in
# a 0600 file next to it. Losing the folder only means the next build has a new
# identity, and macOS asks for each permission once more.
#
#   eval "$(tools/signing-identity.sh)"   # sets ROO_SIGN_IDENTITY, ROO_SIGN_KEYCHAIN
set -euo pipefail

DIR="${ROO_SIGNING_DIR:-$HOME/Library/Application Support/Roo Build/signing}"
KEYCHAIN="$DIR/roo-signing.keychain-db"
PASSWORD_FILE="$DIR/keychain-password"
NAME="Roo Code Signing"

if [ ! -f "$KEYCHAIN" ]; then
  mkdir -p "$DIR"
  chmod 700 "$DIR"
  umask 077
  openssl rand -hex 24 >"$PASSWORD_FILE"
  password="$(cat "$PASSWORD_FILE")"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  cat >"$work/cert.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$NAME
O=Roo
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  openssl req -x509 -newkey rsa:3072 -nodes -days 7300 -config "$work/cert.cnf" \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
  pkcs12_password="$(openssl rand -hex 16)"
  openssl pkcs12 -export -legacy -inkey "$work/key.pem" -in "$work/cert.pem" \
    -out "$work/identity.p12" -passout "pass:$pkcs12_password" 2>/dev/null ||
    openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" \
      -out "$work/identity.p12" -passout "pass:$pkcs12_password"
  security create-keychain -p "$password" "$KEYCHAIN" >/dev/null
  # No auto-lock timeout; the build unlocks it explicitly anyway.
  security set-keychain-settings "$KEYCHAIN"
  security unlock-keychain -p "$password" "$KEYCHAIN"
  security import "$work/identity.p12" -k "$KEYCHAIN" -P "$pkcs12_password" \
    -T /usr/bin/codesign >/dev/null
  # Lets codesign use the key without a dialog.
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s \
    -k "$password" "$KEYCHAIN" >/dev/null
  cp "$work/cert.pem" "$DIR/roo-code-signing.pem"
fi

security unlock-keychain -p "$(cat "$PASSWORD_FILE")" "$KEYCHAIN"
identity="$(security find-identity -p codesigning "$KEYCHAIN" |
  awk -v name="\"$NAME\"" 'index($0, name) {print $2; exit}')"
if [ -z "$identity" ]; then
  echo "No \"$NAME\" identity in $KEYCHAIN" >&2
  exit 1
fi
printf 'ROO_SIGN_IDENTITY=%q\nROO_SIGN_KEYCHAIN=%q\n' "$identity" "$KEYCHAIN"
