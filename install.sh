#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
OS_NAME="$(uname -s)"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_DEST="${LAUNCH_AGENTS_DIR}/com.spicetify.localvault.plist"
SYSTEMD_USER_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
SYSTEMD_UNIT_DEST="${SYSTEMD_USER_DIR}/spicetify-local-vault.service"
LOG_DIR="${HOME}/.config/spicetify-local-vault/logs"

INSTALL_AGENT=1
INSTALL_VAULT=1
INSTALL_THEME_FILES=1
APPLY_THEME=1
USE_SYMLINK=0
VAULT_ONLY=0
THEME_ONLY=0

for arg in "$@"; do
  case "$arg" in
    --vault-only) VAULT_ONLY=1 ;;
    --theme-only) THEME_ONLY=1 ;;
    --no-agent) INSTALL_AGENT=0 ;;
    --no-theme) APPLY_THEME=0 ;;
    --link) USE_SYMLINK=1 ;;
    -h|--help)
      cat <<'USAGE'
Usage: ./install.sh [options]
  --vault-only  Install Local Vault app, extension, and companion only (skip theme)
  --theme-only  Install Apple Music Liquid Glass Pro theme only (skip Local Vault)
  --link        Symlink app/extension/theme instead of copying (great for live edits)
  --no-agent    Skip installing the background service (LaunchAgent on macOS / systemd user unit on Linux)
  --no-theme    Install theme files without switching your active Spicetify theme
USAGE
      exit 0
      ;;
    *)
      echo "Warning: ignoring unrecognized argument: $arg" >&2
      ;;
  esac
done

if [[ "$VAULT_ONLY" -eq 1 && "$THEME_ONLY" -eq 1 ]]; then
  echo "Error: cannot combine --vault-only and --theme-only." >&2
  exit 1
fi

if [[ "$VAULT_ONLY" -eq 1 ]]; then
  INSTALL_THEME_FILES=0
  APPLY_THEME=0
fi

if [[ "$THEME_ONLY" -eq 1 ]]; then
  INSTALL_VAULT=0
  INSTALL_AGENT=0
fi

# Locate spicetify binary
SPICETIFY_BIN=""
for candidate in "$(command -v spicetify 2>/dev/null || true)" "${HOME}/.spicetify/spicetify" "/opt/homebrew/bin/spicetify" "/home/linuxbrew/.linuxbrew/bin/spicetify" "/usr/local/bin/spicetify"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    SPICETIFY_BIN="$candidate"
    break
  fi
done

if [[ -z "$SPICETIFY_BIN" ]]; then
  echo "Error: spicetify binary not found in PATH or ~/.spicetify."
  echo "Install Spicetify first (https://spicetify.app), then re-run ./install.sh."
  exit 1
fi

echo "==> Using Spicetify: $SPICETIFY_BIN"

# Resolve Spicetify config dir dynamically via `spicetify -c`
CONFIG_INI="$("$SPICETIFY_BIN" -c 2>/dev/null | head -n 1 || true)"
if [[ -n "$CONFIG_INI" ]]; then
  SPICETIFY_DIR="$(dirname "$CONFIG_INI")"
else
  SPICETIFY_DIR="${HOME}/.config/spicetify"
  CONFIG_INI="${SPICETIFY_DIR}/config-xpui.ini"
fi
echo "==> Spicetify config dir: $SPICETIFY_DIR"

# Warn on missing companion dependencies when installing Local Vault
if [[ "$INSTALL_VAULT" -eq 1 ]]; then
  MISSING_DEPS=()
  command -v python3 >/dev/null 2>&1 || MISSING_DEPS+=("python3")
  command -v yt-dlp >/dev/null 2>&1 || [[ -x "/opt/homebrew/bin/yt-dlp" ]] || [[ -x "${HOME}/.local/bin/yt-dlp" ]] || MISSING_DEPS+=("yt-dlp")
  command -v ffmpeg >/dev/null 2>&1 || [[ -x "/opt/homebrew/bin/ffmpeg" ]] || MISSING_DEPS+=("ffmpeg")
  command -v ffprobe >/dev/null 2>&1 || [[ -x "/opt/homebrew/bin/ffprobe" ]] || MISSING_DEPS+=("ffprobe")
  if [[ "${#MISSING_DEPS[@]}" -gt 0 ]]; then
    echo "Warning: missing companion dependencies: ${MISSING_DEPS[*]}"
    if [[ "$OS_NAME" == "Darwin" ]]; then
      echo "    Install via Homebrew: brew install yt-dlp ffmpeg"
    else
      echo "    Install Python 3, yt-dlp, and ffmpeg via your distro package manager (or pipx / Homebrew)."
    fi
  fi
fi

BACKUP_DIR="${HOME}/.config/spicetify-local-vault/backup"
if [[ -f "$CONFIG_INI" && ! -f "${BACKUP_DIR}/config-xpui.ini.original" ]]; then
  mkdir -p "$BACKUP_DIR"
  cp "$CONFIG_INI" "${BACKUP_DIR}/config-xpui.ini.original"
  echo "==> Backed up your original Spicetify config to ${BACKUP_DIR}/config-xpui.ini.original"
fi

mkdir -p "${SPICETIFY_DIR}/CustomApps" "${SPICETIFY_DIR}/Extensions" "${SPICETIFY_DIR}/Themes"

