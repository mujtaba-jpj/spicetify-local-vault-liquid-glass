#!/usr/bin/env bash
set -euo pipefail

OS_NAME="$(uname -s)"
BACKUP_FILE="${HOME}/.config/spicetify-local-vault/backup/config-xpui.ini.original"
PLIST_DEST="${HOME}/Library/LaunchAgents/com.spicetify.localvault.plist"
SYSTEMD_UNIT_DEST="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user/spicetify-local-vault.service"

# Locate spicetify binary
SPICETIFY_BIN=""
for candidate in "$(command -v spicetify 2>/dev/null || true)" "${HOME}/.spicetify/spicetify" "/opt/homebrew/bin/spicetify" "/home/linuxbrew/.linuxbrew/bin/spicetify" "/usr/local/bin/spicetify"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    SPICETIFY_BIN="$candidate"
    break
  fi
done

if [[ -z "$SPICETIFY_BIN" ]]; then
  echo "Error: spicetify binary not found."
  exit 1
fi

# Resolve Spicetify config dir dynamically via `spicetify -c`
CONFIG_INI="$("$SPICETIFY_BIN" -c 2>/dev/null | head -n 1 || true)"
if [[ -n "$CONFIG_INI" ]]; then
  SPICETIFY_DIR="$(dirname "$CONFIG_INI")"
else
  SPICETIFY_DIR="${HOME}/.config/spicetify"
  CONFIG_INI="${SPICETIFY_DIR}/config-xpui.ini"
fi

echo "==> Stopping & removing Local Vault companion background service (if installed)..."
if [[ "$OS_NAME" == "Darwin" && -f "$PLIST_DEST" ]]; then
  launchctl bootout "gui/$(id -u)" "$PLIST_DEST" 2>/dev/null || launchctl unload "$PLIST_DEST" 2>/dev/null || true
  rm -f "$PLIST_DEST"
  echo "    Removed $PLIST_DEST"
elif [[ "$OS_NAME" == "Linux" && -f "$SYSTEMD_UNIT_DEST" ]]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now spicetify-local-vault.service 2>/dev/null || true
  fi
  rm -f "$SYSTEMD_UNIT_DEST"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  echo "    Removed $SYSTEMD_UNIT_DEST"
fi

echo "==> Removing only Local Vault & AppleMusicLiquidGlassPro files..."
rm -rf "${SPICETIFY_DIR}/CustomApps/local-vault"
rm -f "${SPICETIFY_DIR}/Extensions/local-vault-quickdrop.js"
rm -rf "${SPICETIFY_DIR}/Themes/AppleMusicLiquidGlassPro"

if [[ -f "$BACKUP_FILE" ]]; then
  echo "==> Restoring your exact original Spicetify config-xpui.ini..."
  cp "$BACKUP_FILE" "$CONFIG_INI"
  rm -f "$BACKUP_FILE"
else
  echo "==> No backup file found; cleanly un-registering Local Vault & theme entries via spicetify config..."
  "$SPICETIFY_BIN" config custom_apps local-vault- || true
  "$SPICETIFY_BIN" config extensions local-vault-quickdrop.js- || true
  CUR_THEME="$("$SPICETIFY_BIN" config current_theme 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$CUR_THEME" == "AppleMusicLiquidGlassPro" ]]; then
    "$SPICETIFY_BIN" config current_theme "" color_scheme "" || true
  fi
fi

echo "==> Re-applying your original Spicetify setup..."
"$SPICETIFY_BIN" apply

echo ""
echo "Reverted! Your original Spicetify theme, apps, and extensions are back exactly as before."
echo "(Any audio files you downloaded remain untouched in your Local Files folder.)"
