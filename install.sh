#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
SPICETIFY_DIR="${HOME}/.config/spicetify"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_DEST="${LAUNCH_AGENTS_DIR}/com.spicetify.localvault.plist"
LOG_DIR="${HOME}/.config/spicetify-local-vault/logs"

INSTALL_AGENT=1
APPLY_THEME=1
USE_SYMLINK=0

for arg in "$@"; do
  case "$arg" in
    --no-agent) INSTALL_AGENT=0 ;;
    --no-theme) APPLY_THEME=0 ;;
    --link) USE_SYMLINK=1 ;;
    -h|--help)
      cat <<'USAGE'
Usage: ./install.sh [options]
  --link       Symlink app/extension/theme instead of copying (great for live edits)
  --no-agent   Skip installing the macOS background LaunchAgent for the companion server
  --no-theme   Install theme files without switching your active Spicetify theme
USAGE
      exit 0
      ;;
  esac
done

# Locate spicetify binary
SPICETIFY_BIN=""
for candidate in "$(command -v spicetify 2>/dev/null || true)" "${HOME}/.spicetify/spicetify" "/opt/homebrew/bin/spicetify" "/usr/local/bin/spicetify"; do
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

BACKUP_DIR="${HOME}/.config/spicetify-local-vault/backup"
CONFIG_INI="${SPICETIFY_DIR}/config-xpui.ini"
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

echo "==> Installing Local Vault Custom App..."
install_item "${ROOT_DIR}/spicetify-apps/local-vault" "${SPICETIFY_DIR}/CustomApps/local-vault"

echo "==> Installing Local Vault Quick-Drop Extension..."
install_item "${ROOT_DIR}/spicetify-extensions/local-vault-quickdrop.js" "${SPICETIFY_DIR}/Extensions/local-vault-quickdrop.js"

echo "==> Installing Apple Music Liquid Glass Pro Theme..."
install_item "${ROOT_DIR}/themes/AppleMusicLiquidGlassPro" "${SPICETIFY_DIR}/Themes/AppleMusicLiquidGlassPro"

echo "==> Configuring Spicetify..."
"$SPICETIFY_BIN" config custom_apps local-vault
"$SPICETIFY_BIN" config extensions local-vault-quickdrop.js

if [[ "$APPLY_THEME" -eq 1 ]]; then
  "$SPICETIFY_BIN" config current_theme AppleMusicLiquidGlassPro color_scheme Dark
  "$SPICETIFY_BIN" config inject_css 1 inject_theme_js 1 replace_colors 1 overwrite_assets 1
fi

if [[ "$INSTALL_AGENT" -eq 1 ]]; then
  echo "==> Installing macOS LaunchAgent for Local Vault Companion..."
  mkdir -p "$LAUNCH_AGENTS_DIR" "$LOG_DIR"
  chmod +x "${ROOT_DIR}/local-vault-companion/run.sh" "${ROOT_DIR}/local-vault-companion/server.py"
  sed \
    -e "s|__RUN_SCRIPT__|${ROOT_DIR}/local-vault-companion/run.sh|g" \
    -e "s|__LOG_DIR__|${LOG_DIR}|g" \
    "${ROOT_DIR}/local-vault-companion/com.spicetify.localvault.plist.template" > "$PLIST_DEST"

  launchctl unload "$PLIST_DEST" 2>/dev/null || true
  launchctl load -w "$PLIST_DEST"
  echo "    Companion background service loaded (http://127.0.0.1:48721)"
fi

echo "==> Applying Spicetify..."
"$SPICETIFY_BIN" apply

cat <<'DONE'

All set!
1. Open Spotify — click "Local Vault" in your top/side navigation bar.
2. In Spotify Settings -> Your Library -> Local Files, make sure your Local Vault download
   folder (default: ~/Music/Spotify Local Files) is added as a source.
3. Click the colored glass dot in the top-right nav capsule to customize Liquid Glass
   accents, Glass Clarity (Liquid / Frosted / Clear), and Ambient Album Aura.
DONE
