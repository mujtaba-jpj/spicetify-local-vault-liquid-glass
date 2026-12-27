/* Local Vault Quick-Drop & Search-Bar Button Extension
 * 1. Replaces the search bar's Browse button with the Local Vault download button
 *    (and hides the duplicate top-left Local Vault navlink while mounted).
 * 2. Lets you drag & drop any YouTube / SoundCloud / Bandcamp / audio URL anywhere
 *    onto the Spotify window to immediately open Local Vault and inspect formats.
 */

(function localVaultQuickDrop() {
  if (!window.Spicetify?.Platform?.History) {
    setTimeout(localVaultQuickDrop, 400);
    return;
  }

  const IS_MACOS = /mac/i.test(
    String(
      (typeof navigator !== "undefined" &&
        (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent)) ||
        ""
    )
  );

  const ICON_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:block;flex-shrink:0;pointer-events:none;">' +
    '<path d="M12 3v12"></path>' +
    '<path d="m7.5 10.5 4.5 4.5 4.5-4.5"></path>' +
    '<path d="M4 16a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3"></path>' +
    "</svg>";

  function ensureSwapStyles() {
    if (document.getElementById("lv-nav-swap-style")) return;
    const style = document.createElement("style");
    style.id = "lv-nav-swap-style";
    style.textContent = [
      '[data-lv-replaced="1"] { display: none !important; }',
      'html.lv-in-searchbar #global-nav-bar .custom-navlink[aria-label="Local Vault"],',
      'html.lv-in-searchbar #global-nav-bar .custom-navlink[title="Local Vault"] { display: none !important; }',
      "#global-nav-bar #lv-search-browse-btn {",
      "  display: inline-flex !important;",
      "  align-items: center !important;",
      "  justify-content: center !important;",
      "  background: transparent !important;",
      "  background-image: none !important;",
      "  -webkit-backdrop-filter: none !important;",
      "  backdrop-filter: none !important;",
      "  border-top: 0 !important;",
      "  border-right: 0 !important;",
      "  border-bottom: 0 !important;",
      "  border-radius: 0 !important;",
      "  box-shadow: none !important;",
      "  color: var(--spice-subtext, currentColor) !important;",
      "  cursor: pointer;",
      "  transition: color 0.16s ease, transform 0.14s ease;",
      "}",
      "#global-nav-bar #lv-search-browse-wrap {",
      "  display: inline-flex;",
      "  align-items: center;",
      "  justify-content: center;",
      "}",
      "#global-nav-bar #lv-search-browse-wrap.lv-search-hidden,",
      "#global-nav-bar #lv-search-browse-btn.lv-search-hidden {",
      "  display: none !important;",
      "}",
      "#global-nav-bar #lv-search-browse-btn:hover {",
      "  background: transparent !important;",
      "  color: var(--spice-text, currentColor) !important;",
      "  transform: scale(1.06);",
      "}",
      "#global-nav-bar #lv-search-browse-btn.active,",
      "#global-nav-bar #lv-search-browse-btn.active:hover {",
      "  color: var(--am-accent, var(--spice-button, #fa2d48)) !important;",
      "}",
      "#lv-nav-tooltip {",
      "  position: fixed !important;",
      "  z-index: 99999 !important;",
      "  pointer-events: none !important;",
      "  display: inline-flex !important;",
      "  align-items: center !important;",
      "  justify-content: center !important;",
      "  padding: 5px 10px !important;",
      "  margin: 0 !important;",
      "  font-family: var(--am-font, -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SpotifyMixUI', 'Segoe UI', system-ui, sans-serif) !important;",
      "  font-size: 12px !important;",
      "  font-weight: 500 !important;",
      "  line-height: 1.3 !important;",
      "  letter-spacing: -0.005em !important;",
      "  white-space: nowrap !important;",
      "  border-radius: var(--am-radius-s, 8px) !important;",
      "  background-color: var(--am-glass-sheet, var(--spice-card, #1c1c20)) !important;",
      "  background-image: var(--am-sheen, none) !important;",
      "  -webkit-backdrop-filter: var(--am-blur-sheet, blur(24px)) !important;",
      "  backdrop-filter: var(--am-blur-sheet, blur(24px)) !important;",
      "  border: 1px solid var(--am-glass-edge-strong, rgba(128, 128, 128, 0.2)) !important;",
      "  box-shadow: var(--am-rim, none), var(--am-shadow-ctl, 0 4px 14px rgba(0, 0, 0, 0.16)) !important;",
      "  color: var(--spice-text, currentColor) !important;",
      "  transform: translate(-50%, 0) !important;",
      "  opacity: 0;",
      "  visibility: hidden;",
      "  transition: opacity 0.14s ease, visibility 0.14s ease;",
      "}",
      "#lv-nav-tooltip.visible {",
      "  opacity: 1 !important;",
      "  visibility: visible !important;",
      "}",
      "/* Make local file artist names clickable anywhere in Spotify (Now Playing bar, Right Panel & Playlists) */",
      'html.lv-playing-local .main-trackInfo-artists,',
      'html.lv-playing-local .main-trackInfo-artists span:not(:has(a)),',
      'html.lv-playing-local .xWxKc65wzdsgLlhxW_rT:not(:has(a)),',
      'html.lv-playing-local .xWxKc65wzdsgLlhxW_rT:not(:has(a)) span,',
      'html.lv-playing-local [data-lv-right-artist="1"],',
      'html.lv-playing-local [data-testid="context-item-info-second-row"],',
      'html.lv-playing-local [data-testid="context-item-info-second-row"] span:not(:has(a)),',
      'html.lv-playing-local [data-testid="now-playing-widget-v2-byline"],',
      'html.lv-playing-local [data-testid="now-playing-widget-v2-byline"] span:not(:has(a)) {',
      "  cursor: pointer !important;",
      "  transition: color 0.14s ease;",
      "}",
      'html.lv-playing-local .main-trackInfo-artists:hover,',
      'html.lv-playing-local .xWxKc65wzdsgLlhxW_rT:not(:has(a)):hover,',
      'html.lv-playing-local .xWxKc65wzdsgLlhxW_rT:not(:has(a)):hover span,',
      'html.lv-playing-local [data-lv-right-artist="1"]:hover,',
      'html.lv-playing-local [data-testid="context-item-info-second-row"]:hover,',
      'html.lv-playing-local [data-testid="now-playing-widget-v2-byline"]:hover {',
      "  text-decoration: underline !important;",
      "  color: var(--spice-text, currentColor) !important;",
      "}",
      '.main-trackList-trackListRow:not(:has(a[href*="/artist/"])):not(:has(a[href*="/track/"])) .main-trackList-rowSubTitle,',
      '.main-trackList-trackListRow:not(:has(a[href*="/artist/"])):not(:has(a[href*="/track/"])) [aria-colindex="3"] span {',
      "  cursor: pointer !important;",
      "}",
      '.main-trackList-trackListRow:not(:has(a[href*="/artist/"])):not(:has(a[href*="/track/"])) .main-trackList-rowSubTitle:hover,',
      '.main-trackList-trackListRow:not(:has(a[href*="/artist/"])):not(:has(a[href*="/track/"])) [aria-colindex="3"] span:hover {',
      "  text-decoration: underline !important;",
      "  color: var(--spice-text, currentColor) !important;",
      "}",
      "#lv-artist-chooser {",
      "  position: fixed !important;",
      "  z-index: 99999 !important;",
      "  min-width: 184px;",
      "  max-width: 260px;",
      "  padding: 5px !important;",
      "  border-radius: 13px !important;",
      "  background-color: var(--am-glass-sheet, var(--spice-card, #1c1c20)) !important;",
      "  background-image: var(--am-sheen, none) !important;",
      "  -webkit-backdrop-filter: var(--am-blur-sheet, blur(26px)) !important;",
      "  backdrop-filter: var(--am-blur-sheet, blur(26px)) !important;",
      "  border: 1px solid var(--am-glass-edge-strong, rgba(128, 128, 128, 0.24)) !important;",
      "  box-shadow: var(--am-rim, none), 0 14px 36px rgba(0, 0, 0, 0.28) !important;",
      "  color: var(--spice-text, currentColor) !important;",
      "  font-family: var(--am-font, -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SpotifyMixUI', 'Segoe UI', system-ui, sans-serif) !important;",
      "  display: flex;",
      "  flex-direction: column;",
      "  gap: 2px;",
      "}",
      "#lv-artist-chooser .lv-ac-head {",
      "  padding: 4px 9px 5px;",
      "  font-size: 10.5px;",
      "  font-weight: 600;",
      "  text-transform: uppercase;",
      "  letter-spacing: 0.05em;",
      "  color: var(--spice-subtext, rgba(128, 128, 128, 0.8));",
      "}",
      "#lv-artist-chooser .lv-ac-item {",
      "  display: flex;",
      "  align-items: center;",
      "  gap: 8px;",
      "  width: 100%;",
      "  padding: 7px 10px;",
      "  border: 0;",
      "  border-radius: 8px;",
      "  background: transparent;",
      "  color: var(--spice-text, currentColor);",
      "  font-size: 13px;",
      "  font-weight: 500;",
      "  text-align: left;",
      "  cursor: pointer;",
      "  transition: background 0.12s ease;",
      "}",
      "#lv-artist-chooser .lv-ac-item:hover {",
      "  background: rgba(var(--spice-rgb-text, 128, 128, 128), 0.1);",
      "}",
    ].join("\n");
    document.head.appendChild(style);
  }

  function findBrowseButton(nav) {
    const byTestId = nav.querySelector('[data-testid="browse-button"]');
    if (byTestId) return byTestId;
    const scope = nav.querySelector('form[role="search"]') || nav.querySelector("form");
    if (!scope) return null;
    for (const btn of scope.querySelectorAll("button")) {
      if (btn.id === "lv-search-browse-btn") continue;
      const label = (btn.getAttribute("aria-label") || btn.title || "").trim().toLowerCase();
      if (label === "browse" || label.includes("browse")) return btn;
    }
    return null;
  }

  // Spotify 1.3.13 wraps the Browse button in a single-child <div> that carries BOTH the
  // vertical `|` divider (border-inline-start) AND React's "Browse" tooltip listener.
  // Replacing that wrapper with a sibling prevents a double "Browse" + "Local Vault" tooltip
  // while inheriting the exact native divider & spacing className.
  function findBrowseWrapper(browseBtn) {
    const parent = browseBtn.parentElement;
    if (!parent || parent.tagName !== "DIV" || parent.children.length !== 1) return null;
    if (parent.matches('form, [role="search"], [role="combobox"], #global-nav-bar')) return null;
    return parent;
  }

  let lvNavWrap = null;
  let lvNavBtn = null;
  let lvNavTipEl = null;
  let lvNavTipTimer = 0;

  function hideNavTooltip() {
    if (lvNavTipTimer) {
      clearTimeout(lvNavTipTimer);
      lvNavTipTimer = 0;
    }
    if (lvNavTipEl) {
      lvNavTipEl.classList.remove("visible");
    }
  }

  function scheduleNavTooltip(anchor) {
    hideNavTooltip();
    lvNavTipTimer = setTimeout(() => {
      lvNavTipTimer = 0;
      if (!anchor || !anchor.isConnected) return;
      if (!lvNavTipEl) {
        lvNavTipEl = document.createElement("div");
        lvNavTipEl.id = "lv-nav-tooltip";
        lvNavTipEl.setAttribute("role", "tooltip");
        lvNavTipEl.textContent = "Local Vault";
        document.body.appendChild(lvNavTipEl);
      }
      const r = anchor.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      lvNavTipEl.style.left = `${Math.round(r.left + r.width / 2)}px`;
      lvNavTipEl.style.top = `${Math.round(r.bottom + 8)}px`;
      lvNavTipEl.classList.add("visible");
    }, 220);
  }

  const lvNavTip = { hide: hideNavTooltip };

  function syncActiveState() {
    const path = Spicetify.Platform.History.location?.pathname || "";
    const isActive = path.startsWith("/local-vault");
    if (lvNavBtn) {
      lvNavBtn.classList.toggle("active", isActive);
      lvNavBtn.setAttribute("aria-current", isActive ? "page" : "false");
    }
  }

  function hideDuplicateCustomNavlink(nav, shouldHide) {
    for (const btn of nav.querySelectorAll(".custom-navlink")) {
      const label = (btn.getAttribute("aria-label") || btn.title || "").trim().toLowerCase();
      const svg = btn.querySelector("svg")?.innerHTML || "";
      const isLocalVault =
        label === "local vault" ||
        svg.includes("M4 15.5A3.5") ||
        svg.includes("M12 2.25a.9.9") ||
        svg.includes("M12 3v11");
      if (isLocalVault) {
        if (shouldHide) {
          if (btn.getAttribute("data-lv-replaced") !== "1") btn.setAttribute("data-lv-replaced", "1");
        } else if (btn.hasAttribute("data-lv-replaced")) {
          btn.removeAttribute("data-lv-replaced");
        }
      }
    }
  }

  function syncBrowseButton() {
    ensureSwapStyles();
    const nav = document.getElementById("global-nav-bar");
    if (!nav) return;

    const browseBtn = findBrowseButton(nav);
    if (!browseBtn) {
      const clearBtn = nav.querySelector(
        'form[role="search"] [data-testid="clear-button"], form[role="search"] button[aria-label*="clear" i], form button[aria-label*="clear" i]'
      );
      if (clearBtn) {
        if (lvNavWrap?.isConnected) lvNavWrap.classList.add("lv-search-hidden");
        if (lvNavBtn?.isConnected) lvNavBtn.classList.add("lv-search-hidden");
        return;
      }
      if (lvNavWrap?.isConnected) lvNavWrap.remove();
      if (lvNavBtn?.isConnected) lvNavBtn.remove();
      document.documentElement.classList.remove("lv-in-searchbar");
      hideDuplicateCustomNavlink(nav, false);
      return;
    }

    const browseWrap = findBrowseWrapper(browseBtn);
    const replaceTarget = browseWrap || browseBtn;
    if (replaceTarget.getAttribute("data-lv-replaced") !== "1") {
      replaceTarget.setAttribute("data-lv-replaced", "1");
    }
    if (browseBtn.getAttribute("data-lv-replaced") !== "1") {
      browseBtn.setAttribute("data-lv-replaced", "1");
    }

    if (!lvNavBtn) {
      lvNavBtn = document.createElement("button");
      lvNavBtn.id = "lv-search-browse-btn";
      lvNavBtn.type = "button";
      lvNavBtn.setAttribute("aria-label", "Local Vault");
      lvNavBtn.addEventListener("mouseenter", () => scheduleNavTooltip(lvNavBtn));
      lvNavBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        hideNavTooltip();
      });
      lvNavBtn.addEventListener("mouseleave", hideNavTooltip);
      lvNavBtn.addEventListener("blur", hideNavTooltip);
      lvNavBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideNavTooltip();
        const path = Spicetify.Platform.History.location?.pathname || "";
        if (!path.startsWith("/local-vault")) {
          Spicetify.Platform.History.push("/local-vault");
        }
      });
    }

    const baseClasses = (browseBtn.className || "")
      .split(/\s+/)
      .filter(
        (c) =>
          c &&
          c !== "main-globalNav-navLinkActive" &&
          c !== "ETIZmWQj1QIH7Y9wEfJL" &&
          c !== "active" &&
          c !== "lv-search-hidden"
      );
    const path = Spicetify.Platform.History.location?.pathname || "";
    const isActive = path.startsWith("/local-vault");
    if (isActive) baseClasses.push("active");
    const desiredClass = baseClasses.join(" ");
    if (lvNavBtn.className !== desiredClass) {
      lvNavBtn.className = desiredClass;
    }
    if (lvNavBtn.hasAttribute("data-lv-replaced")) {
      lvNavBtn.removeAttribute("data-lv-replaced");
    }

    const innerSpan = browseBtn.firstElementChild?.tagName === "SPAN" ? browseBtn.firstElementChild.className : "";
    if (lvNavBtn.dataset.lvInnerClass !== innerSpan || !lvNavBtn.querySelector("svg")) {
      lvNavBtn.dataset.lvInnerClass = innerSpan;
      lvNavBtn.innerHTML = innerSpan
        ? `<span aria-hidden="true" class="${innerSpan.replace(/"/g, "&quot;")}">${ICON_SVG}</span>`
        : ICON_SVG;
    }

    if (browseWrap) {
      if (!lvNavWrap) {
        lvNavWrap = document.createElement("div");
        lvNavWrap.id = "lv-search-browse-wrap";
      }
      const desiredWrapClass = (browseWrap.className || "")
        .split(/\s+/)
        .filter((c) => c && c !== "lv-search-hidden")
        .join(" ");
      if (lvNavWrap.className !== desiredWrapClass) {
        lvNavWrap.className = desiredWrapClass;
      }
      if (lvNavBtn.parentElement !== lvNavWrap) {
        lvNavWrap.appendChild(lvNavBtn);
      }
      if (lvNavWrap.parentElement !== browseWrap.parentElement || lvNavWrap.previousElementSibling !== browseWrap) {
        browseWrap.insertAdjacentElement("afterend", lvNavWrap);
      }
    } else {
      if (lvNavWrap?.isConnected) lvNavWrap.remove();
      if (lvNavBtn.parentElement !== browseBtn.parentElement || lvNavBtn.previousElementSibling !== browseBtn) {
        browseBtn.insertAdjacentElement("afterend", lvNavBtn);
      }
    }

    if (!document.documentElement.classList.contains("lv-in-searchbar")) {
      document.documentElement.classList.add("lv-in-searchbar");
    }
    hideDuplicateCustomNavlink(nav, true);
    syncActiveState();
  }

  let navObserver = null;
  let swapTimer = 0;
  function attachNavObserver() {
    const nav = document.getElementById("global-nav-bar");
    if (!nav) return setTimeout(attachNavObserver, 300);
    syncBrowseButton();
    if (navObserver) navObserver.disconnect();
    navObserver = new MutationObserver(() => {
      if (swapTimer) return;
      swapTimer = setTimeout(() => {
        swapTimer = 0;
        syncBrowseButton();
      }, 60);
    });
    // Scoped strictly to #global-nav-bar childList (never document.body attributes)
    navObserver.observe(nav, { childList: true, subtree: true });
  }

  const IMPORT_REDIRECT_PATHS = [
    "/playlist/37i9dQZEVXhds8kU6ckEgw",
    "/collection/local-files",
  ];

  Spicetify.Platform.History.listen((loc) => {
    lvNavTip?.hide?.();
    syncActiveState();
    setTimeout(syncBrowseButton, 60);

    // Layer-2 persistent backup: if Spotify's native Import modal redirects to Local Files
    // right after submitting an upload from Local Vault, bounce cleanly back to Local Vault.
    const pathname = (loc?.pathname || "").replace(/\/+$/, "");
    const guardUntil = Number(window.__LV_KEEP_IN_VAULT_UNTIL__ || 0);
    if (guardUntil > Date.now() && IMPORT_REDIRECT_PATHS.includes(pathname)) {
      const returnPath = window.__LV_RETURN_PATH__ || "/local-vault";
      window.__LV_KEEP_IN_VAULT_UNTIL__ = 0;
      setTimeout(() => {
        try {
          if (Spicetify.Platform.History.entries?.length > 1) {
            const curIdx = Spicetify.Platform.History.index;
            const prev = curIdx > 0 ? Spicetify.Platform.History.entries[curIdx - 1] : null;
            if (prev?.pathname?.startsWith("/local-vault")) {
              Spicetify.Platform.History.goBack();
              return;
            }
          }
          Spicetify.Platform.History.replace(returnPath);
        } catch {}
      }, 0);
    }
  });
  attachNavObserver();

  // ---------------------------------------------------------------------------
  // Global Drag-and-Drop URL Overlay
  // ---------------------------------------------------------------------------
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
      "font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','SpotifyMixUI','Segoe UI',system-ui,sans-serif",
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
    // Don't hijack local file drops (handled cleanly by Local Vault's Download dropzone)
    if (types.includes("Files")) return false;
    return types.includes("text/uri-list") || types.includes("text/plain");
  }

  window.addEventListener("dragenter", (e) => {
    if (e.target?.closest?.(".lv-dropzone")) {
      if (overlay) overlay.style.display = "none";
      return;
    }
    if (!hasUrlPayload(e)) return;
    dragDepth++;
    ensureOverlay().style.display = "flex";
  });

  window.addEventListener("dragover", (e) => {
    if (e.target?.closest?.(".lv-dropzone")) {
      if (overlay) overlay.style.display = "none";
      return;
    }
    if (!hasUrlPayload(e)) return;
    e.preventDefault();
  });

  function hideDropOverlay() {
    dragDepth = 0;
    if (overlay) {
      overlay.style.display = "none";
    }
  }

  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && overlay) {
      overlay.style.display = "none";
    }
  });

  window.addEventListener("dragend", hideDropOverlay);
  window.addEventListener("blur", hideDropOverlay);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && overlay && overlay.style.display !== "none") {
      hideDropOverlay();
    }
  });

  window.addEventListener("drop", (e) => {
    hideDropOverlay();
    if (e.target?.closest?.(".lv-dropzone")) return;
    const dropped =
      e.dataTransfer?.getData("text/uri-list") ||
      e.dataTransfer?.getData("text/plain") ||
      "";
    const match = dropped.match(/https?:\/\/[^\s]+/i);
    if (!match) return;
    const url = match[0];
    if (/open\.spotify\.com|spotify:/i.test(url)) return;
    e.preventDefault();
    window.__LOCAL_VAULT_PENDING_URL__ = url;
    try {
      Spicetify.Platform.History.push("/local-vault");
      Spicetify.showNotification("Opening link in Local Vault…");
    } catch {
      Spicetify.showNotification("Click the download button in the search bar to open Local Vault");
    }
  });

  // ---------------------------------------------------------------------------
  // Local File Next / Previous Safeguard (Skip Buttons + Keyboard + Media Keys)
  // Handles:
  //  1. Enabled & disabled Spotify Skip Forward/Back buttons
  //  2. Keyboard shortcuts: Cmd+Right/Left, Ctrl+Right/Left, MediaTrackNext/Prev, F9/F7
  //  3. macOS hardware F9/F7 (MPRemoteCommandCenter) & Now-Playing seek-10s/15s fallback
  //     on both device-local (spotify:local:) and cloud-imported local files, while
  //     preserving intentional progress-bar scrubbing & Shift+Arrow seeking.
  // ---------------------------------------------------------------------------
  const SPOTIFY_IMPORTED_URI = "spotify:playlist:37i9dQZEVXhds8kU6ckEgw";
  let _lvSkipLock = false;
  let _lastDirectSkipAt = 0;
  let _lastPointerSeekAt = 0;
  let _lastIntentionalSeekKeyAt = 0;
  let _trackPosTracker = null; // { uri, position, timestamp, isPaused, speed }

  function logSkipDiag(payload) {
    fetch("http://127.0.0.1:48721/api/debug/playback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: Date.now(), ...payload }),
    }).catch(() => {});
  }

  function isNearSeekStep(absMs) {
    return (
      Math.abs(absMs - 5000) <= 2000 ||
      Math.abs(absMs - 10000) <= 2000 ||
      Math.abs(absMs - 15000) <= 2000
    );
  }

  async function forceAdvanceLocalTrack(direction, trigger = "unknown", extraDiag = null) {
    if (_lvSkipLock) return;
    const playerApi = Spicetify.Platform?.PlayerAPI;
    if (!playerApi) return;
    const before = playerApi.getState?.();
    if (!isCurrentTrackLocal(before)) return;
    const curUri = String(before?.item?.uri || "");
    if (!curUri) return;
    const localFileUri = String(before?.item?.metadata?.local_file_uri || "");
    const ctxUri = String(before?.context?.uri || "");

    _lvSkipLock = true;
    _lastDirectSkipAt = Date.now();
    _trackPosTracker = null;

    try {
      const manualNextQueued = direction > 0 && before?.nextItems?.[0]?.provider === "queue";
      const inLocalVaultCtx = !ctxUri || ctxUri === "spotify:internal:local-files" || ctxUri === "spotify:local-files";

      // 1. If Local Vault owns the active queue (and user didn't manually queue a track next),
      //    step cleanly inside THAT exact album/artist/tracks queue!
      const activeQ = window.__LV_ACTIVE_QUEUE__;
      if (!manualNextQueued && inLocalVaultCtx && activeQ?.items?.length >= 2) {
        const curIdx = activeQ.items.findIndex(
          (x) => x.uri === curUri || (localFileUri && x.uri === localFileUri)
        );
        if (curIdx !== -1) {
          const nextIdx = (curIdx + (direction > 0 ? 1 : -1) + activeQ.items.length) % activeQ.items.length;
          const target = activeQ.items[nextIdx];
          await playerApi.play(
            { uri: "spotify:internal:local-files", pages: [{ items: activeQ.items }] },
            { featureIdentifier: "local_files" },
            { skipTo: { uri: target.uri, uid: target.uid, index: nextIdx } }
          );
          _trackPosTracker = { uri: target.uri, position: 0, timestamp: Date.now(), isPaused: false, speed: 1 };
          logSkipDiag({ strategy: "skip-active-queue", trigger, direction, beforeUri: curUri, targetUri: target.uri, nextIdx, count: activeQ.items.length, ...(extraDiag || {}) });
          return;
        }
      }

      // 2. If Spotify's own state has nextItems/previousItems (e.g. normal playlist, Imported Library, or manual Queue),
      //    advance cleanly to that neighbor (and fall back to direct context skipTo if skipToNext/Prev stalls).
      const list = direction > 0 ? before?.nextItems || [] : before?.previousItems || [];
      const neighbor = list[0];
      if (neighbor?.uri) {
        try {
          if (direction > 0) {
            await playerApi.skipToNext?.({ uri: neighbor.uri, uid: neighbor.uid ?? null });
          } else {
            await playerApi.skipToPrevious?.();
            await new Promise((r) => setTimeout(r, 120));
            const mid = playerApi.getState?.();
            // skipToPrevious passes allowSeeking:true, so a first call past 3s only restarts to 0:00; call once more to step back!
            if (mid?.item?.uri === curUri) {
              await playerApi.skipToPrevious?.();
            }
          }
          await new Promise((r) => setTimeout(r, 140));
          const after1 = playerApi.getState?.();
          if (after1?.item?.uri && after1.item.uri !== curUri) {
            logSkipDiag({ strategy: "skip-explicit-neighbor", trigger, direction, beforeUri: curUri, afterUri: after1.item.uri, ...(extraDiag || {}) });
            return;
          }
          // Direct context jump fallback (works for Imported Library & playlists when skipToNext/Prev stalls)
          if (ctxUri && ctxUri !== "spotify:internal:local-files") {
            await playerApi.play(
              { uri: ctxUri },
              { featureIdentifier: "local_files" },
              { skipTo: { uri: neighbor.uri, ...(neighbor.uid ? { uid: neighbor.uid } : {}) } }
            );
            await new Promise((r) => setTimeout(r, 150));
            const afterCtx = playerApi.getState?.();
            if (afterCtx?.item?.uri && afterCtx.item.uri !== curUri) {
              logSkipDiag({ strategy: "skip-context-jump", trigger, direction, beforeUri: curUri, afterUri: afterCtx.item.uri, ...(extraDiag || {}) });
              return;
            }
          }
        } catch {}
      }

      // 3. Try Cosmos v2 skip endpoint directly (works even when PlayerAPI wrapper stalls on local files)
      try {
        if (Spicetify.CosmosAsync?.post) {
          await Spicetify.CosmosAsync.post(
            direction > 0 ? "sp://player/v2/main/skip_next" : "sp://player/v2/main/skip_prev"
          );
          await new Promise((r) => setTimeout(r, 160));
          const after2 = playerApi.getState?.();
          if (after2?.item?.uri && after2.item.uri !== curUri) {
            logSkipDiag({ strategy: "skip-cosmos", trigger, direction, beforeUri: curUri, afterUri: after2.item.uri, ...(extraDiag || {}) });
            return;
          }
        }
      } catch {}

      // 4. Final fallback: rebuild full LocalFilesAPI context and jump to next/prev local track
      const lfa = Spicetify.Platform?.LocalFilesAPI;
      if (!lfa || typeof lfa.getTracks !== "function") return;
      const res = await lfa.getTracks();
      const raw = Array.isArray(res) ? res : res?.items || [];
      if (raw.length < 2) return;
      const curIdx = raw.findIndex(
        (x) => x?.uri === curUri || (localFileUri && x?.uri === localFileUri)
      );
      const nextIdx =
        curIdx === -1
          ? 0
          : (curIdx + (direction > 0 ? 1 : -1) + raw.length) % raw.length;
      const pageItems = raw.map((it, idx) => ({
        uri: it.uri,
        uid: it.uid || `lv-q-${idx}`,
        ...(it.metadata ? { metadata: it.metadata } : {}),
        provider: null,
      }));
      const target = pageItems[nextIdx];
      await playerApi.play(
        { uri: "spotify:internal:local-files", pages: [{ items: pageItems }] },
        { featureIdentifier: "local_files" },
        { skipTo: { uri: target.uri, uid: target.uid, index: nextIdx } }
      );
      _trackPosTracker = { uri: target.uri, position: 0, timestamp: Date.now(), isPaused: false, speed: 1 };
      logSkipDiag({ strategy: "skip-local-files-fallback", trigger, direction, beforeUri: curUri, targetUri: target.uri, nextIdx, count: pageItems.length, ...(extraDiag || {}) });
    } catch (err) {
      logSkipDiag({ strategy: "skip-error", trigger, direction, beforeUri: curUri, error: String(err?.message || err), ...(extraDiag || {}) });
    } finally {
      setTimeout(() => {
        _lvSkipLock = false;
      }, 320);
    }
  }

  function scheduleSkipRecoveryIfStuck(direction, trigger) {
    const st = Spicetify.Platform?.PlayerAPI?.getState?.();
    if (!isCurrentTrackLocal(st)) return;
    const curUri = st?.item?.uri || "";
    if (!curUri) return;
    _lastDirectSkipAt = Date.now();
    setTimeout(() => {
      const after = Spicetify.Platform?.PlayerAPI?.getState?.();
      if (after?.item?.uri === curUri) {
        forceAdvanceLocalTrack(direction, trigger);
      }
    }, 180);
  }

  // Detect unsolicited ~5s/10s/15s seek jumps caused by macOS hardware media keys (▶▶ / ◀◀ via MPRemoteCommandCenter)
  // or Spotify episode/local fallback when pressing keyboard next/previous on a local file.
  // Gated strictly to macOS so Windows/Linux seeking is never hijacked.
  function inspectLocalSeekJump(st) {
    if (!IS_MACOS) return;
    if (!st?.item?.uri) {
      _trackPosTracker = null;
      return;
    }
    const curUri = String(st.item.uri);
    const isLocal = isCurrentTrackLocal(st);
    const pos = Number(st.positionAsOfTimestamp);
    const now = Date.now();
    const rawTs = Number(st.timestamp);
    const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : now;
    const isPaused = Boolean(st.isPaused);
    const speed = Number(st.speed) || 1;
    const dur = Number(st.duration || st.item?.duration?.milliseconds || 0);

    const prev = _trackPosTracker;
    const nextSnap = Number.isFinite(pos)
      ? { uri: curUri, position: pos, timestamp: ts, isPaused, speed }
      : null;

    if (!isLocal || !prev || !nextSnap || prev.uri !== curUri) {
      _trackPosTracker = nextSnap;
      return;
    }

    // Same immutable snapshot re-emitted (e.g. volume/heart change) -> ignore
    if (ts === prev.timestamp && pos === prev.position) {
      _trackPosTracker = nextSnap;
      return;
    }

    const elapsed = prev.isPaused ? 0 : Math.max(0, ts - prev.timestamp) * prev.speed;
    const expectedPos = prev.position + elapsed;
    const deltaMs = pos - expectedPos;

    if (
      _lvSkipLock ||
      now - _lastDirectSkipAt < 350 ||
      now - _lastPointerSeekAt < 1800 ||
      now - _lastIntentionalSeekKeyAt < 1200
    ) {
      _trackPosTracker = nextSnap;
      return;
    }

    // Note: Do NOT bail on st.isBuffering — Spotify often emits isBuffering=true on the exact frame a seek lands!
    const isStepForward =
      deltaMs >= 2500 &&
      deltaMs <= 18500 &&
      (pos - prev.position >= 2500 || isNearSeekStep(deltaMs));

    const isStepBack =
      !st.isBuffering &&
      deltaMs <= -2500 &&
      deltaMs >= -18500 &&
      (isNearSeekStep(-deltaMs) || prev.position - pos >= 1500);

    const isBufferingStepBack =
      Boolean(st.isBuffering) &&
      deltaMs <= -2500 &&
      deltaMs >= -18500 &&
      isNearSeekStep(-deltaMs);

    // Pressing Previous/◀◀ during the first ~18s clamps seek backward to 0:00 (ignore Repeat-One natural track wrap)
    const isNaturalTrackEndLoop = dur > 0 && expectedPos >= dur - 2500;
    const isClampBackToZero =
      !isNaturalTrackEndLoop &&
      pos <= 400 &&
      expectedPos >= 800 &&
      expectedPos <= 20000 &&
      deltaMs <= -800;

    if (isStepForward || isStepBack || isBufferingStepBack || isClampBackToZero) {
      _trackPosTracker = null;
      forceAdvanceLocalTrack(isStepForward ? 1 : -1, "media-key-seek-intercept", {
        deltaMs: Math.round(deltaMs),
        expectedPos: Math.round(expectedPos),
        pos: Math.round(pos),
        isBuffering: Boolean(st.isBuffering),
      });
      return;
    }

    if (Math.abs(deltaMs) >= 1500) {
      logSkipDiag({
        strategy: "seek-unmatched",
        uri: curUri,
        deltaMs: Math.round(deltaMs),
        expectedPos: Math.round(expectedPos),
        pos: Math.round(pos),
        prevPos: Math.round(prev.position),
        isBuffering: Boolean(st.isBuffering),
        isPaused,
      });
    }

    _trackPosTracker = nextSnap;
  }

  window.addEventListener(
    "keydown",
    (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable) return;

      // Let intentional scrubbing on a focused slider or Shift+Arrow seeking work normally
      const onSlider = Boolean(e.target?.closest?.('[role="slider"], [data-testid="playback-progressbar"], .playback-bar'));
      if ((onSlider || e.shiftKey) && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        _lastIntentionalSeekKeyAt = Date.now();
        return;
      }

      const isMediaNext =
        e.key === "MediaTrackNext" ||
        (IS_MACOS && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && e.key === "F9");
      const isMediaPrev =
        e.key === "MediaTrackPrevious" ||
        (IS_MACOS && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && e.key === "F7");
      const isShortcutNext = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "ArrowRight";
      const isShortcutPrev = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "ArrowLeft";
      if (!isMediaNext && !isMediaPrev && !isShortcutNext && !isShortcutPrev) return;

      const st = Spicetify.Platform?.PlayerAPI?.getState?.();
      if (!isCurrentTrackLocal(st)) return;

      const dir = isMediaNext || isShortcutNext ? 1 : -1;
      const trigger = `key:${e.metaKey ? "Cmd+" : e.ctrlKey ? "Ctrl+" : ""}${e.key}`;
      e.preventDefault();
      e.stopPropagation();
      forceAdvanceLocalTrack(dir, trigger);
    },
    true
  );

  const SEEK_UI_SELECTOR =
    '[data-testid="playback-progressbar"], [data-testid="progress-bar"], .playback-bar, [role="slider"], [data-testid*="seek"]';

  // Mark intentional pointer scrubbing / seek button clicks so our media-key seek interceptor never interferes
  document.addEventListener(
    "pointerup",
    (e) => {
      if (e.target?.closest?.(SEEK_UI_SELECTOR)) {
        _lastPointerSeekAt = Date.now();
      }
    },
    true
  );

  // Catch ENABLED Spotify Skip Forward / Back button clicks if Spotify silently fails to advance on a local track
  document.addEventListener(
    "click",
    (e) => {
      if (e.target?.closest?.(SEEK_UI_SELECTOR)) {
        _lastPointerSeekAt = Date.now();
        return;
      }
      const btn = e.target?.closest?.(
        '[data-testid="control-button-skip-forward"], [data-testid="control-button-skip-back"]'
      );
      if (!btn) return;
      const isNext = btn.getAttribute("data-testid") === "control-button-skip-forward";
      scheduleSkipRecoveryIfStuck(isNext ? 1 : -1, isNext ? "btn-forward" : "btn-back");
    },
    true
  );

  // Catch DISABLED Spotify Skip Forward / Back button clicks (hit-tested via rect since disabled buttons swallow clicks)
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (e.target?.closest?.(SEEK_UI_SELECTOR)) {
        _lastPointerSeekAt = Date.now();
        return;
      }
      if (e.button !== 0) return;
      const st = Spicetify.Platform?.PlayerAPI?.getState?.();
      if (!isCurrentTrackLocal(st)) return;
      const btns = document.querySelectorAll(
        '[data-testid="control-button-skip-forward"], [data-testid="control-button-skip-back"]'
      );
      for (const btn of btns) {
        if (!btn.disabled && btn.getAttribute("aria-disabled") !== "true") continue;
        const r = btn.getBoundingClientRect();
        if (r.width > 0 && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
          e.preventDefault();
          e.stopPropagation();
          const isNext = btn.getAttribute("data-testid") === "control-button-skip-forward";
          forceAdvanceLocalTrack(isNext ? 1 : -1, isNext ? "btn-forward-disabled" : "btn-back-disabled");
          return;
        }
      }
    },
    true
  );

  // ---------------------------------------------------------------------------
  // Clickable Local File Artists anywhere in Spotify -> Jump to Artist in Local Vault
  // Works on: Now Playing bar, Right Now-Playing panel, and normal Spotify playlists!
  // Zero React DOM mutation: pure delegated clicks + hover CSS + multi-artist glass popover.
  // ---------------------------------------------------------------------------
  const COMMA_EXCEPTIONS = [
    "Tyler, The Creator",
    "Earth, Wind & Fire",
    "Earth, Wind and Fire",
    "Crosby, Stills & Nash",
    "Crosby, Stills, Nash & Young",
    "Emerson, Lake & Palmer",
    "Peter, Paul and Mary",
    "Peter, Bjorn and John",
    "Black Country, New Road",
    "Danny Brown, JPEGMAFIA",
  ];

  function splitLocalArtists(raw) {
    const str = String(raw || "").trim();
    if (!str || str.toLowerCase() === "unknown artist") return [];
    let working = str;
    const sentinels = {};
    COMMA_EXCEPTIONS.forEach((exc, idx) => {
      const re = new RegExp(exc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
      working = working.replace(re, (m) => {
        const tok = `__LVX${idx}__`;
        sentinels[tok] = m;
        return tok;
      });
    });
    const out = [];
    const seen = new Set();
    for (const part of working.split(/\s*(?:,|;|\/|\b(?:feat\.?|ft\.?|featuring)\b)\s*/i)) {
      let clean = part.trim();
      for (const [tok, orig] of Object.entries(sentinels)) clean = clean.replace(tok, orig);
      clean = clean.replace(/^[\(\[\-\s]+|[\)\]\-\s]+$/g, "").trim();
      if (!clean || clean.toLowerCase() === "unknown artist") continue;
      const lk = clean.toLowerCase();
      if (!seen.has(lk)) {
        seen.add(lk);
        out.push(clean);
      }
    }
    return out;
  }

  function parseLocalUriArtist(uri) {
    if (!uri || !uri.startsWith("spotify:local:")) return "";
    const parts = uri.slice("spotify:local:".length).split(":");
    if (parts.length < 4) return "";
    try {
      return decodeURIComponent(String(parts[0] || "").replace(/\+/g, " ")).trim();
    } catch {
      return String(parts[0] || "").trim();
    }
  }

  function isCurrentTrackLocal(st) {
    const item = st?.item || Spicetify.Player?.data?.item;
    if (!item) return false;
    const uri = String(item.uri || "");
    if (uri.startsWith("spotify:local:") || uri.startsWith("spotify:local-file:")) return true;
    if (item.isLocal === true || item.metadata?.is_local === "true" || item.metadata?.local_file_uri) return true;
    const ctxUri = String(st?.context?.uri || "");
    if (
      ctxUri === "spotify:local-files" ||
      ctxUri === "spotify:internal:local-files" ||
      ctxUri === SPOTIFY_IMPORTED_URI
    ) {
      return true;
    }
    if (Array.isArray(item.artists) && item.artists.length > 0 && item.artists.every((a) => !a?.uri)) return true;
    return false;
  }

  function getCurrentLocalArtistNames(st, fallbackText = "") {
    const item = st?.item || Spicetify.Player?.data?.item;
    const uri = String(item?.uri || "");
    const raw =
      (item?.artists || []).map((a) => a?.name).filter(Boolean).join(", ") ||
      parseLocalUriArtist(uri) ||
      String(fallbackText || "").trim();
    return splitLocalArtists(raw);
  }

  function tagRightSidebarLocalArtistNodes(st) {
    try {
      document.querySelectorAll('[data-lv-right-artist="1"]').forEach((el) => el.removeAttribute("data-lv-right-artist"));
      if (!isCurrentTrackLocal(st)) return;
      const artists = getCurrentLocalArtistNames(st);
      if (!artists.length) return;
      const artistLowSet = new Set(artists.map((a) => a.toLowerCase()));
      const fullJoined = artists.join(", ").toLowerCase();
      const sidebars = document.querySelectorAll('.Root__right-sidebar, aside, [aria-label="Now playing view"]');
      for (const sb of sidebars) {
        sb.querySelectorAll('[data-encore-id="text"], span[dir="auto"]').forEach((node) => {
          if (node.closest("a[href], button, ul, li")) return;
          const txt = (node.textContent || "").trim().toLowerCase();
          if (!txt) return;
          if (artistLowSet.has(txt) || txt === fullJoined) {
            node.setAttribute("data-lv-right-artist", "1");
          }
        });
      }
    } catch {}
  }

  let _rightArtistTagTimer = null;
  let _lastPlayingUri = null;
  let _lastPlayingIsLocal = null;

  function syncPlayingLocalClass(force = false) {
    try {
      const st = Spicetify.Platform?.PlayerAPI?.getState?.();
      const curUri = String(st?.item?.uri || Spicetify.Player?.data?.item?.uri || "");
      const isLocal = isCurrentTrackLocal(st);

      // Avoid scanning the right sidebar DOM on every playback/seek/volume tick
      if (!force && curUri === _lastPlayingUri && isLocal === _lastPlayingIsLocal) {
        return;
      }
      const wasLocal = _lastPlayingIsLocal;
      _lastPlayingUri = curUri;
      _lastPlayingIsLocal = isLocal;

      document.documentElement.classList.toggle("lv-playing-local", isLocal);
      clearTimeout(_rightArtistTagTimer);
      if (isLocal) {
        tagRightSidebarLocalArtistNodes(st);
        _rightArtistTagTimer = setTimeout(() => {
          tagRightSidebarLocalArtistNodes(Spicetify.Platform?.PlayerAPI?.getState?.());
        }, 180);
      } else if (wasLocal !== false) {
        tagRightSidebarLocalArtistNodes(st);
      }
    } catch {}
  }

  let _boundSpPlayer = false;
  let _boundPlayerApi = false;

  // Retry binding Player & PlayerAPI events cleanly because Spotify Desktop initializes
  // PlayerAPI asynchronously AFTER Platform.History becomes ready.
  function bindPlayerListeners() {
    if (!_boundSpPlayer && typeof Spicetify.Player?.addEventListener === "function") {
      _boundSpPlayer = true;
      try {
        Spicetify.Player.addEventListener("songchange", () => {
          _trackPosTracker = null;
          syncPlayingLocalClass(true);
          const st = Spicetify.Platform?.PlayerAPI?.getState?.();
          if (st) inspectLocalSeekJump(st);
        });
      } catch {}
    }

    const playerApi = Spicetify.Platform?.PlayerAPI;
    const pEvents = playerApi?.getEvents?.() || playerApi?._events;
    if (!_boundPlayerApi && pEvents && typeof pEvents.addListener === "function") {
      _boundPlayerApi = true;
      try {
        syncPlayingLocalClass(true);
        const initSt = playerApi.getState?.();
        if (initSt) inspectLocalSeekJump(initSt);

        pEvents.addListener("update", (ev) => {
          const st = ev?.data || Spicetify.Platform?.PlayerAPI?.getState?.();
          inspectLocalSeekJump(st);
          syncPlayingLocalClass(false);
        });
        pEvents.addListener("seek", (ev) => {
          if (!IS_MACOS) return;
          const dir = ev?.data?.direction;
          if (dir !== "forward" && dir !== "backward") return;
          const now = Date.now();
          if (
            _lvSkipLock ||
            now - _lastDirectSkipAt < 350 ||
            now - _lastPointerSeekAt < 1800 ||
            now - _lastIntentionalSeekKeyAt < 1200
          ) {
            return;
          }
          const st = Spicetify.Platform?.PlayerAPI?.getState?.();
          if (!isCurrentTrackLocal(st)) return;
          _trackPosTracker = null;
          forceAdvanceLocalTrack(dir === "forward" ? 1 : -1, "player-seek-intercept", {
            offsetInMs: ev?.data?.offsetInMs,
          });
        });
        pEvents.addListener("action", (ev) => {
          const act = ev?.data?.action;
          if (act !== "skipToNext" && act !== "skipToPrevious") return;
          if (_lvSkipLock || Date.now() - _lastDirectSkipAt < 500) return;
          scheduleSkipRecoveryIfStuck(act === "skipToNext" ? 1 : -1, `player-action:${act}`);
        });
        logSkipDiag({ strategy: "skip-hooks-ready", hasState: Boolean(initSt?.item?.uri) });
      } catch {}
    }

    if (!_boundSpPlayer || !_boundPlayerApi) {
      setTimeout(bindPlayerListeners, 250);
    }
  }

  bindPlayerListeners();

  let chooserEl = null;
  function closeArtistChooser() {
    if (chooserEl) {
      chooserEl.remove();
      chooserEl = null;
    }
  }

  function openInLocalVault(navReq) {
    closeArtistChooser();
    window.__LOCAL_VAULT_PENDING_NAV__ = navReq;
    const path = Spicetify.Platform.History.location?.pathname || "";
    if (path.startsWith("/local-vault")) {
      window.dispatchEvent(new CustomEvent("lv:navigate", { detail: navReq }));
    } else {
      Spicetify.Platform.History.push("/local-vault");
    }
  }

  function openArtistOrChooser(artists, x, y) {
    const clean = (artists || []).filter(Boolean);
    if (!clean.length) return;
    if (clean.length === 1) {
      openInLocalVault({ type: "artist", name: clean[0] });
      return;
    }
    closeArtistChooser();
    chooserEl = document.createElement("div");
    chooserEl.id = "lv-artist-chooser";
    const head = document.createElement("div");
    head.className = "lv-ac-head";
    head.textContent = "Open in Local Vault";
    chooserEl.appendChild(head);
    for (const name of clean.slice(0, 6)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lv-ac-item";
      btn.textContent = name;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openInLocalVault({ type: "artist", name });
      });
      chooserEl.appendChild(btn);
    }
    document.body.appendChild(chooserEl);
    const rect = chooserEl.getBoundingClientRect();
    const left = Math.max(12, Math.min(window.innerWidth - rect.width - 12, x - rect.width / 2));
    const top = y - rect.height - 10 > 12 ? y - rect.height - 10 : Math.min(window.innerHeight - rect.height - 12, y + 12);
    chooserEl.style.left = `${Math.round(left)}px`;
    chooserEl.style.top = `${Math.round(top)}px`;
  }

  document.addEventListener(
    "mousedown",
    (e) => {
      if (chooserEl && !chooserEl.contains(e.target)) closeArtistChooser();
    },
    true
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && chooserEl) closeArtistChooser();
    },
    true
  );

  // Resolve full (untruncated) artist string for a local playlist row if possible
  async function resolveFullLocalRowArtists(rowEl, fallbackText) {
    const titleEl = rowEl.querySelector('.main-trackList-rowTitle, [aria-colindex="2"] div[dir="auto"], [aria-colindex="2"] .standalone-ellipsis-one-line');
    const rowTitle = (titleEl?.textContent || "").trim().toLowerCase();
    // 1. Check currently playing local item first (fast 0ms path)
    const st = Spicetify.Platform?.PlayerAPI?.getState?.();
    if (st?.item?.uri?.startsWith("spotify:local:")) {
      const playingName = (st.item.name || "").trim().toLowerCase();
      if (rowTitle && playingName && (playingName === rowTitle || playingName.startsWith(rowTitle.replace(/…|\.\.\.$/, "")))) {
        const fromItem = (st.item.artists || []).map((a) => a?.name).filter(Boolean).join(", ") || parseLocalUriArtist(st.item.uri);
        if (fromItem) return splitLocalArtists(fromItem);
      }
    }
    // 2. Check Spotify LocalFilesAPI by title match (fixes truncated "EsDeeKid ft. Timot...")
    if (rowTitle && Spicetify.Platform?.LocalFilesAPI?.getTracks) {
      try {
        const res = await Spicetify.Platform.LocalFilesAPI.getTracks();
        const raw = Array.isArray(res) ? res : res?.items || [];
        const cleanRowTitle = rowTitle.replace(/…|\.\.\.$/, "").trim();
        const found = raw.find((x) => {
          const n = (x?.name || "").trim().toLowerCase();
          return n === rowTitle || (cleanRowTitle.length >= 4 && n.startsWith(cleanRowTitle));
        });
        if (found) {
          const full = (found.artists || []).map((a) => a?.name).filter(Boolean).join(", ") || parseLocalUriArtist(found.uri);
          if (full) return splitLocalArtists(full);
        }
      } catch {}
    }
    return splitLocalArtists(fallbackText);
  }

  document.addEventListener(
    "click",
    (e) => {
      if (e.button !== 0) return;
      if (e.target?.closest?.("a[href], #lv-artist-chooser, .lv-root")) return;

      // Case 1: Now Playing Bar OR Right Now-Playing Sidebar local artist click
      // (Spotify 1.3.14 uses .xWxKc65wzdsgLlhxW_rT in dwp-panel-section.js Right Pane,
      // .main-trackInfo-artists / context-item-info-second-row / now-playing-widget-v2-byline in Bottom Bar,
      // plus hash-independent Right Sidebar text matching so future Spotify updates keep working)
      const subWrap = e.target?.closest?.(
        '.main-trackInfo-artists, .xWxKc65wzdsgLlhxW_rT, [data-lv-right-artist="1"], [data-testid="context-item-info-second-row"], [data-testid="now-playing-widget-v2-byline"], [data-testid="context-item-info-subtitles"]'
      );
      if (subWrap) {
        const st = Spicetify.Platform?.PlayerAPI?.getState?.();
        if (!isCurrentTrackLocal(st)) return;
        const artists = getCurrentLocalArtistNames(st, subWrap.textContent || "");
        if (artists.length) {
          e.preventDefault();
          e.stopPropagation();
          // If the user clicked a specific individual artist span (e.g. inside a multi-artist Right Pane row), go directly to it
          const clickedTxt = (e.target?.textContent || "").trim().toLowerCase();
          const directHit = artists.length > 1 && clickedTxt ? artists.find((a) => a.toLowerCase() === clickedTxt) : null;
          if (directHit) {
            openInLocalVault({ type: "artist", name: directHit });
          } else {
            openArtistOrChooser(artists, e.clientX, e.clientY);
          }
        }
        return;
      }

      // Case 1b: Hash-independent fallback for Right Now-Playing Pane artist text
      const inRightSidebar = e.target?.closest?.('.Root__right-sidebar, aside, [aria-label="Now playing view"]');
      if (inRightSidebar && !e.target?.closest?.("button, ul, li")) {
        const st = Spicetify.Platform?.PlayerAPI?.getState?.();
        if (isCurrentTrackLocal(st)) {
          const artists = getCurrentLocalArtistNames(st);
          const textNode = e.target?.closest?.('[data-encore-id="text"], span[dir="auto"]') || e.target;
          const clickedTxt = (textNode?.textContent || "").trim();
          const clickedLow = clickedTxt.toLowerCase();
          if (clickedLow && artists.length) {
            const directHit = artists.find((a) => a.toLowerCase() === clickedLow);
            const joinedLow = artists.join(", ").toLowerCase();
            if (directHit || clickedLow === joinedLow || splitLocalArtists(clickedTxt).some((p) => artists.some((a) => a.toLowerCase() === p.toLowerCase()))) {
              e.preventDefault();
              e.stopPropagation();
              if (directHit) {
                openInLocalVault({ type: "artist", name: directHit });
              } else {
                openArtistOrChooser(artists, e.clientX, e.clientY);
              }
              return;
            }
          }
        }
      }

      // Case 2: Local file row inside a normal Spotify Playlist / Local Files table (Compact OR List view)
      // (Spotify 1.3.14 uses .main-trackList-trackListRow and .main-trackList-rowSubTitle)
      const row = e.target?.closest?.('.main-trackList-trackListRow, [data-testid="tracklist-row"]');
      if (!row) return;
      // Only handle local file rows (no Spotify catalog artist or track links)
      if (row.querySelector('a[href*="/artist/"], a[href*="/track/"]')) return;

      const grid = row.closest('[role="grid"], [role="table"], .main-trackList-trackList');
      const col3Header = (grid?.querySelector('[role="columnheader"][aria-colindex="3"]')?.textContent || "").trim().toLowerCase();
      const isCompact = col3Header.includes("artist");

      const subTitleEl = e.target?.closest?.(".main-trackList-rowSubTitle");
      const clickedCol = e.target?.closest?.("[aria-colindex], .main-trackList-rowSectionVariable");
      const colIdx = clickedCol?.getAttribute("aria-colindex");

      // Artist click: .main-trackList-rowSubTitle in BOTH Compact & List views, or col 3 in Compact mode
      const isArtistClick = Boolean(subTitleEl && row.contains(subTitleEl)) || Boolean(isCompact && colIdx === "3");

      if (isArtistClick) {
        const txt = (subTitleEl?.textContent || clickedCol?.textContent || "").trim();
        if (!txt) return;
        e.preventDefault();
        e.stopPropagation();
        const cx = e.clientX;
        const cy = e.clientY;
        resolveFullLocalRowArtists(row, txt).then((artists) => {
          if (artists.length) openArtistOrChooser(artists, cx, cy);
        });
        return;
      }

      // Album click: col 4 in Compact mode, or col 3 in List mode (for real albums, not Single/Singles)
      const isAlbumClick = (isCompact && colIdx === "4") || (!isCompact && colIdx === "3");
      if (isAlbumClick && clickedCol) {
        const albTxt = (clickedCol.textContent || "").trim();
        if (albTxt && !["single", "singles", "unknown album"].includes(albTxt.toLowerCase())) {
          e.preventDefault();
          e.stopPropagation();
          openInLocalVault({ type: "album", name: albTxt });
        }
        return;
      }
    },
    true
  );
})();
