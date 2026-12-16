/* Local Vault Quick-Drop Extension
 * Lets you drag & drop any YouTube / SoundCloud / Bandcamp / audio URL anywhere
 * onto the Spotify window to immediately open Local Vault and inspect formats!
 */

(function localVaultQuickDrop() {
  if (!window.Spicetify?.Platform?.History) {
    setTimeout(localVaultQuickDrop, 400);
    return;
  }

  let dragDepth = 0;
  let overlay = null;

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.id = "lv-global-drop-overlay";
    overlay.style.cssText = [
      "position:fixed",
      "inset:18px",
      "z-index:99999",
      "display:none",
      "align-items:center",
      "justify-content:center",
      "flex-direction:column",
      "gap:10px",
      "border-radius:28px",
      "background:rgba(18,18,24,0.68)",
      "backdrop-filter:blur(28px) saturate(190%)",
      "-webkit-backdrop-filter:blur(28px) saturate(190%)",
      "border:2px dashed rgba(255,255,255,0.45)",
      "box-shadow:inset 0 1px 0 rgba(255,255,255,0.35), 0 24px 60px rgba(0,0,0,0.45)",
      "color:#fff",
      "pointer-events:none",
      "font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display',system-ui,sans-serif",
      "transition:opacity 0.18s ease",
    ].join(";");
    overlay.innerHTML =
      '<div style="font-size:26px;font-weight:700;letter-spacing:-0.02em">Drop Music Link into Local Vault</div>' +
      '<div style="font-size:14px;opacity:0.78">Inspect best available quality & choose MP3 / M4A / WAV / FLAC</div>';
    document.body.appendChild(overlay);
    return overlay;
  }

  function hasUrlPayload(e) {
    const types = Array.from(e.dataTransfer?.types || []);
    return types.includes("text/uri-list") || types.includes("text/plain");
  }

  window.addEventListener("dragenter", (e) => {
    if (!hasUrlPayload(e)) return;
    // Ignore if already inside Local Vault dropzone
    if (e.target?.closest?.(".lv-dropzone")) return;
    dragDepth++;
    ensureOverlay().style.display = "flex";
  });

  window.addEventListener("dragover", (e) => {
    if (!hasUrlPayload(e)) return;
    if (e.target?.closest?.(".lv-dropzone")) return;
    e.preventDefault();
  });

  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && overlay) {
      overlay.style.display = "none";
    }
  });

  window.addEventListener("drop", (e) => {
    dragDepth = 0;
    if (overlay) overlay.style.display = "none";
    if (e.target?.closest?.(".lv-dropzone")) return;
    const dropped =
      e.dataTransfer?.getData("text/uri-list") ||
      e.dataTransfer?.getData("text/plain") ||
      "";
    const match = dropped.match(/https?:\/\/[^\s]+/i);
    if (!match) return;
    const url = match[0];
    // Ignore internal Spotify links so normal Spotify drag-and-drop still works!
    if (/open\.spotify\.com|spotify:/i.test(url)) return;
    e.preventDefault();
    window.__LOCAL_VAULT_PENDING_URL__ = url;
    try {
      Spicetify.Platform.History.push("/local-vault");
      Spicetify.showNotification("Opening link in Local Vault…");
    } catch {
      Spicetify.showNotification("Open Local Vault from the sidebar to inspect your dropped link");
    }
  });
})();
