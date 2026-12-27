/*
 * Apple Music Liquid Glass Pro — Theme Runtime (v2.3)
 *  - True Dark & Light Liquid Glass mode detection (data-am-mode)
 *  - Ambient album-art glass aura & smooth cover sync (full fallback chain)
 *  - Pointer-reactive specular lighting on floating glass capsules
 *  - Control-Center Liquid Glass Popover (8 Apple accents, Clarity, Ambient Aura)
 *  - Resilient macOS / Spotify 1.3.x DOM tagging:
 *      * Strips Home page dynamic olive/brown wash behind filter chips (.am-clear-bg)
 *      * Detects expanded Cover Art lightbox modals (.am-image-modal) so they float cleanly
 *      * Rounds square covers cleanly (.am-r12) without touching circular artist images
 */

(function appleMusicLiquidGlassPro() {
  const AM_OS = (() => {
    const plat = String(
      (typeof navigator !== "undefined" &&
        (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent)) ||
        ""
    ).toLowerCase();
    if (plat.includes("win")) return "windows";
    if (plat.includes("mac")) return "macos";
    return "linux";
  })();
  document.documentElement.dataset.amOs = AM_OS;

  const COVER_SELECTOR = "#main-view img, #Desktop_LeftSidebar_Id img, #Desktop_PanelContainer_Id img";
  const COVER_RADII = new Set(["4px", "6px", "8px"]);
  const PREFS_KEY = "am-pro-glass-prefs";
  const PLAYER_BUTTON_ITEMS = [
    { key: "lyrics", label: "Lyrics", defaultOn: true },
    { key: "queue", label: "Queue", defaultOn: true },
    { key: "connect", label: "Connect to a device", defaultOn: true },
    { key: "fullscreen", label: "Fullscreen", defaultOn: true },
    { key: "miniplayer", label: "Miniplayer", defaultOn: false },
  ];

  function normalizePlayerButtons(raw) {
    const out = {};
    for (const item of PLAYER_BUTTON_ITEMS) {
      out[item.key] = raw && typeof raw[item.key] === "boolean" ? raw[item.key] : item.defaultOn;
    }
    return out;
  }

  // Load glass preferences before flagViews()/waitForHistory() can run synchronously
  function loadGlassPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
      return {
        clarity: ["liquid", "frosted", "clear"].includes(saved.clarity) ? saved.clarity : "liquid",
        aura: saved.aura !== false,
        hoverVolume: saved.hoverVolume === true,
        playerButtons: normalizePlayerButtons(saved.playerButtons),
      };
    } catch {
      return { clarity: "liquid", aura: true, hoverVolume: false, playerButtons: normalizePlayerButtons(null) };
    }
  }

  // [maxWidth, centerWidth, volumeWidth, rightGap] indexed by visible extra button count (0..5).
  // Keeps the 3-column grid (1fr | center | 1fr) strictly centered while tightening the capsule
  // proportionally when buttons are hidden without over-stretching the volume slider.
  const PLAYER_LAYOUTS = [
    [624, 260, 96, 0],
    [660, 264, 92, 2],
    [698, 268, 86, 2],
    [738, 272, 82, 2],
    [784, 276, 74, 0],
    [818, 276, 66, 0],
  ];

  let glassPrefs = loadGlassPrefs();
  function applyGlassPrefs(next) {
    const mergedButtons = next.playerButtons
      ? normalizePlayerButtons({ ...glassPrefs.playerButtons, ...next.playerButtons })
      : glassPrefs.playerButtons;
    glassPrefs = { ...glassPrefs, ...next, playerButtons: mergedButtons };
    const html = document.documentElement;
    html.dataset.amClarity = glassPrefs.clarity;
    html.dataset.amAura = glassPrefs.aura ? "on" : "off";
    html.classList.toggle("am-hover-volume", Boolean(glassPrefs.hoverVolume));
    let visibleExtra = 0;
    for (const item of PLAYER_BUTTON_ITEMS) {
      const enabled = Boolean(glassPrefs.playerButtons[item.key]);
      html.classList.toggle("am-hide-btn-" + item.key, !enabled);
      if (enabled) visibleExtra++;
    }
    const [maxW, centerW, volW, rGap] = PLAYER_LAYOUTS[Math.min(PLAYER_LAYOUTS.length - 1, visibleExtra)];
    html.style.setProperty("--am-npb-max", maxW + "px");
    html.style.setProperty("--am-npb-center", centerW + "px");
    html.style.setProperty("--am-vol-w", volW + "px");
    html.style.setProperty("--am-npb-rgap", rGap + "px");
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(glassPrefs));
    } catch {}
  }
  applyGlassPrefs(glassPrefs);

  // ---------------------------------------------------------------------------
  // 1. Cover Rounding + View Flagging + Home Wash & Image Modal Tagging
  // ---------------------------------------------------------------------------
  let tagQueued = false;
  function tagCovers() {
    tagQueued = false;
    document.querySelectorAll(COVER_SELECTOR + ":not([data-am])").forEach((img) => {
      img.dataset.am = "1";
      // Local Vault styles its own covers cleanly; skip forced getComputedStyle walks inside it
      if (img.classList.contains("lv-cover-img") || img.closest(".lv-root")) return;
      for (let el = img, i = 0; el && i < 3; el = el.parentElement, i++) {
        const rad = getComputedStyle(el).borderRadius;
        if (COVER_RADII.has(rad)) el.classList.add("am-r12");
      }
    });
  }

  // Cleanly style Home's sticky filter-chips bar (All / Music / Audiobooks) and kill Spotify's dynamic green/olive wash
  function clearHomeTintBars() {
    if (document.documentElement.classList.contains("am-local-vault")) return;
    const mainView = document.getElementById("main-view");
    const main = mainView?.querySelector("main");
    if (!mainView || !main) return;

    const firstChip = main.querySelector('[data-encore-id="chip"]');
    const isHome = document.documentElement.classList.contains("am-home") || Boolean(main.querySelector('[data-testid="home-ads-container"]'));

    if (firstChip) {
      const chipVisible = firstChip.getBoundingClientRect().height > 12;
      let el = firstChip.parentElement;
      for (let depth = 0; el && el !== mainView && depth < 9; depth++, el = el.parentElement) {
        const cs = getComputedStyle(el);
        if (cs.position === "sticky") {
          const hasVisibleBar = chipVisible && el.getBoundingClientRect().height >= 28;
          el.classList.toggle("am-chips-sticky", hasVisibleBar);
          for (const child of el.children) {
            if (child.tagName === "DIV" && !child.contains(firstChip) && !child.classList.contains("am-clear-bg")) {
              child.classList.add("am-clear-bg");
            }
          }
        }
      }
    }

    // Geometric sweep on Home: catches ANY full-width dynamic colored/olive wash banner in the top 160px
    // of #main-view regardless of obfuscated class names, inline rgb(), or CSS variables!
    if (isHome) {
      const mvRect = mainView.getBoundingClientRect();
      mainView.querySelectorAll("div").forEach((d) => {
        if (
          d.classList.contains("am-clear-bg") ||
          d.classList.contains("am-chips-sticky") ||
          d.classList.contains("main-view-container") ||
          d.closest('[data-encore-id="chip"]') ||
          d.closest('[data-encore-id="card"]') ||
          d.querySelector("a, h1, h2, h3, img")
        ) {
          return;
        }
        const r = d.getBoundingClientRect();
        if (r.width < mvRect.width * 0.55 || r.height < 16 || r.height > 440) return;
        if (r.top > mvRect.top + 180) return;

        const cs = getComputedStyle(d);
        const hasBg = cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent";
        const hasGrad = cs.backgroundImage && cs.backgroundImage !== "none";
        const beforeCs = getComputedStyle(d, "::before");
        const afterCs = getComputedStyle(d, "::after");
        const hasPseudoBg =
          (beforeCs.backgroundColor && beforeCs.backgroundColor !== "rgba(0, 0, 0, 0)") ||
          (beforeCs.backgroundImage && beforeCs.backgroundImage !== "none") ||
          (afterCs.backgroundColor && afterCs.backgroundColor !== "rgba(0, 0, 0, 0)") ||
          (afterCs.backgroundImage && afterCs.backgroundImage !== "none");

        if (hasBg || hasGrad || hasPseudoBg) {
          d.classList.add("am-clear-bg");
        }
      });
    }
  }

  // Detect expanded Cover Art lightbox dialogs (like clicking an album cover) so we don't box them in a glass sheet
  function tagImageModals() {
    const dialogs = document.querySelectorAll('[role="dialog"], .GenericModal');
    if (!dialogs.length) return;
    dialogs.forEach((dlg) => {
      if (dlg.classList.contains("lv-modal") || dlg.closest(".lv-portal")) return;
      const shouldTag =
        !dlg.querySelector("input, textarea, select, form") &&
        (() => {
          const imgs = [...dlg.querySelectorAll("img")];
          if (!imgs.length) return false;
          const buttons = dlg.querySelectorAll("button");
          const textLen = (dlg.textContent || "").trim().length;
          const hasLargeCover = imgs.some((img) => {
            const r = img.getBoundingClientRect();
            const attrW = parseInt(img.getAttribute("width") || "0", 10);
            return r.width >= 240 || img.naturalWidth >= 240 || attrW >= 240;
          });
          return hasLargeCover || (buttons.length <= 2 && textLen < 80);
        })();

      if (dlg.classList.contains("am-image-modal") !== shouldTag) {
        dlg.classList.toggle("am-image-modal", shouldTag);
      }
    });
  }

  let currentCoverUri = "";
  function syncCover() {
    const item =
      window.Spicetify?.Player?.data?.item ||
      window.Spicetify?.Platform?.PlayerAPI?.getState?.()?.item;
    const meta = item?.metadata || {};
    const uri =
      meta.image_xlarge_url ||
      meta.image_large_url ||
      meta.image_url ||
      meta.image_small_url ||
      "";
    if (!uri || uri === currentCoverUri) return;
    currentCoverUri = uri;
    const url = uri.startsWith("spotify:image:")
      ? "https://i.scdn.co/image/" + uri.split(":").pop()
      : uri;
    document.documentElement.style.setProperty("--am-cover", `url("${url}")`);
    document.documentElement.classList.add("am-has-cover");
  }

  function flagViews() {
    const root = document.documentElement.classList;
    const cinema = document.querySelector('[style*="--cinema-mode-bg-color-from"]');
    const pathname = window.Spicetify?.Platform?.History?.location?.pathname || "";
    root.toggle(
      "am-lyrics",
      pathname === "/lyrics" || (Boolean(cinema) && !cinema.style.getPropertyValue("--cinema-mode-bg-image"))
    );
    if (cinema) queueViews();

    const hasCanvas = [
      ...document.querySelectorAll('#Desktop_PanelContainer_Id video, #Desktop_PanelContainer_Id img[alt=""]'),
    ].some((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 200 && (el.tagName === "VIDEO" || box.height > box.width);
    });
    root.toggle("am-canvas", hasCanvas);

    // Detect Artist page & extract the ARTIST's own hero banner photo (or artist avatar for
    // bannerless artists like Kanye West). Never check beforeNode.height since Spotify makes
    // .before-scroll-node height: 0 with an absolutely-positioned child!
    const mainView = document.getElementById("main-view");
    const artistMain = mainView?.querySelector("main") || null;
    const isArtistRoute = pathname.startsWith("/artist/") || Boolean(document.querySelector('[data-testid="artist-page"]'));
    let heroUrl = "";
    let hasBeforeBanner = false;
    if (isArtistRoute) {
      const beforeNode = document.querySelector(".before-scroll-node");
      if (beforeNode) {
        for (const el of beforeNode.querySelectorAll("*")) {
          const inlineBg = el.style?.backgroundImage || "";
          const compBg = getComputedStyle(el).backgroundImage || "";
          const match = (inlineBg + " " + compBg).match(
            /url\(\s*(?:"((?:https?:\/\/|data:image\/)[^"]+)"|'((?:https?:\/\/|data:image\/)[^']+)'|((?:https?:\/\/|data:image\/)[^)\s]+))\s*\)/i
          );
          const extracted = match && (match[1] || match[2] || match[3]);
          if (extracted) {
            heroUrl = extracted;
            hasBeforeBanner = true;
            break;
          }
          if (el.tagName === "IMG" && el.src && !el.src.includes("equaliser")) {
            heroUrl = el.src;
            hasBeforeBanner = true;
            break;
          }
        }
      }
      if (!heroUrl && artistMain) {
        const headerImg = artistMain.querySelector('[data-testid="entity-header"] img, img');
        if (headerImg?.src && !headerImg.src.includes("equaliser")) heroUrl = headerImg.src;
      }
    }
    const hasHeroBanner = Boolean(isArtistRoute && heroUrl && glassPrefs.aura);
    root.toggle("am-artist-has-banner", Boolean(isArtistRoute && hasBeforeBanner));
    root.toggle("am-hero-banner", hasHeroBanner);
    root.toggle("am-artist-immersive", hasHeroBanner);
    if (hasHeroBanner) {
      const cssVal = `url("${heroUrl.replace(/"/g, '\\"')}")`;
      if (document.documentElement.style.getPropertyValue("--am-artist-hero") !== cssVal) {
        document.documentElement.style.setProperty("--am-artist-hero", cssVal);
      }

      // Use #main-view main directly (Spotify 1.3.13 doesn't always use section[data-testid="artist-page"]!)
      if (artistMain && mainView) {
        const mvW = mainView.getBoundingClientRect().width || 800;
        artistMain.querySelectorAll("div:not(.am-clear-bg), span:not(.am-glass-pill)").forEach((d) => {
          const bg = getComputedStyle(d).backgroundColor || "";
          // Catch small solid-white pills (like Artist Pick "Posted By ...") so they don't go white-on-white
          const r = d.getBoundingClientRect();
          if (bg === "rgb(255, 255, 255)" && r.height > 14 && r.height <= 46 && r.width > 40 && r.width < 340 && !d.closest("button[data-testid='play-button']")) {
            d.classList.add("am-glass-pill");
            return;
          }
          if (
            d.tagName !== "DIV" ||
            d.classList.contains("am-clear-bg") ||
            d.closest("button") ||
            d.closest('[data-encore-id="card"]') ||
            d.closest('[data-encore-id="chip"]') ||
            d.closest('[data-testid="artist-about-card"]')
          ) {
            return;
          }
          if (r.width < mvW * 0.5 || r.height < 80) return;
          if (bg.startsWith("rgb(") || (bg.startsWith("rgba(") && parseFloat(bg.split(",")[3]) > 0.8)) {
            d.classList.add("am-clear-bg");
          }
        });

        // Measure the REAL gap between the artist header text (monthly listeners / h1)
        // and the Play/Pause + Following action row, and pull the content block up to a clean 24px gap!
        const h1 = artistMain.querySelector("h1");
        if (h1) {
          const h1Rect = h1.getBoundingClientRect();
          // Find action bar via testid OR by locating the big Play/Pause button below h1
          const actionAnchor =
            artistMain.querySelector('[data-testid="action-bar-row"] [data-testid="play-button"]') ||
            artistMain.querySelector('[data-testid="action-bar-row"]') ||
            [...artistMain.querySelectorAll("button")].find((b) => {
              const r = b.getBoundingClientRect();
              return r.top > h1Rect.bottom + 10 && r.width >= 44 && r.height >= 44;
            });

          if (actionAnchor && h1Rect.height > 10) {
            const actionTop = actionAnchor.getBoundingClientRect().top;

            // Find the lowest text line belonging to the header (e.g. "3.1M monthly listeners")
            let headerBlock = h1.parentElement;
            while (headerBlock && headerBlock.parentElement && headerBlock.parentElement !== artistMain && !headerBlock.parentElement.contains(actionAnchor)) {
              headerBlock = headerBlock.parentElement;
            }
            let textBottom = h1Rect.bottom;
            if (headerBlock) {
              headerBlock.querySelectorAll("h1, span, p, div").forEach((el) => {
                if (el.children.length === 0 && el.textContent?.trim()) {
                  const r = el.getBoundingClientRect();
                  if (r.height > 0 && r.bottom > textBottom && r.bottom < actionTop + 260) {
                    textBottom = r.bottom;
                  }
                }
              });
            }

            // Find the highest container holding actionAnchor (and Popular, Discography, etc.) without containing h1
            let contentBlock = actionAnchor.parentElement;
            while (contentBlock && contentBlock.parentElement && contentBlock.parentElement !== artistMain && !contentBlock.parentElement.contains(h1)) {
              contentBlock = contentBlock.parentElement;
            }

            if (contentBlock && !contentBlock.contains(h1)) {
              const prevLift = parseFloat(contentBlock.dataset.amLift || "0") || 0;
              const naturalGap = actionTop + prevLift - textBottom;
              const desiredGap = 24;
              const nextLift = naturalGap > desiredGap + 6 ? Math.min(260, Math.round(naturalGap - desiredGap)) : 0;
              if (Math.abs(nextLift - prevLift) > 3) {
                contentBlock.dataset.amLift = String(nextLift);
                if (nextLift > 0) {
                  contentBlock.style.setProperty("margin-top", `-${nextLift}px`, "important");
                } else {
                  contentBlock.style.removeProperty("margin-top");
                }
              }
            }
          }
        }
      }
    }

    clearHomeTintBars();
    tagImageModals();
  }

  function syncTopBar(bg) {
    const parent = bg.parentElement;
    if (!parent) return;
    const nextVal = document.documentElement.classList.contains("am-main-scrolled")
      ? "1"
      : (() => {
          const op = parseFloat(bg.style.opacity);
          return Number.isNaN(op) ? "0" : String(Math.min(1, op * 2.6));
        })();
    if (parent.style.getPropertyValue("--am-tb") !== nextVal) {
      parent.style.setProperty("--am-tb", nextVal);
    }
  }

  // Tail spacer calculation so every scroll column ends cleanly above the floating capsule
  const GAP = 26;
  const SCROLLERS =
    ".main-view-container__scroll-node > [data-overlayscrollbars-viewport], " +
    "#Desktop_LeftSidebar_Id [data-overlayscrollbars-viewport], " +
    "#Desktop_PanelContainer_Id [data-overlayscrollbars-viewport]";

  function alignEnd(scroller, retry) {
    if (
      scroller.clientHeight < 200 ||
      scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - scroller.clientHeight
    ) {
      return;
    }
    let box = scroller.firstElementChild;
    if (box?.classList.contains("main-view-container__scroll-node-child")) {
      box = box.lastElementChild;
      if (document.documentElement.classList.contains("am-lyrics")) {
        box = box?.lastElementChild?.children[1] || box;
      }
    }
    const last = box?.lastElementChild;
    if (!last) return;

    const contentEnd = last.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(last).marginBottom) || 0);
    const view = scroller.getBoundingClientRect();
    let end = 0;
    let faded = false;

    const walk = document.createTreeWalker(box, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 3) return n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        const r = n.getBoundingClientRect();
        if (!r.width && !r.height) return NodeFilter.FILTER_SKIP;
        return r.bottom < contentEnd - 400 && n.scrollHeight <= n.clientHeight + 1
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });

    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const el = n.nodeType === 3 ? n.parentElement : n;
      if (n.nodeType === 1 && !/^(IMG|svg|VIDEO)$/.test(n.tagName)) continue;
      let bottom = 0;
      if (n.nodeType === 3) {
        const range = document.createRange();
        range.selectNodeContents(n);
        bottom = range.getBoundingClientRect().bottom;
      } else if (n.getBoundingClientRect().height > 4) {
        bottom = n.getBoundingClientRect().bottom;
      }
      if (bottom <= end) continue;
      if (el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) {
        faded = true;
        continue;
      }
      end = bottom;
    }

    if (faded && !retry) setTimeout(() => alignEnd(scroller, true), 450);
    if (!end || Math.abs(contentEnd - end) > 320) return;

    const capsule = document.querySelector('[data-testid="now-playing-bar"] > div:not(.encore-bright-accent-set):not(div + div)');
    const covered = capsule ? Math.max(0, view.bottom - capsule.getBoundingClientRect().top) : 96;
    const style = getComputedStyle(box);
    const after =
      box.scrollHeight > box.clientHeight + 1
        ? 0
        : (parseFloat(style.paddingBottom) || 0) +
          (/flex|grid/.test(style.display) ? parseFloat(style.rowGap) || 0 : 0);
    const height = Math.round(Math.min(300, Math.max(0, GAP + covered - (contentEnd - end) - after))) + "px";
    if (scroller.style.getPropertyValue("--am-tail") !== height) {
      scroller.style.setProperty("--am-tail", height);
    }
  }

  let viewsQueued = 0;
  function queueViews() {
    if (!viewsQueued) {
      viewsQueued = setTimeout(() => {
        viewsQueued = 0;
        syncCover();
        flagViews();
        document.querySelectorAll(".main-topBar-background").forEach(syncTopBar);
        document.querySelectorAll(SCROLLERS).forEach((s) => alignEnd(s, false));
      }, 220);
    }
  }

  new MutationObserver((mutations) => {
    let needsCoverTag = false;
    let needsViewSync = false;
    for (const m of mutations) {
      const t = m.target;
      if (
        t?.id === "lv-nav-tooltip" ||
        t?.closest?.('[data-testid="playback-position"], [data-testid="playback-duration"], .lv-eq')
      ) {
        continue;
      }
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) {
          needsViewSync = true;
          if (n.tagName === "IMG" || n.querySelector?.("img")) needsCoverTag = true;
          break;
        }
      }
      if (!needsViewSync) {
        for (const n of m.removedNodes) {
          if (n.nodeType === 1) {
            needsViewSync = true;
            break;
          }
        }
      }
      if (needsCoverTag && needsViewSync) break;
    }
    if (needsCoverTag && !tagQueued) {
      tagQueued = true;
      requestAnimationFrame(tagCovers);
    }
    if (needsViewSync) queueViews();
  }).observe(document.body, { childList: true, subtree: true });

  // ONLY watch style attribute for topBar fade — NEVER watch class on document.body (causes sync mutation storms!)
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.target.classList?.contains("main-topBar-background")) syncTopBar(m.target);
    }
  }).observe(document.body, { attributes: true, attributeFilter: ["style"], subtree: true });

  document.addEventListener("load", (e) => {
    if (e.target?.tagName === "IMG" && e.target.closest?.('[role="dialog"], .GenericModal')) {
      queueViews();
    }
  }, true);

  let alignSet = new Set();
  const scrollHideTimers = new WeakMap();
  document.addEventListener(
    "scroll",
    (event) => {
      const target = event.target;
      const host = target?.closest?.("[data-overlayscrollbars]");
      if (host) {
        if (!host.classList.contains("am-scrolling")) host.classList.add("am-scrolling");
        const prev = scrollHideTimers.get(host);
        if (prev) clearTimeout(prev);
        scrollHideTimers.set(
          host,
          setTimeout(() => {
            host.classList.remove("am-scrolling");
            scrollHideTimers.delete(host);
          }, 900)
        );
      }
      if (target?.matches?.(SCROLLERS)) {
        if (!alignSet.size) {
          requestAnimationFrame(() => {
            alignSet.forEach((s) => alignEnd(s, false));
            alignSet = new Set();
          });
        }
        alignSet.add(target);
      }
      if (target?.matches?.(".main-view-container__scroll-node > [data-overlayscrollbars-viewport]")) {
        const st = target.scrollTop;
        const scrolled = st > 160;
        document.documentElement.classList.toggle("am-main-scrolled", scrolled);
        const topBar = document.querySelector("#main-view .main-topBar-container");
        if (topBar) {
          topBar.style.setProperty("--am-tb", scrolled ? "1" : String(Math.max(0, Math.min(1, (st - 100) / 80))));
        }
      }
      if (target?.matches?.("#Desktop_PanelContainer_Id [data-overlayscrollbars-viewport]")) {
        document.documentElement.classList.toggle("am-panel-scrolled", target.scrollTop > 0);
      }
    },
    { capture: true, passive: true }
  );

  (function bindPlayer() {
    if (!window.Spicetify?.Player?.addEventListener) return setTimeout(bindPlayer, 400);
    Spicetify.Player.addEventListener("songchange", syncCover);
    syncCover();
  })();

  (function waitForHistory() {
    const history = window.Spicetify?.Platform?.History;
    if (!history) return setTimeout(waitForHistory, 300);
    const onRoute = (loc) => {
      const root = document.documentElement.classList;
      root.toggle("am-home", loc.pathname === "/");
      root.toggle("am-search", loc.pathname.startsWith("/search"));
      root.toggle("am-feed", loc.pathname === "/content-feed");
      root.toggle("am-local-vault", loc.pathname.startsWith("/local-vault"));
      flagViews();
    };
    history.listen((loc) => {
      document.documentElement.classList.remove("am-main-scrolled");
      document.querySelector("#main-view .main-topBar-container")?.style.setProperty("--am-tb", "0");
      onRoute(loc);
      document
        .querySelector(".main-view-container__scroll-node > [data-overlayscrollbars-viewport]")
        ?.style.removeProperty("--am-tail");
      queueViews();
    });
    onRoute(history.location);
  })();

  // ---------------------------------------------------------------------------
  // 2. Interactive Liquid Glass Specular Pointer Tracking (GPU-light, rAF)
  // ---------------------------------------------------------------------------
  const SPECULAR_TARGETS =
    '[data-testid="now-playing-bar"] > div:not(.encore-bright-accent-set):not(div + div), ' +
    "#global-nav-bar .am-history, #global-nav-bar .am-actions, #am-accent-picker";

  let ptrFrame = 0;
  let lastPtrEvent = null;
  document.addEventListener(
    "pointermove",
    (e) => {
      lastPtrEvent = e;
      if (ptrFrame) return;
      ptrFrame = requestAnimationFrame(() => {
        ptrFrame = 0;
        const ev = lastPtrEvent;
        if (!ev) return;
        const target = ev.target?.closest?.(SPECULAR_TARGETS);
        if (!target) return;
        const rect = target.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const x = (((ev.clientX - rect.left) / rect.width) * 100).toFixed(1) + "%";
        const y = (((ev.clientY - rect.top) / rect.height) * 100).toFixed(1) + "%";
        target.style.setProperty("--am-mx", x);
        target.style.setProperty("--am-my", y);
      });
    },
    { passive: true }
  );

  // Glass preferences are initialized near the top of the file before flagViews() runs.

  // ---------------------------------------------------------------------------
  // 4. Scheme, Accent & Liquid Glass Control Center Popover
  // ---------------------------------------------------------------------------
  const DARK = {
    text: "FFFFFF",
    subtext: "A6A6AC",
    main: "1F2022",
    "main-elevated": "28292D",
    highlight: "323338",
    "highlight-elevated": "3E3F46",
    sidebar: "252629",
    player: "28292D",
    card: "26272B",
    shadow: "000000",
    "selected-row": "FFFFFF",
    "button-disabled": "54545A",
    "tab-active": "323338",
    notification: "323338",
    "notification-error": "FF453A",
    misc: "54545A",
  };

  const LIGHT = {
    text: "111114",
    subtext: "636369",
    main: "F7F7FA",
    "main-elevated": "FFFFFF",
    highlight: "E6E6EC",
    "highlight-elevated": "D8D8E0",
    sidebar: "F2F2F7",
    player: "FFFFFF",
    card: "FFFFFF",
    shadow: "8E8E93",
    "selected-row": "111114",
    "button-disabled": "C7C7CC",
    "tab-active": "E5E5EA",
    notification: "E5E5EA",
    "notification-error": "FF3B30",
    misc: "C7C7CC",
  };

  const ACCENTS = {
    Red: ["FA2D48", "FF4F68", "FA2D48", "E0203E"],
    Pink: ["FF375F", "FF6482", "FF2D55", "E0204A"],
    Orange: ["FF9F0A", "FFB340", "FF9500", "E08600", "111114"],
    Blue: ["0A84FF", "409CFF", "007AFF", "0062CC"],
    Indigo: ["5E5CE6", "7D7AFF", "5856D6", "4240B8"],
    Purple: ["BF5AF2", "DA8FFF", "AF52DE", "9640C4"],
    Teal: ["40C8E0", "64D2FF", "00A3C4", "0084A0", "111114"],
    Green: ["30D158", "5DE07F", "34C759", "28A745", "111114"],
  };

  const SCHEME_KEY = "am-pro-scheme";
  const VERSION = "2.3.0";
  const SUN =
    '<svg role="img" height="16" width="16" viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="8" r="3"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3.1 3.1l1.4 1.4M11.5 11.5l1.4 1.4M3.1 12.9l1.4-1.4M11.5 4.5l1.4-1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/></svg>';
  const MOON =
    '<svg role="img" height="16" width="16" viewBox="0 0 16 16" fill="currentColor"><path d="M6.2 1.5A6.5 6.5 0 1 0 14.5 9.8 5.2 5.2 0 0 1 6.2 1.5z"/></svg>';
  const DOT =
    '<svg role="img" height="16" width="16" viewBox="0 0 16 16"><defs><radialGradient id="am-drop-light" cx="32%" cy="26%" r="64%"><stop offset="0" stop-color="#fff" stop-opacity=".72"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></radialGradient></defs><circle cx="8" cy="8" r="7" style="fill:var(--spice-button)"/><circle cx="8" cy="8" r="7" fill="url(#am-drop-light)"/><circle cx="8" cy="8" r="6.6" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width=".75"/></svg>';

  const root = document.documentElement;
  const readHex = (k) => getComputedStyle(root).getPropertyValue("--spice-" + k).trim().replace("#", "").toUpperCase();

  function isHexLight(hex) {
    if (!hex || hex.length !== 6) return false;
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 140;
  }

  let base = null;
  let baseAccent = "Red";
  let mode = "Dark";
  let accent = "Red";
  let sig = "";
  let accentsByMode = {};

  function buildPalette(target, accName) {
    const a = ACCENTS[accName] || ACCENTS.Red;
    const idx = target === "Dark" ? 0 : 2;
    return {
      ...(target === "Dark" ? DARK : LIGHT),
      button: a[idx],
      "button-active": a[idx + 1],
      "on-accent": a[4] || "FFFFFF",
    };
  }

  function applyScheme(target, accName) {
    mode = target;
    accent = accName;
    accentsByMode[target] = accName;
    root.dataset.amMode = target === "Light" ? "light" : "dark";

    const p = buildPalette(target, accName);
    for (const k of Object.keys(p)) {
      root.style.setProperty("--spice-" + k, "#" + p[k].toLowerCase());
      root.style.setProperty(
        "--spice-rgb-" + k,
        [0, 2, 4].map((n) => parseInt(p[k].slice(n, n + 2), 16)).join(",")
      );
    }
    try {
      localStorage.setItem(SCHEME_KEY, JSON.stringify({ sig, mode: target, accent: accName, accents: accentsByMode }));
    } catch {}
  }

  function initScheme() {
    for (const k of Object.keys(buildPalette("Dark", "Red"))) {
      root.style.removeProperty("--spice-" + k);
      root.style.removeProperty("--spice-rgb-" + k);
    }
    const main = readHex("main");
    const btn = readHex("button");
    if (!main || !btn) return setTimeout(initScheme, 250);

    base = isHexLight(main) ? "Light" : "Dark";
    root.dataset.amMode = base === "Light" ? "light" : "dark";
    baseAccent = Object.keys(ACCENTS).find((n) => ACCENTS[n][base === "Dark" ? 0 : 2] === btn) || "Red";
    sig = main + btn;
    mode = base;
    accent = baseAccent;
    accentsByMode = { [base]: baseAccent };

    try {
      const saved = JSON.parse(localStorage.getItem(SCHEME_KEY) || "null");
      if (saved && saved.sig === sig && (saved.mode === "Dark" || saved.mode === "Light")) {
        accentsByMode = {};
        for (const m of ["Dark", "Light"]) {
          if (ACCENTS[saved.accents?.[m]]) accentsByMode[m] = saved.accents[m];
        }
        applyScheme(saved.mode, ACCENTS[saved.accent] ? saved.accent : baseAccent);
      }
    } catch {}

    closePicker();
    placeButtons();
  }

  new MutationObserver((mutations) => {
    if (mutations.some((m) => [...m.addedNodes].some((n) => n.matches?.("style.marketplaceScheme")))) {
      initScheme();
    }
  }).observe(document.body, { childList: true });

  const LEFT_SEL = "#global-nav-bar > div:first-of-type > div > div:not(:empty):not(.custom-navlinks-scrollable_container)";
  const RIGHT_SEL = "#global-nav-bar > div:last-of-type > div:first-child > div:first-child";

  function tagOnly(cls, box) {
    document.querySelectorAll("#global-nav-bar ." + cls).forEach((b) => {
      if (b !== box) b.classList.remove(cls);
    });
    box?.classList.add(cls);
  }

  function isWindowsMenuButton(btn) {
    if (!btn) return false;
    const label = (btn.getAttribute("aria-label") || btn.title || "").trim().toLowerCase();
    const tid = (btn.getAttribute("data-testid") || "").toLowerCase();
    return (
      tid.includes("menu") ||
      btn.getAttribute("aria-haspopup") === "menu" ||
      label === "menu" ||
      label === "more" ||
      label === "main menu"
    );
  }

  function tagHistory() {
    const box =
      document.querySelector("#global-nav-bar .main-globalNav-historyButtons") ||
      [...document.querySelectorAll(LEFT_SEL)].find((el) => {
        if (el.querySelector('form, input, [data-testid="user-widget-link"]')) return false;
        const directBtns = [...el.querySelectorAll(":scope > button")].filter(
          (b) => b.id !== "am-scheme-switch" && !isWindowsMenuButton(b)
        );
        if (directBtns.length < 2) return false;
        const hasNavBtn = directBtns.some((b) => {
          const lbl = (b.getAttribute("aria-label") || "").toLowerCase();
          const tid = (b.getAttribute("data-testid") || "").toLowerCase();
          return tid.includes("back") || tid.includes("forward") || lbl.includes("back") || lbl.includes("forward");
        });
        return hasNavBtn || directBtns.length === 2;
      });
    tagOnly("am-history", box);
    return box;
  }

  function findActions() {
    const avatar = document.querySelector('#global-nav-bar [data-testid="user-widget-link"]');
    for (let el = avatar; el && el.id !== "global-nav-bar"; el = el.parentElement) {
      for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.tagName === "DIV" && s.querySelector(":scope > button")) return s;
      }
    }
    return avatar ? null : document.querySelector(RIGHT_SEL);
  }

  function tagActions() {
    const box = findActions();
    tagOnly("am-actions", box);
    const holders = [];
    const avatar = document.querySelector('#global-nav-bar [data-testid="user-widget-link"]');
    for (let el = avatar?.parentElement; box && el && el.id !== "global-nav-bar"; el = el.parentElement) {
      if (el.contains(box)) holders.push(el);
    }
    document.querySelectorAll("#global-nav-bar .am-avatar-box").forEach((b) => {
      if (!holders.includes(b)) b.classList.remove("am-avatar-box");
    });
    holders.forEach((el) => el.classList.add("am-avatar-box"));
    return box;
  }

  let switcher, switchTip, dot, dotTip;
  function makeButton(id, onclick) {
    const b = document.createElement("button");
    b.id = id;
    b.style.setProperty("-webkit-app-region", "no-drag");
    b.onclick = onclick;
    return [b, window.Spicetify?.Tippy?.(b, { content: "", ...Spicetify.TippyProps })];
  }

  function dress(b, tip, like, label, icon, tipText = label) {
    b.className = like.className;
    b.setAttribute("aria-label", label);
    if (tip) tip.setContent(tipText);
    else b.title = tipText;
    const wrap = like.firstElementChild?.tagName === "SPAN" ? like.firstElementChild.className : "";
    b.innerHTML = wrap ? `<span aria-hidden="true" class="${wrap}">${icon}</span>` : icon;
  }

  function placeButtons() {
    const right = tagActions();
    const left = tagHistory();
    const arrow = left?.querySelector(":scope > button");
    if (arrow) {
      if (!switcher) {
        [switcher, switchTip] = makeButton("am-scheme-switch", () => {
          const to = mode === "Dark" ? "Light" : "Dark";
          applyScheme(to, accentsByMode[to] || accent);
          placeButtons();
        });
      }
      dress(switcher, switchTip, arrow, mode === "Dark" ? "Switch to Light Glass" : "Switch to Dark Glass", mode === "Dark" ? SUN : MOON);
      if (switcher.parentElement !== left) left.append(switcher);
    }

    const bell = right?.querySelector(":scope > button:not(#am-accent-switch)");
    if (bell) {
      if (!dot) {
        [dot, dotTip] = makeButton("am-accent-switch", (e) => {
          e.stopPropagation();
          picker ? closePicker() : openPicker();
        });
      }
      dress(dot, dotTip, bell, "Liquid Glass Appearance", DOT, "Liquid Glass · v" + VERSION);
      dot.setAttribute("aria-haspopup", "true");
      dot.setAttribute("aria-expanded", picker ? "true" : "false");
      if (dot.parentElement !== right || right.firstElementChild !== dot) right.prepend(dot);
    }
  }

  let picker = null;
  let tips = [];

  function openPicker() {
    closePicker();
    dotTip?.hide?.();
    picker = document.createElement("div");
    picker.id = "am-accent-picker";
    picker.style.setProperty("-webkit-app-region", "no-drag");

    const header = document.createElement("div");
    header.className = "am-picker-header";
    header.innerHTML = `<span>Liquid Glass</span><span class="am-picker-ver">v${VERSION}</span>`;
    picker.append(header);

    const swatchRow = document.createElement("div");
    swatchRow.className = "am-swatch-row";
    swatchRow.setAttribute("role", "radiogroup");
    swatchRow.setAttribute("aria-label", "Accent colour");
    for (const name of Object.keys(ACCENTS)) {
      const b = document.createElement("button");
      b.className = "am-swatch-btn";
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(name === accent));
      b.setAttribute("aria-label", name);
      const tip = window.Spicetify?.Tippy?.(b, { content: name, ...Spicetify.TippyProps, placement: "bottom", trigger: "mouseenter" });
      if (tip) tips.push(tip);
      else b.title = name;
      b.style.setProperty("--am-swatch", "#" + ACCENTS[name][mode === "Dark" ? 0 : 2]);
      b.onclick = (e) => {
        e.stopPropagation();
        applyScheme(mode, name);
        placeButtons();
        swatchRow.querySelectorAll("button").forEach((btn) => {
          btn.setAttribute("aria-checked", String(btn.getAttribute("aria-label") === name));
        });
      };
      swatchRow.append(b);
    }
    picker.append(swatchRow);

    const clarityRow = document.createElement("div");
    clarityRow.className = "am-picker-segment";
    for (const opt of [
      { id: "liquid", label: "Liquid" },
      { id: "frosted", label: "Frosted" },
      { id: "clear", label: "Clear" },
    ]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "am-seg-btn" + (glassPrefs.clarity === opt.id ? " active" : "");
      btn.textContent = opt.label;
      btn.onclick = (e) => {
        e.stopPropagation();
        applyGlassPrefs({ clarity: opt.id });
        clarityRow.querySelectorAll(".am-seg-btn").forEach((x) => x.classList.remove("active"));
        btn.classList.add("active");
      };
      clarityRow.append(btn);
    }
    picker.append(clarityRow);

    const auraBtn = document.createElement("button");
    auraBtn.type = "button";
    auraBtn.className = "am-picker-toggle" + (glassPrefs.aura ? " active" : "");
    auraBtn.setAttribute("role", "switch");
    auraBtn.setAttribute("aria-checked", String(glassPrefs.aura));
    auraBtn.innerHTML = `<span>Artist Hero Gradient</span><span class="am-switch-pill"><span></span></span>`;
    auraBtn.onclick = (e) => {
      e.stopPropagation();
      const nextAura = !glassPrefs.aura;
      applyGlassPrefs({ aura: nextAura });
      auraBtn.classList.toggle("active", nextAura);
      auraBtn.setAttribute("aria-checked", String(nextAura));
      flagViews();
    };
    picker.append(auraBtn);

    const btnSectionLabel = document.createElement("div");
    btnSectionLabel.className = "am-picker-section-label";
    btnSectionLabel.textContent = "Player Buttons";
    picker.append(btnSectionLabel);

    const btnGroup = document.createElement("div");
    btnGroup.className = "am-picker-group";
    for (const item of PLAYER_BUTTON_ITEMS) {
      const enabled = Boolean(glassPrefs.playerButtons[item.key]);
      const row = document.createElement("button");
      row.type = "button";
      row.className = "am-picker-toggle" + (enabled ? " active" : "");
      row.setAttribute("role", "switch");
      row.setAttribute("aria-checked", String(enabled));
      row.dataset.amPlayerBtn = item.key;
      row.innerHTML = `<span>${item.label}</span><span class="am-switch-pill"><span></span></span>`;
      row.onclick = (e) => {
        e.stopPropagation();
        const nextVal = !glassPrefs.playerButtons[item.key];
        applyGlassPrefs({ playerButtons: { [item.key]: nextVal } });
        row.classList.toggle("active", nextVal);
        row.setAttribute("aria-checked", String(nextVal));
      };
      btnGroup.append(row);
    }

    const hoverVolRow = document.createElement("button");
    hoverVolRow.type = "button";
    hoverVolRow.className = "am-picker-toggle" + (glassPrefs.hoverVolume ? " active" : "");
    hoverVolRow.setAttribute("role", "switch");
    hoverVolRow.setAttribute("aria-checked", String(glassPrefs.hoverVolume));
    hoverVolRow.innerHTML = `<span>Hover Volume</span><span class="am-switch-pill"><span></span></span>`;
    hoverVolRow.onclick = (e) => {
      e.stopPropagation();
      const nextVal = !glassPrefs.hoverVolume;
      applyGlassPrefs({ hoverVolume: nextVal });
      hoverVolRow.classList.toggle("active", nextVal);
      hoverVolRow.setAttribute("aria-checked", String(nextVal));
    };
    btnGroup.append(hoverVolRow);

    picker.append(btnGroup);

    document.body.append(picker);
    const r = dot.getBoundingClientRect();
    const w = picker.offsetWidth;
    picker.style.left = Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2)) + "px";
    picker.style.top = r.bottom + 12 + "px";
    dot.setAttribute("aria-expanded", "true");
  }

  function closePicker() {
    if (!picker) return;
    for (const t of tips) t.destroy?.();
    tips = [];
    picker.remove();
    picker = null;
    dot?.setAttribute("aria-expanded", "false");
  }

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (picker && !picker.contains(e.target) && !dot?.contains(e.target)) closePicker();
    },
    true
  );
  document.addEventListener(
    "keydown",
    (e) => {
      if (picker && e.key === "Escape") {
        closePicker();
        dot?.focus();
      }
    },
    true
  );
  addEventListener("resize", closePicker);
  addEventListener("blur", closePicker);

  let placing = false;
  new MutationObserver(() => {
    const lost = !switcher?.isConnected || !dot?.isConnected;
    const untagged = !document.querySelector("#global-nav-bar .am-actions") || !document.querySelector("#global-nav-bar .am-history");
    if ((lost || untagged) && !placing) {
      placing = true;
      setTimeout(() => {
        placing = false;
        placeButtons();
      }, 60);
    }
  }).observe(document.body, { childList: true, subtree: true });

  tagCovers();
  queueViews();
  initScheme();
})();
