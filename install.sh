#!/bin/sh
# Installs Cupola for this user: no sudo, no sign-ins.
#
#   curl -fsSL https://getcupola.app/install.sh | sh
#   sh install.sh [--feed URL] [--channel stable|nightly] [--version X] [--dry-run] [installer options]
#
# This script only fetches. It reads the release feed (stable.json, nightly.json or versions/X.json),
# downloads this computer's archive, and stops unless the archive's SHA-256 is the feed's. Then:
#   Linux  the archive's own install.sh, which checks every file against the release's SHA256SUMS
#          and installs (clients/t3/cupola/cli/PACKAGING.md). Options this script does not know,
#          such as --prefix, --bin-dir and --no-service, go to it unchanged.
#   macOS  Cupola.app must be signed by Cupola's team, pass Gatekeeper and be the feed's version;
#          it goes to ~/Applications and `cupola` is linked into ~/.local/bin.
# Windows uses install.ps1. --dry-run downloads and checks, then stops before installing anything.
set -eu
# Everything runs inside main, called on the last line: a truncated `curl | sh`
# download is a syntax error and runs nothing.
main() {
  DEFAULT_FEED=https://github.com/swaymun/cupola/releases/latest/download
  PIN_HINT='GitHub releases hold only flat files, so pin a release with --feed https://github.com/swaymun/cupola/releases/download/vX.Y.Z (the folder of that release).'
  fail() { printf 'install: %s\n' "$*" >&2; exit 1; }
  # CUPOLA_* names win; the older WONDER_* names still work.
  feed=${CUPOLA_UPDATE_URL:-${WONDER_UPDATE_URL:-$DEFAULT_FEED}}
  channel=stable version= dry_run= app_dir=${CUPOLA_APP_DIR:-${WONDER_APP_DIR:-$HOME/Applications}}
  bin_dir=${CUPOLA_BIN_DIR:-${WONDER_BIN_DIR:-$HOME/.local/bin}}
  # Options for the release's own installer, kept in order (Linux).
  set_passthrough=0
  for word in "$@"; do
    if [ "$set_passthrough" = 0 ]; then set --; set_passthrough=1; fi
    case "$pending" in
      feed) feed=$word; pending=; continue ;;
      channel) channel=$word; pending=; continue ;;
      version) version=$word; pending=; continue ;;
      app-dir) app_dir=$word; pending=; continue ;;
      bin-dir) bin_dir=$word; pending=; set -- "$@" --bin-dir "$word"; continue ;;
    esac
    case "$word" in
      --feed|--channel|--version|--app-dir|--bin-dir) pending=${word#--} ;;
      --feed=*) feed=${word#*=} ;;
      --channel=*) channel=${word#*=} ;;
      --version=*) version=${word#*=} ;;
      --app-dir=*) app_dir=${word#*=} ;;
      --bin-dir=*) bin_dir=${word#*=}; set -- "$@" "$word" ;;
      --dry-run) dry_run=1 ;;
      -h|--help)
        echo 'usage: install.sh [--feed URL] [--channel stable|nightly] [--version X] [--dry-run] [installer options]'
        echo 'Downloads Cupola for this computer, checks its SHA-256 against the release feed, then installs it.'
        echo 'Linux: other options (--prefix DIR, --bin-dir DIR, --no-service, --name, --tunnel, --origin) go to'
        echo "the release's own install.sh. macOS: --app-dir DIR (default ~/Applications), --bin-dir DIR."
        echo '--dry-run downloads and checks, then stops before installing anything.'
        exit 0 ;;
      *) set -- "$@" "$word" ;;
    esac
  done
  [ -z "$pending" ] || fail "--$pending needs a value. Nothing installed."
  case "$channel" in stable|nightly) ;; *) fail "--channel must be stable or nightly. Nothing installed." ;; esac
  valid_version() { printf '%s' "$1" | grep -Eqx '[0-9][A-Za-z0-9.+-]{0,63}'; }
  if [ -n "$version" ]; then
    valid_version "$version" || fail "Invalid version: $version. Nothing installed."
    [ "${feed%/}" != "$DEFAULT_FEED" ] || fail "--version needs a feed with versions/$version.json, which GitHub releases cannot hold. $PIN_HINT"
  fi

  case "$(uname -s)" in
    Linux) system=linux ;;
    Darwin) system=macos ;;
    *) fail "Cupola has no release for $(uname -s) here; on Windows use install.ps1. Nothing installed." ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x86_64 ;;
    aarch64|arm64) arch=aarch64 ;;
    *) fail "Cupola has no release for $(uname -m) processors. Nothing installed." ;;
  esac
  target=$system-$arch
  command -v curl >/dev/null 2>&1 || fail "curl is needed to download Cupola. Nothing installed."
  if command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
  elif command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
  else fail "sha256sum or shasum is needed to check the download. Nothing installed."; fi

  # HTTPS only; plain HTTP only from this computer (local tests). Redirects must stay on HTTPS.
  trusted() {
    case "$1" in
      https://*) ;;
      http://127.0.0.1[:/]*|http://localhost[:/]*|'http://[::1]'[:/]*) ;;
      *) fail "Release URLs must use HTTPS (plain HTTP only from 127.0.0.1): $1. Nothing installed." ;;
    esac
    case "$1" in *://*@*) fail "Release URLs cannot carry a user name or password. Nothing installed." ;; esac
  }
  # fetch URL FILE [MAX_BYTES]
  fetch() {
    trusted "$1"
    curl -fsSL --proto '=https,http' --proto-redir '=https' --retry 2 --connect-timeout 30 \
      ${3:+--max-filesize "$3"} -o "$2" "$1"
  }

  feed=${feed%/}
  trusted "$feed/"
  if [ -n "$version" ]; then manifest_url=$feed/versions/$version.json; else manifest_url=$feed/$channel.json; fi
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/cupola-install-XXXXXX") || fail "Could not make a temporary folder. Nothing installed."
  trap 'rm -rf "$scratch"' EXIT
  trap 'exit 1' HUP INT TERM
  fetch "$manifest_url" "$scratch/manifest.json" 1048576 \
    || fail "Could not read the release manifest $manifest_url. Nothing installed.$([ -n "$version" ] && printf ' %s' "$PIN_HINT")"
  # The manifest is a small flat JSON object (modules/host-update/README.md); read it without a JSON tool.
  flat=$(tr -d ' \t\r\n' < "$scratch/manifest.json")
  field() { printf '%s' "$2" | grep -o "\"$1\":\"[^\"]*\"" | head -n 1 | sed 's/^"[^"]*":"//; s/"$//'; }
  release=$(field version "$flat")
  valid_version "$release" || fail "The release manifest has no valid version. Nothing installed."
  [ -z "$version" ] || [ "$release" = "$version" ] || fail "The manifest does not match the requested version $version. Nothing installed."
  entry=$(printf '%s' "$flat" | grep -o "\"$target\":{[^}]*}" | head -n 1 || true)
  [ -n "$entry" ] || fail "Cupola $release has no release for $target. Nothing installed."
  url=$(field url "$entry")
  sha=$(field sha256 "$entry")
  printf '%s' "$sha" | grep -Eqx '[0-9a-f]{64}' || fail "Cupola $release has no SHA-256 for $target, so it cannot be checked. Nothing installed."
  case "$url" in
    https://*|http://*) ;;
    /*|'') fail "The release manifest has an unusable download address. Nothing installed." ;;
    *) printf '%s' "$url" | grep -Eqx '[A-Za-z0-9._/+-]+' || fail "The release manifest has an unusable download address. Nothing installed."
       url=${manifest_url%/*}/$url ;;
  esac
  trusted "$url"

  echo "Downloading Cupola $release for $target"
  archive=$scratch/download
  fetch "$url" "$archive" || fail "Could not download $url. Nothing installed."
  found=$(sha256 "$archive")
  [ "$found" = "$sha" ] || fail "The download's SHA-256 is $found, but the release manifest says $sha. The download is damaged or not Cupola's; nothing installed."
  echo "SHA-256 matches the release manifest ($sha)"
  mkdir "$scratch/unpacked"

  if [ "$system" = linux ]; then
    # One folder holding the release; nothing outside it, nothing climbing out.
    tar -tzf "$archive" > "$scratch/entries" 2>/dev/null || fail "The download is not a readable archive. Nothing installed."
    top=$(head -n 1 "$scratch/entries"); top=${top%%/*}
    printf '%s' "$top" | grep -Eqx '[A-Za-z0-9._+-]+' && [ "$top" != . ] && [ "$top" != .. ] \
      || fail "The archive does not hold one release folder. Nothing installed."
    if grep -Ev "^$top(/|\$)" "$scratch/entries" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$scratch/entries"; then
      fail "Unsafe archive entry: everything must be inside $top/. Nothing installed."
    fi
    tar -xzf "$archive" -C "$scratch/unpacked" --no-same-owner
    installer=$scratch/unpacked/$top/install.sh
    [ -f "$installer" ] && [ ! -L "$installer" ] \
      || fail "Cupola $release has no installer in its archive (releases before 2.0 do not); nothing installed."
    if [ -n "$dry_run" ]; then
      echo "Dry run: checked $top; would run its install.sh$( [ $# -gt 0 ] && printf ' %s' "$@"). Nothing installed."
      return 0
    fi
    # The release's installer checks every file against its SHA256SUMS before it runs any of them.
    # It is not exec'd: this shell's EXIT trap removes the download once it finishes.
    # Under `curl | sh` stdin is the download itself; the installer gets nothing to read instead.
    if [ -t 0 ]; then sh "$installer" "$@"; else sh "$installer" "$@" < /dev/null; fi
    return
  fi

  # macOS: the zip holds Cupola.app, which updates itself from the same feed (`cupola update`).
  [ $# -eq 0 ] || fail "Unknown option for macOS: $1. Nothing installed."
  app=$app_dir/Cupola.app link=$bin_dir/cupola
  if [ -e "$app" ] || [ -L "$app" ]; then
    fail "Cupola.app is already installed at $app. Update it with cupola update (or brew upgrade --cask cupola), or remove it first. Nothing installed."
  fi
  if [ -e "$link" ] || [ -L "$link" ]; then fail "Refusing to replace an existing command: $link. Nothing installed."; fi
  /usr/bin/zipinfo -1 "$archive" > "$scratch/entries" 2>/dev/null || fail "The download is not a readable zip. Nothing installed."
  if grep -Ev '^Cupola\.app(/|$)' "$scratch/entries" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$scratch/entries"; then
    fail "Unsafe archive entry: everything must be inside Cupola.app/. Nothing installed."
  fi
  /usr/bin/ditto -x -k "$archive" "$scratch/unpacked"
  new=$scratch/unpacked/Cupola.app
  requirement='anchor apple generic and identifier "com.saimun.wonder" and certificate leaf[subject.OU] = "8KKNVD7758"'
  /usr/bin/codesign --verify --deep --strict "-R=$requirement" "$new" \
    || fail "The downloaded Cupola.app is not signed by Cupola's team. Nothing installed."
  /usr/sbin/spctl --assess --type execute "$new" \
    || fail "Gatekeeper does not accept the downloaded Cupola.app (it must be notarized). Nothing installed."
  plist=$new/Contents/Info.plist
  [ "$(/usr/bin/plutil -extract CFBundleVersion raw -o - "$plist")" = "$release" ] \
    || fail "The downloaded Cupola.app is not Cupola $release. Nothing installed."
  "$new/Contents/MacOS/cupola" version --json | tr -d ' \t\r\n' | grep -q "\"version\":\"$release\"" \
    || fail "The downloaded Cupola.app does not run as Cupola $release. Nothing installed."
  if [ -n "$dry_run" ]; then
    echo "Dry run: checked Cupola.app $release; would move it to $app and link $link. Nothing installed."
    return 0
  fi
  mkdir -p "$app_dir" "$bin_dir"
  /usr/bin/ditto "$new" "$app"
  ln -s "$app/Contents/MacOS/cupola" "$link"
  echo "Installed Cupola $release in $app."
  case ":$PATH:" in *":$bin_dir:"*) ;; *) echo "$bin_dir is not on your PATH yet. Add to ~/.zprofile: export PATH=\"$bin_dir:\$PATH\"" ;; esac
  echo 'Next: cupola setup --autostart (sets this computer up and starts the host now and at every login); cupola pair'
  echo "Uninstall: cupola stop --uninstall, then remove $app and $link (your chats in ~/.cupola stay)."
}
pending=
main "$@"
