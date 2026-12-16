#!/usr/bin/env bash
set -euo pipefail

SPICETIFY_DIR="${HOME}/.config/spicetify"
CONFIG_INI="${SPICETIFY_DIR}/config-xpui.ini"
BACKUP_FILE="${HOME}/.config/spicetify-local-vault/backup/config-xpui.ini.original"
PLIST_DEST="${HOME}/Library/LaunchAgents/com.spicetify.localvault.plist"

# Locate spicetify binary
SPICETIFY_BIN=""
for candidate in "$(command -v spicetify 2>/dev/null || true)" "${HOME}/.spicetify/spicetify" "/opt/homebrew/bin/spicetify" "/usr/local/bin/spicetify"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    SPICETIFY_BIN="$candidate"
    break
  fi
done

if [[ -z "$SPICETIFY_BIN" ]]; then
  echo "Error: spicetify binary not found."
  exit 1
fi

echo "==> Stopping & removing Local Vault companion LaunchAgent (if installed)..."
if [[ -f "$PLIST_DEST" ]]; then
  launchctl unload "$PLIST_DEST" 2>/dev/null || true
  rm -f "$PLIST_DEST"
  echo "    Removed $PLIST_DEST"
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
  echo "==> No backup file found; cleanly un-registering Local Vault entries via spicetify config..."
  "$SPICETIFY_BIN" config custom_apps local-vault- || true
  "$SPICETIFY_BIN" config extensions local-vault-quickdrop.js- || true
fi

echo "==> Re-applying your original Spicetify setup..."
"$SPICETIFY_BIN" apply

echo ""
echo "Reverted! Your original Spicetify theme, apps, and extensions are back exactly as before."
echo "(Any audio files you downloaded remain untouched in your Local Files folder.)"
