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
      "#lv-tooltip-popper {",
      "  pointer-events: none;",
      "}",
      "#lv-tooltip-popper .lv-tooltip {",
      "  display: inline-block;",
      "  padding: 5px 10px;",
      "  font-family: var(--am-font, -apple-system, BlinkMacSystemFont, sans-serif);",
      "  font-size: 12px;",
      "  font-weight: 500;",
      "  line-height: 1.3;",
      "  letter-spacing: -0.005em;",
      "  white-space: nowrap;",
      "  border-radius: var(--am-radius-s, 8px);",
      "  background-color: var(--am-glass-sheet, var(--spice-card, #1c1c20));",
      "  background-image: var(--am-sheen, none);",
      "  -webkit-backdrop-filter: var(--am-blur-sheet, blur(24px));",
      "  backdrop-filter: var(--am-blur-sheet, blur(24px));",
      "  border: 1px solid var(--am-glass-edge-strong, rgba(128, 128, 128, 0.2));",
      "  box-shadow: var(--am-rim, none), var(--am-shadow-ctl, 0 4px 14px rgba(0, 0, 0, 0.16));",
      "  color: var(--spice-text, currentColor);",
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
  let lvNavTip = null;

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
      lvNavBtn.addEventListener("mousedown", (e) => e.preventDefault());
      lvNavBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        lvNavTip?.hide?.();
        const path = Spicetify.Platform.History.location?.pathname || "";
        if (!path.startsWith("/local-vault")) {
          Spicetify.Platform.History.push("/local-vault");
        }
      });
      if (window.Spicetify?.Tippy) {
        lvNavTip = Spicetify.Tippy(lvNavBtn, {
          content: "Local Vault",
          placement: "bottom",
          offset: [0, 10],
          delay: [200, 0],
          render() {
            const popper = document.createElement("div");
            popper.id = "lv-tooltip-popper";
            const box = document.createElement("div");
            box.className = "lv-tooltip";
            box.setAttribute("role", "tooltip");
            box.textContent = "Local Vault";
            popper.appendChild(box);
            return { popper };
          },
        });
      } else {
        lvNavBtn.title = "Local Vault";
      }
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

  Spicetify.Platform.History.listen(() => {
    syncActiveState();
    setTimeout(syncBrowseButton, 60);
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
})();
