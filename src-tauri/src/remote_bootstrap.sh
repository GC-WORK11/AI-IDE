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

case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) echo 'AI-IDE Host supports Linux and macOS.' >&2; exit 1 ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) echo 'Unsupported host architecture.' >&2; exit 1 ;; esac
FILE="monocode-host-$OS-$ARCH.tar.gz"
EXPECTED=''
case "$OS-$ARCH" in
    @@CHECKSUM_CASES@@
esac
mkdir -p "$BASE/runtime" "$BASE/bin"
TMP=$(mktemp -d "$BASE/runtime/.install.XXXXXXXX")
trap 'rm -rf "$TMP"; if [ -f "$BASE/install.lock" ] && [ "$(cat "$BASE/install.lock" 2>/dev/null)" = "$$" ]; then rm -f "$BASE/install.lock"; fi' EXIT
trap 'exit 130' HUP INT TERM

# Serialize installers without depending on flock(1), which macOS does not
# provide. The hard-link creation is atomic; a lock left by a crashed shell is
# removed only when its recorded process is gone.
printf '%s\n' "$$" > "$TMP/install-lock"
ATTEMPT=0
while ! ln "$TMP/install-lock" "$BASE/install.lock" 2>/dev/null; do
  LOCK_PID=$(cat "$BASE/install.lock" 2>/dev/null || true)
  case "$LOCK_PID" in ''|*[!0-9]*) STALE=1 ;; *)
    if kill -0 "$LOCK_PID" 2>/dev/null; then STALE=0; else STALE=1; fi ;;
  esac
  if [ "$STALE" = 1 ]; then
    rm -f "$BASE/install.lock"
  else
    ATTEMPT=$((ATTEMPT + 1))
    [ "$ATTEMPT" -lt 240 ] || { echo 'Another host installation is running. Try again shortly.' >&2; exit 1; }
    sleep 0.25 2>/dev/null || sleep 1
  fi
done
case "$RELEASE" in
  https://*) LOOPBACK_DOWNLOAD=0 ;;
  http://127.0.0.1:*) LOOPBACK_DOWNLOAD=1 ;;
  *) echo 'Host downloads require HTTPS, or loopback HTTP inside the SSH forward.' >&2; exit 1 ;;
esac
download() {
  attempt=0
  while [ "$attempt" -lt 10 ]; do
    if command -v curl >/dev/null 2>&1; then
      if [ "$LOOPBACK_DOWNLOAD" = 1 ]; then
        curl --proto '=http' --proto-redir '=http' --max-redirs 0 --noproxy 127.0.0.1 -fLsS --connect-timeout 15 --max-time 180 "$1" -o "$2" && return 0
      else
        curl --proto '=https' --proto-redir '=https' -fLsS --connect-timeout 15 --max-time 180 "$1" -o "$2" && return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if [ "$LOOPBACK_DOWNLOAD" = 1 ]; then
        wget --no-proxy --max-redirect=0 --timeout=180 -q -O "$2" "$1" && return 0
      else
        wget --https-only --timeout=180 -q -O "$2" "$1" && return 0
      fi
    else
      echo 'Install curl or wget on this host and reconnect.' >&2; exit 1
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  return 1
}

if [ -z "$EXPECTED" ] && download "$RELEASE/$FILE.sha256" "$TMP/checksum" 2>/dev/null; then
  EXPECTED=$(awk 'NR == 1 {print $1}' "$TMP/checksum")
  case "$EXPECTED" in *[!0-9a-f]*|'') EXPECTED='' ;; esac
  [ -z "$EXPECTED" ] || [ "${#EXPECTED}" -eq 64 ] || EXPECTED=''
fi
case "$EXPECTED" in *[!0-9a-f]*|'') EXPECTED='' ;; esac
[ -z "$EXPECTED" ] || [ "${#EXPECTED}" -eq 64 ] || EXPECTED=''
if [ -z "$EXPECTED" ]; then
  if [ "$EXISTED" = 0 ] || [ "$FORCE_UPGRADE" = 1 ]; then
    echo "The AI-IDE Host package checksum for version $VERSION is unavailable. Install a release that includes host packages." >&2
    exit 1
  fi
  echo 'Host package checksum is unavailable; using the already installed host without checking for drift.' >&2
fi

INSTALLED_SHA=''
[ -f "$BASE/package-sha256" ] && INSTALLED_SHA=$(awk 'NR == 1 {print $1}' "$BASE/package-sha256")
PREVIOUS_RUNTIME=''
PREVIOUS_SHA="$INSTALLED_SHA"
[ -f "$BASE/runtime-path" ] && PREVIOUS_RUNTIME=$(cat "$BASE/runtime-path")
if [ -z "$INSTALLED_SHA" ] && [ -n "$PREVIOUS_RUNTIME" ] && [ -f "$PREVIOUS_RUNTIME/.aiid-sha256" ]; then
  INSTALLED_SHA=$(awk 'NR == 1 {print $1}' "$PREVIOUS_RUNTIME/.aiid-sha256" 2>/dev/null || true)
fi
INSTALL=0
if [ "$EXISTED" = 0 ] || [ "$FORCE_UPGRADE" = 1 ]; then
  INSTALL=1
elif [ -n "$EXPECTED" ] && [ "$INSTALLED_SHA" != "$EXPECTED" ]; then
  INSTALL=1
fi

ROLLBACK_RUNTIME=''
[ -f "$BASE/rollback-path" ] && ROLLBACK_RUNTIME=$(cat "$BASE/rollback-path")

