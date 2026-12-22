set -eu
umask 077
BASE="$HOME/.monocode-host"
ENTRY="$BASE/bin/monocode-host"
VERSION=@@VERSION@@
RELEASE=@@RELEASE@@
EXISTED=0
[ -x "$ENTRY" ] && EXISTED=1
FORCE_UPGRADE=${MONOCODE_HOST_FORCE_UPGRADE:-0}
HOST_PORT=${MONOCODE_HOST_PORT:-3774}
PREVIOUS_RUNTIME=""
[ -f "$BASE/runtime-path" ] && PREVIOUS_RUNTIME=$(cat "$BASE/runtime-path" 2>/dev/null || true)

case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) echo 'AI-IDE Host supports Linux and macOS.' >&2; exit 1 ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) echo 'Unsupported host architecture.' >&2; exit 1 ;; esac
FILE="monocode-host-$OS-$ARCH.tar.gz"
EXPECTED=""
case "$OS-$ARCH" in
    @@CHECKSUM_CASES@@
esac
if [ -x "$ENTRY" ] && [ -n "$EXPECTED" ] && [ -f "$BASE/runtime-path" ]; then
  CURRENT_RUNTIME=$(cat "$BASE/runtime-path" 2>/dev/null || true)
  CURRENT_CHECKSUM=$(cat "$CURRENT_RUNTIME/.aiid-sha256" 2>/dev/null || true)
  [ "$CURRENT_CHECKSUM" = "$EXPECTED" ] || FORCE_UPGRADE=1
fi

if [ ! -x "$ENTRY" ] || [ "$FORCE_UPGRADE" = 1 ]; then
  mkdir -p "$BASE/runtime" "$BASE/bin"
  TMP=$(mktemp -d "$BASE/runtime/.install.XXXXXXXX")
  trap 'rm -rf "$TMP"' EXIT
  trap 'exit 130' HUP INT TERM
  download() {
    attempt=0
    while [ "$attempt" -lt 10 ]; do
      case "$1" in
        http://127.0.0.1:*)
          if command -v curl >/dev/null 2>&1; then
            curl -fSs --noproxy 127.0.0.1 --connect-timeout 15 --max-time 180 "$1" -o "$2" && return 0
          elif command -v wget >/dev/null 2>&1; then
            wget --no-proxy --max-redirect=0 --timeout=180 -q -O "$2" "$1" && return 0
          else
            echo 'Install curl or wget on this host and reconnect.' >&2; exit 1
          fi
          ;;
        https://*)
          if command -v curl >/dev/null 2>&1; then
            curl -fLsS --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 "$1" -o "$2" && return 0
          elif command -v wget >/dev/null 2>&1; then
            wget --https-only --timeout=180 -q -O "$2" "$1" && return 0
          else
            echo 'Install curl or wget on this host and reconnect.' >&2; exit 1
          fi
          ;;
        *)
          echo 'Host downloads require HTTPS or a loopback SSH forward.' >&2
          exit 1
          ;;
      esac
      attempt=$((attempt + 1))
      sleep 1
    done
    return 1
  }
  if ! download "$RELEASE/$FILE" "$TMP/$FILE"; then
    echo "The AI-IDE Host package for version $VERSION is unavailable. Install a AI-IDE release that includes host packages." >&2; exit 1
  fi
  if [ -z "$EXPECTED" ]; then
    if ! download "$RELEASE/$FILE.sha256" "$TMP/checksum"; then
      echo "The AI-IDE Host package checksum for version $VERSION is unavailable." >&2; exit 1
    fi
    EXPECTED=$(awk 'NR == 1 {print $1}' "$TMP/checksum")
  fi
  case "$EXPECTED" in *[!0-9a-f]*|'') echo 'Invalid host package checksum.' >&2; exit 1 ;; esac
  [ "${#EXPECTED}" -eq 64 ] || exit 1
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$TMP/$FILE" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$TMP/$FILE" | awk '{print $1}')
  else
    echo 'Install shasum or sha256sum on this host and reconnect.' >&2; exit 1
  fi
  [ "$EXPECTED" = "$ACTUAL" ] || { echo 'AI-IDE Host package checksum mismatch.' >&2; exit 1; }
  mkdir "$TMP/unpacked"
  tar -xzf "$TMP/$FILE" -C "$TMP/unpacked"
  printf '%s' "$EXPECTED" > "$TMP/unpacked/.aiid-sha256"
  [ "$("$TMP/unpacked/monocode-host" --version)" = "$VERSION" ] || { echo 'AI-IDE Host version mismatch.' >&2; exit 1; }
  DEST="$BASE/runtime/$VERSION-$OS-$ARCH-$(basename "$TMP")"
  # Concurrent installations never replace a directory used by a running host.
  mv "$TMP/unpacked" "$DEST"
  [ "$("$DEST/monocode-host" --version)" = "$VERSION" ] || exit 1
  # Keep a real wrapper (rather than a symlink): it resolves the packaged Node
  # relative to the versioned executable, not this bin directory.
  printf '%s\n' "$DEST" > "$TMP/runtime-path"
  mv "$TMP/runtime-path" "$BASE/runtime-path"
  cat > "$TMP/launcher" <<'SH'
#!/bin/sh
set -eu
BASE=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
RUNTIME=$(cat "$BASE/runtime-path")
exec "$RUNTIME/monocode-host" "$@"
SH
  chmod 700 "$TMP/launcher"
  mv "$TMP/launcher" "$ENTRY"
fi

rollback_upgrade() {
  if [ "$EXISTED" = 1 ] && [ "$FORCE_UPGRADE" = 1 ] && [ -n "$PREVIOUS_RUNTIME" ] && [ -x "$PREVIOUS_RUNTIME/monocode-host" ]; then
    printf '%s' "$PREVIOUS_RUNTIME" > "$BASE/runtime-path"
    "$ENTRY" service install --port "$HOST_PORT" >/dev/null 2>&1 || true
  fi
}

if [ "$EXISTED" = 1 ] && [ "$FORCE_UPGRADE" = 1 ]; then
  "$ENTRY" service uninstall >/dev/null
fi
if ! "$ENTRY" service install --port "$HOST_PORT" >/dev/null; then
  rollback_upgrade
  echo 'AI-IDE Host service setup failed.' >&2
  exit 1
fi
if ! "$ENTRY" connection-info; then
  rollback_upgrade
  echo 'AI-IDE Host did not report a connection; restored the previous runtime when available.' >&2
  exit 1
fi

# Successful upgrades prune superseded runtime directories and interrupted
# installs, while retaining the immediately previous runtime for rollback.
CURRENT_RUNTIME=""
[ -f "$BASE/runtime-path" ] && CURRENT_RUNTIME=$(cat "$BASE/runtime-path" 2>/dev/null || true)
for dir in "$BASE"/runtime/* "$BASE"/runtime/.install.*; do
  [ -d "$dir" ] || continue
  case "$dir" in
    "$CURRENT_RUNTIME"|"$PREVIOUS_RUNTIME") ;;
    *) rm -rf -- "$dir" ;;
  esac
done