install_item() {
  local src="$1"
  local dst="$2"
  rm -rf "$dst"
  if [[ "$USE_SYMLINK" -eq 1 ]]; then
    ln -s "$src" "$dst"
    echo "    Linked: $dst -> $src"
  else
    cp -R "$src" "$dst"
    echo "    Copied: $dst"
  fi
}

if [[ "$INSTALL_VAULT" -eq 1 ]]; then
  echo "==> Installing Local Vault Custom App..."
  install_item "${ROOT_DIR}/spicetify-apps/local-vault" "${SPICETIFY_DIR}/CustomApps/local-vault"

  echo "==> Installing Local Vault Quick-Drop Extension..."
  install_item "${ROOT_DIR}/spicetify-extensions/local-vault-quickdrop.js" "${SPICETIFY_DIR}/Extensions/local-vault-quickdrop.js"
fi

if [[ "$INSTALL_THEME_FILES" -eq 1 ]]; then
  echo "==> Installing Apple Music Liquid Glass Pro Theme..."
  install_item "${ROOT_DIR}/themes/AppleMusicLiquidGlassPro" "${SPICETIFY_DIR}/Themes/AppleMusicLiquidGlassPro"
fi

echo "==> Configuring Spicetify..."
if [[ "$INSTALL_VAULT" -eq 1 ]]; then
  "$SPICETIFY_BIN" config custom_apps local-vault
  "$SPICETIFY_BIN" config extensions local-vault-quickdrop.js
fi

if [[ "$APPLY_THEME" -eq 1 ]]; then
  "$SPICETIFY_BIN" config current_theme AppleMusicLiquidGlassPro color_scheme Dark
  "$SPICETIFY_BIN" config inject_css 1 inject_theme_js 1 replace_colors 1 overwrite_assets 1
fi

if [[ "$INSTALL_AGENT" -eq 1 ]]; then
  mkdir -p "$LOG_DIR"
  chmod +x "${ROOT_DIR}/local-vault-companion/run.sh" "${ROOT_DIR}/local-vault-companion/server.py"

  escape_sed() {
    printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
  }

  RUN_SCRIPT_PATH="${ROOT_DIR}/local-vault-companion/run.sh"
  RUN_SCRIPT_SED="$(escape_sed "$RUN_SCRIPT_PATH")"
  LOG_DIR_SED="$(escape_sed "$LOG_DIR")"

  if [[ "$OS_NAME" == "Darwin" ]]; then
    echo "==> Installing macOS LaunchAgent for Local Vault Companion..."
    mkdir -p "$LAUNCH_AGENTS_DIR"
    sed \
      -e "s|__RUN_SCRIPT__|${RUN_SCRIPT_SED}|g" \
      -e "s|__LOG_DIR__|${LOG_DIR_SED}|g" \
      "${ROOT_DIR}/local-vault-companion/com.spicetify.localvault.plist.template" > "$PLIST_DEST"

    launchctl bootout "gui/$(id -u)" "$PLIST_DEST" 2>/dev/null || launchctl unload "$PLIST_DEST" 2>/dev/null || true
    sleep 0.6
    launchctl bootstrap "gui/$(id -u)" "$PLIST_DEST" 2>/dev/null || launchctl load -w "$PLIST_DEST"
    echo "    Companion background service loaded (http://127.0.0.1:48721)"
  elif [[ "$OS_NAME" == "Linux" ]]; then
    echo "==> Installing Linux systemd user service for Local Vault Companion..."
    mkdir -p "$SYSTEMD_USER_DIR"
    # Escape % as %% for systemd specifier safety, and double quotes/backslashes for ExecStart
    RUN_SCRIPT_SYSTEMD="$(printf '%s' "$RUN_SCRIPT_PATH" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g')"
    RUN_SCRIPT_SYSTEMD_SED="$(escape_sed "$RUN_SCRIPT_SYSTEMD")"
    sed \
      -e "s|__RUN_SCRIPT__|${RUN_SCRIPT_SYSTEMD_SED}|g" \
      "${ROOT_DIR}/local-vault-companion/spicetify-local-vault.service.template" > "$SYSTEMD_UNIT_DEST"

    if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload 2>/dev/null; then
      systemctl --user enable --now spicetify-local-vault.service
      echo "    Companion systemd user service started (http://127.0.0.1:48721)"
    else
      echo "    Wrote $SYSTEMD_UNIT_DEST (systemd --user unavailable in this shell; start manually with local-vault-companion/run.sh)"
    fi
  else
    echo "    Skipping background service setup on unsupported OS ($OS_NAME); start manually via local-vault-companion/run.sh"
  fi
fi

echo "==> Applying Spicetify..."
if ! "$SPICETIFY_BIN" apply; then
  echo "==> Initial apply failed; running 'spicetify backup apply'..."
  "$SPICETIFY_BIN" backup apply
fi

cat <<'DONE'

All set!
1. Open Spotify — click the Local Vault button in the search bar.
2. In Spotify Settings -> Your Library -> Local Files, make sure your Local Vault download
   folder (default: ~/Music/Spotify Local Files) is added as a source.
3. Click the colored glass dot in the top-right nav capsule to customize Liquid Glass
   accents, Glass Clarity (Liquid / Frosted / Clear), and Artist Hero Gradient.
DONE