if [ "$INSTALL" = 1 ]; then
  if ! download "$RELEASE/$FILE" "$TMP/$FILE"; then
    echo "The AI-IDE Host package for version $VERSION is unavailable. Install a AI-IDE release that includes host packages." >&2; exit 1
  fi
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$TMP/$FILE" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$TMP/$FILE" | awk '{print $1}')
  else
    echo 'Install shasum or sha256sum on this host and reconnect.' >&2; exit 1
  fi
  [ "$EXPECTED" = "$ACTUAL" ] || { echo 'AI-IDE Host package checksum mismatch.' >&2; exit 1; }
  DEST="$BASE/runtime/$VERSION-$OS-$ARCH-$EXPECTED"
  if [ ! -x "$DEST/monocode-host" ] || [ "$("$DEST/monocode-host" --version 2>/dev/null)" != "$VERSION" ]; then
    mkdir "$TMP/unpacked"
    tar -xzf "$TMP/$FILE" -C "$TMP/unpacked"
    printf '%s' "$EXPECTED" > "$TMP/unpacked/.aiid-sha256"
    [ "$("$TMP/unpacked/monocode-host" --version)" = "$VERSION" ] || { echo 'AI-IDE Host version mismatch.' >&2; exit 1; }
    if [ -e "$DEST" ]; then
      # The immutable directory is corrupt/incomplete. Replacing it must not
      # nest the fresh extraction inside the existing directory, and stopping
      # the old service first avoids pulling its unit path away mid-install.
      if [ "$EXISTED" = 1 ] && [ -n "$PREVIOUS_RUNTIME" ] && [ -x "$PREVIOUS_RUNTIME/monocode-host" ]; then
        "$PREVIOUS_RUNTIME/monocode-host" service uninstall >/dev/null 2>&1 || true
      fi
      rm -rf "$DEST"
    fi
    mv "$TMP/unpacked" "$DEST"
  fi
  [ "$("$DEST/monocode-host" --version)" = "$VERSION" ] || { echo 'AI-IDE Host version mismatch.' >&2; exit 1; }

  # Stop the mutable old service before publishing the new immutable runtime.
  if [ "$EXISTED" = 1 ] && [ -n "$PREVIOUS_RUNTIME" ] && [ -x "$PREVIOUS_RUNTIME/monocode-host" ]; then
    "$PREVIOUS_RUNTIME/monocode-host" service uninstall >/dev/null
  fi

  # The checksum marker is published only after service verification. A crash
  # or failed smoke test then repeats the install instead of mistaking an
  # unverified runtime for the desired artifact.
  printf '%s\n' "$EXPECTED" > "$TMP/package-sha256"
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

restore_previous() {
  [ -n "$PREVIOUS_RUNTIME" ] || return 1
  # Remove any partially installed new unit before asking the old runtime to
  # install; service units are not rewritten while they exist.
  if [ -n "${DEST:-}" ] && [ -x "$DEST/monocode-host" ]; then
    "$DEST/monocode-host" service uninstall >/dev/null 2>&1 || true
  fi
  printf '%s\n' "$PREVIOUS_RUNTIME" > "$TMP/restore-runtime-path"
  mv "$TMP/restore-runtime-path" "$BASE/runtime-path"
  if [ -x "$PREVIOUS_RUNTIME/monocode-host" ] && \
    "$PREVIOUS_RUNTIME/monocode-host" service install --port "$HOST_PORT" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

if ! "$ENTRY" service install --port "$HOST_PORT" >/dev/null; then
  if [ "$INSTALL" = 1 ] && restore_previous; then
    echo 'New host service setup failed; restored the previous host runtime.' >&2
  else
    echo 'Host service setup failed.' >&2
  fi
  exit 1
fi
if ! CONNECTION=$("$ENTRY" connection-info 2>/dev/null); then
  if [ "$INSTALL" = 1 ] && restore_previous; then
    echo 'New host did not report a connection; restored the previous host runtime.' >&2
  else
    echo 'The host did not report a connection.' >&2
  fi
  exit 1
fi
if [ "$INSTALL" = 1 ]; then
  mv "$TMP/package-sha256" "$BASE/package-sha256"
  if [ -n "$PREVIOUS_RUNTIME" ] && [ "$PREVIOUS_RUNTIME" != "$DEST" ]; then
    printf '%s
' "$PREVIOUS_RUNTIME" > "$TMP/rollback-path"
    mv "$TMP/rollback-path" "$BASE/rollback-path"
    ROLLBACK_RUNTIME="$PREVIOUS_RUNTIME"
  fi
fi
CURRENT_RUNTIME=$(cat "$BASE/runtime-path")
# Keep the verified current runtime and the single rollback runtime. Older
# immutable runtimes and stale crash tempdirs only consume disk; the install
# lock guarantees no concurrent installer is still using a temporary here.
for ENTRY_PATH in "$BASE/runtime"/* "$BASE/runtime"/.[!.]*; do
  [ -e "$ENTRY_PATH" ] || continue
  [ "$ENTRY_PATH" = "$CURRENT_RUNTIME" ] && continue
  [ "$ENTRY_PATH" = "$TMP" ] && continue
  if [ -n "$ROLLBACK_RUNTIME" ] && [ "$ENTRY_PATH" = "$ROLLBACK_RUNTIME" ]; then
    continue
  fi
  NAME=$(basename "$ENTRY_PATH")
  case "$NAME" in
    .install-*) rm -rf "$ENTRY_PATH" ;;
    *)
      HASH=${NAME##*-}
      case "$HASH" in *[!0-9a-f]*|'') ;; *)
        # Managed immutable runtime directories end in their 64-character
        # artifact hash. Match that shape independent of the older version
        # number, or every upgrade would leave one more runtime behind.
        [ "${#HASH}" -eq 64 ] && rm -rf "$ENTRY_PATH"
        ;;
      esac
      ;;
  esac
done
printf '%s\n' "$CONNECTION"
