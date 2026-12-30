/* Local Vault — Native Spotify + Apple Music Liquid Glass Pro Custom App
 * - Drop/paste YouTube, SoundCloud, Bandcamp, or playlist URLs -> inspect best format & choose output
 * - Native Spotify playback (context + live now-playing equalizer), right-click & ... menus with Add to Playlist
 * - Custom Liquid Glass sorting + clickable column headers + searchable Artist/Album comboboxes
 * - Hybrid AI (Groq / OpenRouter / Gemini / local Ollama) + MusicBrainz + iTunes metadata cleanup & Artist Merge
 */

(function () {
  const API_BASE = "http://127.0.0.1:48721";

  function getReact() {
    return Spicetify.React;
  }

  function Portal({ children }) {
    const React = getReact();
    const h = React.createElement;
    if (!children) return null;
    if (Spicetify.ReactDOM?.createPortal) {
      return Spicetify.ReactDOM.createPortal(h("div", { className: "lv-portal" }, children), document.body);
    }
    return children;
  }

  function plural(n, singular, pluralWord) {
    const count = Number(n) || 0;
    return `${count} ${count === 1 ? singular : pluralWord || singular + "s"}`;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    return `${mins}:${String(rem).padStart(2, "0")}`;
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let val = n;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function normKey(str) {
    return String(str || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .trim();
  }

  function stripExt(filename) {
    return String(filename || "").replace(/\.[^.]+$/, "");
  }

  async function api(path, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function notify(msg, isError = false) {
    try {
      Spicetify.showNotification(msg, isError, 3200);
    } catch {
      console.log("[LocalVault]", msg);
    }
  }

  // ---------------------------------------------------------------------------
  // Spotify LocalFilesAPI + Cloud Imported Library (LibraryUserCustomization)
  // ---------------------------------------------------------------------------
  const SPOTIFY_IMPORTED_URI = "spotify:playlist:37i9dQZEVXhds8kU6ckEgw";

  function parseLocalUriParts(uri) {
    if (!uri || !uri.startsWith("spotify:local:")) return null;
    const parts = uri.slice("spotify:local:".length).split(":");
    if (parts.length < 4) return null;
    const dec = (s) => {
      try {
        return decodeURIComponent(String(s || "").replace(/\+/g, " "));
      } catch {
        return String(s || "");
      }
    };
    return {
      artist: dec(parts[0]),
      album: dec(parts[1]),
      title: dec(parts[2]),
      durationSec: Number(parts[3]) || 0,
    };
  }

  function normalizeSpotifyTrackEntry(it, source, index = null) {
    if (!it?.uri) return null;
    const localFileUri = it.formatListAttributes?.local_file_uri || (it.uri.startsWith("spotify:local:") ? it.uri : "");
    const episodeUri = it.formatListAttributes?.episode_uri || (it.uri.startsWith("spotify:episode:") ? it.uri : "");
    const parsed = parseLocalUriParts(localFileUri || it.uri);
    const name = it.name || parsed?.title || "";
    const artist =
      (it.artists && it.artists.map((a) => a?.name).filter(Boolean).join(", ")) ||
      parsed?.artist ||
      "";
    const firstArtist = (it.artists && it.artists[0]?.name) || parsed?.artist || "";
    const album = it.album?.name || parsed?.album || "";
    const durMs = it.duration?.milliseconds ?? 0;
    const durationSec = durMs ? durMs / 1000 : parsed?.durationSec || 0;
    const isCloudImport =
      source === "imported" ||
      (source === "synced" && Boolean(episodeUri || it.uri.startsWith("spotify:episode:")));
    return {
      uri: it.uri,
      uid: it.uid || "",
      metadata: it.metadata || null,
      source, // "local" (LocalFilesAPI) | "imported" (LibraryUserCustomization cloud list) | "synced" (spotify:local-files)
      isCloudImport,
      index,
      localFileUri,
      episodeUri,
      name,
      artist,
      firstArtist,
      album,
      durationSec,
      normTitle: normKey(name),
      normArtist: normKey(artist),
      normFirstArtist: normKey(firstArtist),
      normAlbum: normKey(album),
    };
  }

  async function loadSpotifyLocalIndex() {
    const items = [];
    const seenKeys = new Set();

    const fetchLocal = async () => {
      try {
        const lfa = Spicetify.Platform?.LocalFilesAPI;
        if (lfa && typeof lfa.getTracks === "function") {
          const res = await lfa.getTracks();
          return Array.isArray(res) ? res : res?.items || [];
        }
      } catch (err) {
        console.warn("[LocalVault] LocalFilesAPI unavailable:", err);
      }
      return [];
    };

    const fetchImported = async () => {
      // Exact Spotify 1.3.14 LibraryUserCustomization imported library URI
      try {
        const lpApi =
          Spicetify.Platform?.ListPlatformAPI ||
          Spicetify.Platform?.Registry?.resolveNoThrow?.(Symbol.for("ListPlatformAPI"));
        if (lpApi && typeof lpApi.getListContents === "function") {
          const res = await lpApi.getListContents(SPOTIFY_IMPORTED_URI, { offset: 0, limit: 1000 });
          const arr = Array.isArray(res) ? res : res?.data || res?.items || [];
          if (arr.length > 0) return arr;
        }
      } catch {}
      try {
        const plApi = Spicetify.Platform?.PlaylistAPI;
        if (plApi && typeof plApi.getContents === "function") {
          const res = await plApi.getContents(SPOTIFY_IMPORTED_URI, { offset: 0, limit: 1000 });
          return Array.isArray(res) ? res : res?.items || [];
        }
      } catch (err) {
        console.warn("[LocalVault] Imported library query unavailable:", err);
      }
      return [];
    };

    const fetchSynced = async () => {
      try {
        const plApi = Spicetify.Platform?.PlaylistAPI;
        if (plApi && typeof plApi.getContents === "function") {
          const res = await plApi.getContents("spotify:local-files", { offset: 0, limit: 1000 });
          return Array.isArray(res) ? res : res?.items || [];
        }
      } catch (err) {
        console.warn("[LocalVault] PlaylistAPI(spotify:local-files) unavailable:", err);
      }
      return [];
    };

    // Fetch device-local, cloud-imported (LUC), and local-files playlist indexes in parallel
    const [rawLocal, rawImported, rawSynced] = await Promise.all([fetchLocal(), fetchImported(), fetchSynced()]);

    for (let i = 0; i < rawLocal.length; i++) {
      const entry = normalizeSpotifyTrackEntry(rawLocal[i], "local", i);
      if (!entry) continue;
      const k = `local::${entry.uri}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        items.push(entry);
      }
    }

    for (let i = 0; i < rawImported.length; i++) {
      const entry = normalizeSpotifyTrackEntry(rawImported[i], "imported", i);
      if (!entry) continue;
      const k = `imported::${entry.uri}::${entry.localFileUri}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        items.push(entry);
      }
    }

    for (let i = 0; i < rawSynced.length; i++) {
      const entry = normalizeSpotifyTrackEntry(rawSynced[i], "synced", i);
      if (!entry) continue;
      const k = `synced::${entry.uri}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        items.push(entry);
      }
    }

    return items;
  }

  function buildSpotifyIndex(items) {
    const list = Array.isArray(items) ? items : [];
    const byTitle = new Map();
    const importedByLocalUri = new Map();
    for (const sp of list) {
      if (!sp) continue;
      if (sp.isCloudImport && sp.localFileUri && !importedByLocalUri.has(sp.localFileUri)) {
        importedByLocalUri.set(sp.localFileUri, sp);
      }
      if (!sp.normTitle) continue;
      let bucket = byTitle.get(sp.normTitle);
      if (!bucket) {
        bucket = [];
        byTitle.set(sp.normTitle, bucket);
      }
      bucket.push(sp);
    }
    return { items: list, byTitle, importedByLocalUri };
  }

  function resolveSpotifyItem(track, spotifyIndexOrItems) {
    if (!track || !spotifyIndexOrItems) return null;
    const isIndex = !Array.isArray(spotifyIndexOrItems) && spotifyIndexOrItems.byTitle instanceof Map;
    const allItems = isIndex ? spotifyIndexOrItems.items : spotifyIndexOrItems;
    const importedByLocalUri = isIndex ? spotifyIndexOrItems.importedByLocalUri : null;
    if (!allItems?.length) return null;

    const tTitle = normKey(track.title);
    const tStem = normKey(stripExt(track.filename));
    if (!tTitle && !tStem) return null;

    let candidates;
    if (isIndex) {
      const b1 = tTitle ? spotifyIndexOrItems.byTitle.get(tTitle) : null;
      const b2 = tStem && tStem !== tTitle ? spotifyIndexOrItems.byTitle.get(tStem) : null;
      if (!b1 && !b2) return null;
      candidates = b1 && b2 ? [...b1, ...b2] : b1 || b2;
    } else {
      candidates = allItems;
    }

    const tArtist = normKey(track.artist === "Unknown Artist" ? "" : track.artist);
    const tPrimary = normKey(track.primary_artist === "Unknown Artist" ? "" : track.primary_artist);
    const tAlbum = normKey(track.album === "Unknown Album" ? "" : track.album);
    const tDur = Number(track.duration) || 0;

    let bestLocal = null;
    let bestLocalScore = 0;
    let bestImported = null;
    let bestImportedScore = 0;
    let bestSynced = null;
    let bestSyncedScore = 0;

    for (const sp of candidates) {
      const durOk = tDur <= 0 || sp.durationSec <= 0 || Math.abs(tDur - sp.durationSec) <= 2.5;
      const titleExact = Boolean(tTitle && sp.normTitle && sp.normTitle === tTitle);
      const stemExact = Boolean(tStem && sp.normTitle && sp.normTitle === tStem);
      if (!titleExact && !stemExact) continue;

      const artistMatch =
        Boolean(tArtist && (sp.normArtist === tArtist || sp.normFirstArtist === tArtist)) ||
        Boolean(tPrimary && (sp.normArtist === tPrimary || sp.normFirstArtist === tPrimary));
      const bothUnknownArtist = !tArtist && !sp.normArtist;
      const albumMatch = Boolean(tAlbum && sp.normAlbum && sp.normAlbum === tAlbum);

      let score = 0;
      if (titleExact && artistMatch && albumMatch && durOk) score = 100;
      else if (titleExact && artistMatch && durOk) score = 92;
      else if (titleExact && bothUnknownArtist && durOk) score = 88;
      else if (titleExact && albumMatch && durOk) score = 84;
      else if (titleExact && durOk) score = 78;
      else if (stemExact && durOk) score = 74;
      else if (titleExact && artistMatch) score = 62;
      else if (titleExact && bothUnknownArtist) score = 55;

      if (sp.source === "local" && score > bestLocalScore) {
        bestLocalScore = score;
        bestLocal = sp;
      } else if (sp.isCloudImport && score > bestImportedScore) {
        bestImportedScore = score;
        bestImported = sp;
      } else if (sp.source === "synced" && score > bestSyncedScore) {
        bestSyncedScore = score;
        bestSynced = sp;
      }
    }

    // Direct exact local_file_uri link takes precedence for Imported detection (matches Spotify's dwp-luc.js)
    const exactImported =
      bestLocal && importedByLocalUri ? importedByLocalUri.get(bestLocal.uri) || null : null;
    const matchedImported = exactImported || (bestImportedScore >= 70 ? bestImported : null);

    if (bestLocalScore >= 55 && bestLocal) {
      return {
        ...bestLocal,
        altSynced: matchedImported || (bestSyncedScore >= 55 ? bestSynced : null),
        importedItem: matchedImported,
        isImported: Boolean(matchedImported),
      };
    }
    if (matchedImported) {
      return {
        ...matchedImported,
        altLocal: null,
        altSynced: bestSyncedScore >= 55 ? bestSynced : null,
        importedItem: matchedImported,
        isImported: true,
      };
    }
    if (bestSyncedScore >= 55 && bestSynced) {
      return { ...bestSynced, altLocal: null, importedItem: null, isImported: false };
    }
    return null;
  }

  // Locate Spotify's live Redux store via React Fiber (hash- and module-ID-independent)
  function getSpotifyReduxStore() {
    const startNodes = [
      document.querySelector(".lv-root"),
      document.getElementById("main-view"),
      document.getElementById("main"),
    ].filter(Boolean);

    for (const node of startNodes) {
      const fiberKey = Object.keys(node).find(
        (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactContainer$")
      );
      if (!fiberKey) continue;
      let f = node[fiberKey];
      // Walk up from .lv-root / #main-view to the root Provider
      let hops = 0;
      while (f && hops < 120) {
        const candidates = [f.memoizedProps?.store, f.memoizedProps?.value?.store];
        for (const st of candidates) {
          if (st && typeof st.dispatch === "function" && typeof st.getState === "function") {
            try {
              if (st.getState()?.ui?.libraryUserCustomizationModal !== undefined) {
                return st;
              }
            } catch {}
          }
        }
        f = f.return;
        hops++;
      }
      // If starting from #main container root, also scan top ~40 child fibers
      let rootF = node[fiberKey]?._internalRoot?.current || node[fiberKey];
      const queue = rootF ? [rootF] : [];
      let visited = 0;
      while (queue.length && visited < 60) {
        const cur = queue.shift();
        visited++;
        const candidates = [cur.memoizedProps?.store, cur.memoizedProps?.value?.store];
        for (const st of candidates) {
          if (st && typeof st.dispatch === "function" && typeof st.getState === "function") {
            try {
              if (st.getState()?.ui?.libraryUserCustomizationModal !== undefined) {
                return st;
              }
            } catch {}
          }
        }
        if (cur.child) queue.push(cur.child);
        if (cur.sibling) queue.push(cur.sibling);
      }
    }
    return null;
  }

  function getSpotifyLucApi() {
    try {
      return (
        Spicetify.Platform?.Registry?.resolveNoThrow?.(Symbol.for("LibraryUserCustomizationAPI")) ||
        Spicetify.Platform?.LibraryUserCustomizationAPI ||
        null
      );
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Local Vault <-> Spotify History Sub-Route Sync (native < and > Back/Forward)
  // ---------------------------------------------------------------------------
  const IMPORT_REDIRECT_PATHS = new Set([
    "/playlist/37i9dQZEVXhds8kU6ckEgw",
    "/collection/local-files",
  ]);

  function parseLocalVaultRoute(location) {
    const rawPath = (location?.pathname || "/local-vault").replace(/\/+$/, "") || "/local-vault";
    if (!rawPath.startsWith("/local-vault")) return null;
    const sub = rawPath.slice("/local-vault".length).replace(/^\/+/, "");
    const parts = sub
      ? sub.split("/").map((p) => {
          try {
            return decodeURIComponent(p);
          } catch {
            return p;
          }
        })
      : [];
    const params = new URLSearchParams(location?.search || "");
    const filter = params.get("filter") || "all";
    const head = (parts[0] || "").toLowerCase();

    if (!head || head === "tracks") {
      return { tab: "tracks", albumView: "albums", selectedAlbumId: null, selectedArtistId: null, trackFilter: filter };
    }
    if (head === "albums") {
      return { tab: "albums", albumView: "albums", selectedAlbumId: null, selectedArtistId: null, trackFilter: "all" };
    }
    if (head === "singles") {
      return { tab: "albums", albumView: "singles", selectedAlbumId: null, selectedArtistId: null, trackFilter: "all" };
    }
    if (head === "album" && parts[1]) {
      return { tab: "albums", albumView: "albums", selectedAlbumId: parts[1], selectedArtistId: null, trackFilter: "all" };
    }
    if (head === "artists") {
      return { tab: "artists", albumView: "albums", selectedAlbumId: null, selectedArtistId: null, trackFilter: "all" };
    }
    if (head === "artist" && parts[1]) {
      return { tab: "artists", albumView: "albums", selectedAlbumId: null, selectedArtistId: parts[1], trackFilter: "all" };
    }
    if (head === "folders") {
      return { tab: "folders", albumView: "albums", selectedAlbumId: null, selectedArtistId: null, trackFilter: "all" };
    }
    if (head === "add" || head === "download") {
      return { tab: "download", albumView: "albums", selectedAlbumId: null, selectedArtistId: null, trackFilter: "all" };
    }
    return { tab: "tracks", albumView: "albums", selectedAlbumId: null, selectedArtistId: null, trackFilter: filter };
  }

  function buildLocalVaultUrl({
    tab = "tracks",
    albumView = "albums",
    selectedAlbumId = null,
    selectedArtistId = null,
    trackFilter = "all",
  }) {
    if (tab === "download") return "/local-vault/add";
    if (tab === "folders") return "/local-vault/folders";
    if (tab === "albums") {
      if (selectedAlbumId) return `/local-vault/album/${encodeURIComponent(selectedAlbumId)}`;
      return albumView === "singles" ? "/local-vault/singles" : "/local-vault/albums";
    }
    if (tab === "artists") {
      if (selectedArtistId) return `/local-vault/artist/${encodeURIComponent(selectedArtistId)}`;
      return "/local-vault/artists";
    }
    if (trackFilter && trackFilter !== "all") {
      return `/local-vault?filter=${encodeURIComponent(trackFilter)}`;
    }
    return "/local-vault";
  }

  // Prevent Spotify's native Import modal from hijacking navigation to Local Files on submit
  let _importRedirectCleanup = null;
  function armSpotifyImportRedirectGuard(store) {
    if (typeof _importRedirectCleanup === "function") {
      try { _importRedirectCleanup(); } catch {}
      _importRedirectCleanup = null;
    }
    const history = Spicetify.Platform?.History;
    if (!history) return;

    const curLoc = history.location || {};
    const returnUrl = `${curLoc.pathname || "/local-vault"}${curLoc.search || ""}`;
    window.__LV_RETURN_PATH__ = returnUrl;
    window.__LV_KEEP_IN_VAULT_UNTIL__ = Date.now() + 180000;

    const origPush = history.push;
    const origReplace = history.replace;
    let active = true;
    let modalWasOpen = false;
    let closeGraceTimer = null;
    let hardTimer = null;
    let unsubStore = null;

    const extractPath = (arg) => {
      const raw = typeof arg === "string" ? arg : arg?.pathname || "";
      return raw.split("?")[0].replace(/\/+$/, "");
    };

    const cleanup = () => {
      if (!active) return;
      active = false;
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      try { unsubStore?.(); } catch {}
      if (history.push === wrappedPush) history.push = origPush;
      if (history.replace === wrappedReplace) history.replace = origReplace;
      if (_importRedirectCleanup === cleanup) _importRedirectCleanup = null;
    };

    const wrappedPush = function (to, state) {
      const target = extractPath(to);
      if (active && IMPORT_REDIRECT_PATHS.has(target) && (history.location?.pathname || "").startsWith("/local-vault")) {
        // Silently absorb Spotify Import modal's redirect so the user stays in Local Vault
        window.__LV_KEEP_IN_VAULT_UNTIL__ = 0;
        cleanup();
        notify("Uploading to Spotify Library…");
        return;
      }
      return origPush.call(this, to, state);
    };

    const wrappedReplace = function (to, state) {
      const target = extractPath(to);
      if (active && IMPORT_REDIRECT_PATHS.has(target) && (history.location?.pathname || "").startsWith("/local-vault")) {
        window.__LV_KEEP_IN_VAULT_UNTIL__ = 0;
        cleanup();
        notify("Uploading to Spotify Library…");
        return;
      }
      return origReplace.call(this, to, state);
    };

    history.push = wrappedPush;
    history.replace = wrappedReplace;

    if (store && typeof store.subscribe === "function") {
      unsubStore = store.subscribe(() => {
        try {
          const isOpen = Boolean(store.getState()?.ui?.libraryUserCustomizationModal?.isOpen);
          if (isOpen) {
            modalWasOpen = true;
          } else if (modalWasOpen && !closeGraceTimer) {
            // Modal just closed (submit or cancel): keep guard briefly to catch the immediate redirect, then clean up
            window.__LV_KEEP_IN_VAULT_UNTIL__ = Date.now() + 2200;
            closeGraceTimer = setTimeout(() => {
              window.__LV_KEEP_IN_VAULT_UNTIL__ = 0;
              cleanup();
            }, 2200);
          }
        } catch {}
      });
    }

    hardTimer = setTimeout(() => {
      window.__LV_KEEP_IN_VAULT_UNTIL__ = 0;
      cleanup();
    }, 180000);

    _importRedirectCleanup = cleanup;
  }

  const CLOUD_IMPORT_UNAVAILABLE_MSG =
    "Spotify's Import to Library beta isn't enabled for your account/region yet — copy files to your phone's Spotify Local Files folder to play on mobile.";

  function getSpotifyCloudImportFlagState() {
    try {
      const resolver =
        Spicetify.RemoteConfigResolver?.value ||
        Spicetify.Platform?.RemoteConfiguration ||
        null;
      const readFlag = (name) => {
        if (!resolver) return null;
        if (typeof resolver.getValue === "function") {
          const v = resolver.getValue(name);
          if (typeof v === "boolean") return v;
        }
        const props = resolver.properties || resolver._properties;
        if (props && typeof props.get === "function") {
          const v = props.get(name);
          if (typeof v === "boolean") return v;
          if (v && typeof v.value === "boolean") return v.value;
        }
        if (props && typeof props === "object" && name in props) {
          const v = props[name];
          if (typeof v === "boolean") return v;
          if (v && typeof v.value === "boolean") return v.value;
        }
        return null;
      };
      const creation = readFlag("enableLibraryUserCustomizationCreation");
      const dist = readFlag("enableLibraryUserCustomizationDistribution");
      if (creation === false || dist === false) return false;
      if (creation === true && dist === true) return true;
    } catch {}
    return null;
  }

  function openSpotifyImportModal(localUris = []) {
    if (getSpotifyCloudImportFlagState() === false) return false;
    const store = getSpotifyReduxStore();
    if (!store) return false;
    armSpotifyImportRedirectGuard(store);
    const cleanUris = Array.from(new Set((localUris || []).filter((u) => typeof u === "string" && u.startsWith("spotify:local:"))));
    if (cleanUris.length > 0) {
      store.dispatch({
        type: "libraryUserCustomizationModal/openLibraryUserCustomization",
        payload: cleanUris.slice(0, 10),
      });
    } else {
      store.dispatch({ type: "libraryUserCustomizationModal/open" });
    }
    // Safety net: if Spotify didn't mount the dialog (flag off on an unrecognized build), clean up & notify
    setTimeout(() => {
      try {
        const stillFlaggedOpen = Boolean(store.getState()?.ui?.libraryUserCustomizationModal?.isOpen);
        const hasDialog = Boolean(document.querySelector('[role="dialog"], .GenericModal, [data-testid="image-file-picker"]'));
        if (stillFlaggedOpen && !hasDialog) {
          store.dispatch({ type: "libraryUserCustomizationModal/close" });
          notify(CLOUD_IMPORT_UNAVAILABLE_MSG, true);
        }
      } catch {}
    }, 900);
    return true;
  }

  async function uploadTrackDirectlyToSpotify(lucApi, track) {
    if (!lucApi?.queue?.submit) throw new Error("Spotify upload queue is not ready yet");
    const streamResp = await fetch(`${API_BASE}/api/stream/${encodeURIComponent(track.id)}`);
    if (!streamResp.ok) throw new Error(`Could not read "${track.title}" from companion`);
    const audioBlob = await streamResp.blob();
    const ext = (track.ext || "").toLowerCase();
    const mime =
      ext === "mp3"
        ? "audio/mpeg"
        : ext === "m4a" || ext === "mp4"
        ? "audio/mp4"
        : ext === "wav"
        ? "audio/wav"
        : audioBlob.type || "application/octet-stream";
    const file = new File([audioBlob], track.filename || `${track.title}.${ext || "m4a"}`, { type: mime });

    let imageFile = null;
    if (track.artwork_url) {
      try {
        const artResp = await fetch(`${API_BASE}${track.artwork_url}`);
        if (artResp.ok) {
          const artBlob = await artResp.blob();
          if (artBlob.size > 0) {
            imageFile = new File([artBlob], "cover.jpg", { type: artBlob.type || "image/jpeg" });
          }
        }
      } catch {}
    }

    const durSec = Math.round(Number(track.duration) || 0);
    const durMs = Math.round((Number(track.duration) || 0) * 1000);
    const artistStr = track.artist && track.artist !== "Unknown Artist" ? track.artist : "";
    const albumStr =
      track.album && !["unknown album", "single", "singles"].includes(track.album.trim().toLowerCase())
        ? track.album
        : "";
    return lucApi.queue.submit({
      title: String(track.title || track.filename || "Untitled").slice(0, 200),
      description: artistStr,
      isExplicit: false,
      imageFile,
      skipEmbeddedArtwork: false,
      localFileMetadata: {
        artist: artistStr,
        album: albumStr,
        title: String(track.title || track.filename || "Untitled").slice(0, 200),
        durationSeconds: durSec,
        durationMilliseconds: durMs,
      },
      file,
    });
  }

  function getCurrentSpotifyPlayback() {
    try {
      const st = Spicetify.Platform?.PlayerAPI?.getState?.();
      if (st) {
        return {
          uri: st.item?.uri || "",
          isPaused: Boolean(st.isPaused),
          timestamp: st.timestamp || 0,
        };
      }
    } catch {}
    return {
      uri: Spicetify.Player?.data?.item?.uri || "",
      isPaused: !Spicetify.Player?.isPlaying?.(),
      timestamp: 0,
    };
  }

  async function waitForPlaybackActive(targetUris, prevTimestamp) {
    const uriSet = new Set((targetUris || []).filter(Boolean));
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 90));
      const cur = getCurrentSpotifyPlayback();
      if (cur.uri && uriSet.has(cur.uri) && !cur.isPaused) return true;
      // Also detect if Spotify transitioned and started playing our target even while buffering
      if (cur.uri && uriSet.has(cur.uri) && cur.timestamp && cur.timestamp !== prevTimestamp) {
        if (!cur.isPaused) return true;
      }
    }
    const finalState = getCurrentSpotifyPlayback();
    return Boolean(finalState.uri && uriSet.has(finalState.uri) && !finalState.isPaused);
  }

  function reportPlaybackDiag(payload) {
    fetch(`${API_BASE}/api/debug/playback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: Date.now(), ...payload }),
    }).catch(() => {});
  }

  function collectPlaybackRestrictions(playerApi) {
    try {
      const st = playerApi?.getState?.();
      if (!st) return {};
      return {
        canSkipNext: Boolean(st.restrictions?.canSkipNext),
        canSkipPrev: Boolean(st.restrictions?.canSkipPrevious),
        nextCount: Array.isArray(st.nextItems) ? st.nextItems.length : null,
        disallowNext: st.restrictions?.disallowSkippingNextReasons || [],
      };
    } catch {
      return {};
    }
  }

  async function playInSpotifyContext(spItem, spotifyIndexOrItems = [], contextTracks = [], opts = {}) {
    const playerApi = Spicetify.Platform?.PlayerAPI;
    if (!playerApi || typeof playerApi.play !== "function") {
      throw new Error("Spotify PlayerAPI unavailable");
    }

    const spIndex = Array.isArray(spotifyIndexOrItems)
      ? buildSpotifyIndex(spotifyIndexOrItems)
      : spotifyIndexOrItems?.byTitle instanceof Map
      ? spotifyIndexOrItems
      : buildSpotifyIndex([]);
    const allSpotifyItems = spIndex.items;

    const prevState = getCurrentSpotifyPlayback();
    const targetUris = [
      spItem.uri,
      spItem.altSynced?.uri,
      spItem.importedItem?.uri,
      spItem.importedItem?.episodeUri,
      spItem.localFileUri,
    ].filter(Boolean);
    const errors = [];

    // Build ordered playback queue matching Spotify 1.3.14 dwp-luc.js:
    // - If playing an Album, Artist, or multi-track list (>= 2 playable tracks), queue ONLY those
    //   tracks so playing an album plays strictly that album in exact track order!
    // - Only append remaining local library tracks when the context has <= 1 track (e.g. a lone Single).
    const orderedPlayable = [];
    const seenUris = new Set();
    const pushIfPlayable = (item) => {
      if (!item?.uri || seenUris.has(item.uri)) return;
      if (item.source === "local" || item.uri.startsWith("spotify:local:")) {
        seenUris.add(item.uri);
        orderedPlayable.push(item);
      }
    };

    if (contextTracks?.length) {
      for (const tr of contextTracks) {
        const res = resolveSpotifyItem(tr, spIndex);
        if (res) pushIfPlayable(res);
      }
    }
    if (!seenUris.has(spItem.uri) && (spItem.source === "local" || spItem.uri.startsWith("spotify:local:"))) {
      seenUris.add(spItem.uri);
      orderedPlayable.unshift(spItem);
    }

    const isMultiTrackContext = orderedPlayable.length >= 2 || Boolean(opts.strictContext);
    if (!isMultiTrackContext) {
      for (const it of allSpotifyItems) {
        if (it.source === "local") pushIfPlayable(it);
      }
      for (const it of allSpotifyItems) {
        if (it.source === "synced" && it.uri?.startsWith("spotify:local:")) pushIfPlayable(it);
      }
    }

    const playOptionsExtra = opts.disableShuffle ? { shuffle: false } : {};

    // Strategy 1: Exact Spotify 1.3.14 dwp-luc.js device-local context (spotify:internal:local-files + ordered pages)
    if ((spItem.source === "local" || spItem.uri.startsWith("spotify:local:")) && orderedPlayable.length > 0) {
      const pageItems = orderedPlayable.map((it, idx) => ({
        uri: it.uri,
        uid: it.uid || `lv-${idx}`,
        ...(it.metadata ? { metadata: it.metadata } : {}),
        provider: null,
      }));
      const targetIdx = Math.max(0, pageItems.findIndex((x) => x.uri === spItem.uri));
      const targetEntry = pageItems[targetIdx];

      try {
        await playerApi.play(
          {
            uri: "spotify:internal:local-files",
            pages: [{ items: pageItems }],
          },
          { featureIdentifier: "local_files" },
          {
            ...playOptionsExtra,
            skipTo: {
              uri: targetEntry.uri,
              uid: targetEntry.uid,
              index: targetIdx,
            },
          }
        );
        if (await waitForPlaybackActive(targetUris, prevState.timestamp)) {
          window.__LV_ACTIVE_QUEUE__ = { key: opts.collectionKey || null, items: pageItems, strict: isMultiTrackContext, ts: Date.now() };
          reportPlaybackDiag({
            strategy: "internal-local-files-pages",
            ok: true,
            uri: spItem.uri,
            count: pageItems.length,
            targetIdx,
            strictContext: isMultiTrackContext,
            totalSpotify: allSpotifyItems.length,
            ...collectPlaybackRestrictions(playerApi),
          });
          return true;
        }
        errors.push("internal-local-files-pages did not activate playback");
      } catch (err) {
        errors.push(`internal-local-files-pages: ${err?.message || err}`);
      }

      // Strategy 2: Retry ordered pages with fresh synthetic uids (in case native rowIds rotated)
      try {
        const synthItems = orderedPlayable.map((it, idx) => ({
          uri: it.uri,
          uid: `lv-s-${idx}`,
          provider: null,
        }));
        const sTarget = synthItems[targetIdx];
        await playerApi.play(
          {
            uri: "spotify:internal:local-files",
            pages: [{ items: synthItems }],
          },
          { featureIdentifier: "local_files" },
          { ...playOptionsExtra, skipTo: { uri: sTarget.uri, uid: sTarget.uid, index: targetIdx } }
        );
        if (await waitForPlaybackActive(targetUris, prevState.timestamp)) {
          window.__LV_ACTIVE_QUEUE__ = { key: opts.collectionKey || null, items: synthItems, strict: isMultiTrackContext, ts: Date.now() };
          reportPlaybackDiag({
            strategy: "internal-local-files-pages-synth",
            ok: true,
            uri: spItem.uri,
            count: synthItems.length,
            targetIdx,
            strictContext: isMultiTrackContext,
            totalSpotify: allSpotifyItems.length,
            ...collectPlaybackRestrictions(playerApi),
          });
          return true;
        }
        errors.push("internal-local-files-pages-synth did not activate playback");
      } catch (err) {
        errors.push(`internal-local-files-pages-synth: ${err?.message || err}`);
      }
    }

    // Strategy 3: Synced / Playlist spotify:local-files context (exact dwp-luc.js eo path with useListPlatformPlay)
    const synced = spItem.source === "synced" ? spItem : spItem.altSynced || spItem;
    try {
      await playerApi.play(
        { uri: "spotify:local-files" },
        { featureIdentifier: "local_files", referrerIdentifier: "your_library" },
        {
          useListPlatformPlay: true,
          skipTo: {
            uri: synced.uri,
            ...(synced.uid ? { uid: synced.uid } : {}),
            ...(typeof synced.index === "number" ? { index: synced.index } : {}),
          },
        }
      );
      if (await waitForPlaybackActive(targetUris, prevState.timestamp)) {
        reportPlaybackDiag({
          strategy: "synced-local-files",
          ok: true,
          uri: synced.uri,
          totalSpotify: allSpotifyItems.length,
          ...collectPlaybackRestrictions(playerApi),
        });
        return true;
      }
      errors.push("synced-local-files did not activate playback");
    } catch (err) {
      errors.push(`synced-local-files: ${err?.message || err}`);
    }

    reportPlaybackDiag({ strategy: "all-failed", ok: false, uri: spItem.uri, source: spItem.source, errors });
    throw new Error(errors.join(" | "));
  }

  async function loadWritablePlaylists() {
    const out = [];
    try {
      const rootApi = Spicetify.Platform?.RootlistAPI;
      if (!rootApi || typeof rootApi.getContents !== "function") return out;
      const root = await rootApi.getContents();
      const walk = (node) => {
        if (!node) return;
        const list = node.items || [];
        for (const item of list) {
          if (!item) continue;
          if (item.type === "folder") {
            walk(item);
          } else if (item.type === "playlist" && item.uri) {
            const writable = Boolean(
              item.isOwnedBySelf ||
                item.isCollaborative ||
                item.collaborative ||
                item.canAdd
            );
            if (writable) {
              out.push({
                uri: item.uri,
                name: item.name || "Untitled Playlist",
                image: item.images?.[0]?.url || "",
                trackCount: item.totalLength ?? item.unfilteredTotalLength ?? null,
              });
            }
          }
        }
      };
      walk(root);
    } catch (err) {
      console.warn("[LocalVault] RootlistAPI unavailable:", err);
    }
    return out;
  }

  async function addUrisToPlaylist(playlistUri, playlistName, uris) {
    const valid = (uris || []).filter(Boolean);
    if (!valid.length) {
      notify("Track isn't indexed in Spotify Local Files yet", true);
      return false;
    }
    const playlistApi = Spicetify.Platform?.PlaylistAPI;
    if (!playlistApi || typeof playlistApi.add !== "function") {
      notify("Spotify PlaylistAPI is unavailable", true);
      return false;
    }
    await playlistApi.add(playlistUri, valid, { after: "end" });
    notify(`Added ${plural(valid.length, "track")} to "${playlistName}"`);
    return true;
  }

  async function createPlaylistAndAdd(name, uris) {
    const clean = (name || "").trim();
    if (!clean) return false;
    const rootApi = Spicetify.Platform?.RootlistAPI;
    if (!rootApi || typeof rootApi.createPlaylist !== "function") {
      notify("Cannot create playlists from this Spotify build", true);
      return false;
    }
    const newUri = await rootApi.createPlaylist(clean, { after: "start" });
    if (!newUri) {
      notify("Failed to create playlist", true);
      return false;
    }
    if (uris?.length) {
      await Spicetify.Platform.PlaylistAPI.add(newUri, uris, { after: "end" });
      notify(`Created "${clean}" with ${plural(uris.length, "track")}`);
    } else {
      notify(`Created playlist "${clean}"`);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Minimal Stroke Icons
  // ---------------------------------------------------------------------------
  function Icon({ name, size = 15 }) {
    const h = getReact().createElement;
    const paths = {
      download: [
        h("path", { key: 1, d: "M12 3v12" }),
        h("path", { key: 2, d: "m7 10 5 5 5-5" }),
        h("path", { key: 3, d: "M5 20h14" }),
      ],
      play: [h("polygon", { key: 1, points: "6,4 20,12 6,20", fill: "currentColor", stroke: "none" })],
      pause: [
        h("rect", { key: 1, x: "6", y: "4", width: "4", height: "16", rx: "1", fill: "currentColor", stroke: "none" }),
        h("rect", { key: 2, x: "14", y: "4", width: "4", height: "16", rx: "1", fill: "currentColor", stroke: "none" }),
      ],
      queue: [
        h("path", { key: 1, d: "M4 6h16M4 12h10M4 18h10" }),
        h("path", { key: 2, d: "M18 14v6M15 17h6" }),
      ],
      playlistAdd: [
        h("path", { key: 1, d: "M3 6h13M3 12h9M3 18h9" }),
        h("path", { key: 2, d: "M18 12v8M14 16h8" }),
      ],
      edit: [
        h("path", { key: 1, d: "M12 20h9" }),
        h("path", { key: 2, d: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" }),
      ],
      more: [
        h("circle", { key: 1, cx: "5", cy: "12", r: "1.6", fill: "currentColor", stroke: "none" }),
        h("circle", { key: 2, cx: "12", cy: "12", r: "1.6", fill: "currentColor", stroke: "none" }),
        h("circle", { key: 3, cx: "19", cy: "12", r: "1.6", fill: "currentColor", stroke: "none" }),
      ],
      folder: [
        h("path", { key: 1, d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" }),
      ],
      trash: [
        h("path", { key: 1, d: "M3 6h18" }),
        h("path", { key: 2, d: "M8 6V4h8v2" }),
        h("path", { key: 3, d: "M6 6l1 14h10l1-14" }),
      ],
      refresh: [
        h("path", { key: 1, d: "M21 12a9 9 0 1 1-2.64-6.36" }),
        h("path", { key: 2, d: "M21 3v6h-6" }),
      ],
      settings: [
        h("circle", { key: 1, cx: "12", cy: "12", r: "3" }),
        h("path", {
          key: 2,
          d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
        }),
      ],
      search: [
        h("circle", { key: 1, cx: "11", cy: "11", r: "7" }),
        h("path", { key: 2, d: "m20 20-3.5-3.5" }),
      ],
      music: [
        h("path", { key: 1, d: "M9 18V5l12-2v13" }),
        h("circle", { key: 2, cx: "6", cy: "18", r: "3" }),
        h("circle", { key: 3, cx: "18", cy: "16", r: "3" }),
      ],
      artist: [
        h("circle", { key: 1, cx: "12", cy: "8", r: "4" }),
        h("path", { key: 2, d: "M4 20c0-4 3.6-7 8-7s8 3 8 7" }),
      ],
      album: [
        h("circle", { key: 1, cx: "12", cy: "12", r: "9" }),
        h("circle", { key: 2, cx: "12", cy: "12", r: "2.5" }),
      ],
      back: [h("path", { key: 1, d: "m15 18-6-6 6-6" })],
      close: [h("path", { key: 1, d: "M18 6 6 18M6 6l12 12" })],
      chevronDown: [h("path", { key: 1, d: "m6 9 6 6 6-6" })],
      chevronUp: [h("path", { key: 1, d: "m18 15-6-6-6 6" })],
      chevronRight: [h("path", { key: 1, d: "m9 6 6 6-6 6" })],
      check: [h("path", { key: 1, d: "M20 6 9 17l-5-5" })],
      plus: [h("path", { key: 1, d: "M12 5v14M5 12h14" })],
      sparkles: [
        h("path", { key: 1, d: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" }),
        h("path", { key: 2, d: "M19 3v4M17 5h4M5 17v4M3 19h4" }),
      ],
      merge: [
        h("circle", { key: 1, cx: "6", cy: "6", r: "2.5" }),
        h("circle", { key: 2, cx: "6", cy: "18", r: "2.5" }),
        h("circle", { key: 3, cx: "18", cy: "12", r: "2.5" }),
        h("path", { key: 4, d: "M8.5 7.5 15.5 11M8.5 16.5 15.5 13" }),
      ],
      image: [
        h("rect", { key: 1, x: "3", y: "3", width: "18", height: "18", rx: "3" }),
        h("circle", { key: 2, cx: "8.5", cy: "8.5", r: "1.5" }),
        h("path", { key: 3, d: "m21 15-5-5L5 21" }),
      ],
      checklist: [
        h("path", { key: 1, d: "m3 7 2 2 4-4M13 7h8M3 17l2 2 4-4M13 17h8" }),
      ],
      convert: [
        h("path", { key: 1, d: "M17 2l4 4-4 4" }),
        h("path", { key: 2, d: "M3 11V9a4 4 0 0 1 4-4h14" }),
        h("path", { key: 3, d: "M7 22l-4-4 4-4" }),
        h("path", { key: 4, d: "M21 13v2a4 4 0 0 1-4 4H3" }),
      ],
      clock: [
        h("circle", { key: 1, cx: "12", cy: "12", r: "9" }),
        h("path", { key: 2, d: "M12 7v5l3 2" }),
      ],
      upload: [
        h("path", { key: 1, d: "M12 16V4" }),
        h("path", { key: 2, d: "m7 9 5-5 5 5" }),
        h("path", { key: 3, d: "M4 17a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3" }),
      ],
      filter: [
        h("path", { key: 1, d: "M4 6h16M7 12h10M10 18h4" }),
      ],
      cloudCheck: [
        h("path", { key: 1, d: "M18 10h-1.26A6 6 0 1 0 7 16h11a4 4 0 0 0 0-8Z" }),
        h("path", { key: 2, d: "m9.5 13.2 1.8 1.8 3.7-3.8" }),
      ],
      cloudUpload: [
        h("path", { key: 1, d: "M16 16h2a4 4 0 0 0 .5-7.97A6 6 0 0 0 7 9.5a4.5 4.5 0 0 0 .5 8.97" }),
        h("path", { key: 2, d: "M12 19v-7m0 0-2.5 2.5M12 12l2.5 2.5" }),
      ],
    };

    return h(
      "svg",
      {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.85,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        style: { flexShrink: 0 },
      },
      paths[name] || paths.music
    );
  }

  function SafeArt({ src, fallbackSrc = null, iconName = "music", iconSize = 24, className = "lv-cover-img" }) {
    const React = getReact();
    const h = React.createElement;
    const [stage, setStage] = React.useState(0); // 0=src, 1=fallbackSrc, 2=icon

    React.useEffect(() => {
      setStage(0);
    }, [src, fallbackSrc]);

    const activeSrc = stage === 0 ? src || fallbackSrc : stage === 1 && src && fallbackSrc && fallbackSrc !== src ? fallbackSrc : null;
    if (!activeSrc || stage >= 2) {
      return h(Icon, { name: iconName, size: iconSize });
    }
    return h("img", {
      className,
      src: activeSrc,
      alt: "",
      loading: "lazy",
      decoding: "async",
      onError: () => {
        if (stage === 0 && src && fallbackSrc && fallbackSrc !== src) setStage(1);
        else setStage(2);
      },
    });
  }

  function CoverArt({ artworkUrl, fallbackArtworkUrl = null, round = false, fallbackIconSize = 32, onPlay }) {
    const h = getReact().createElement;
    const src = artworkUrl ? `${API_BASE}${artworkUrl}` : null;
    const fallbackSrc = fallbackArtworkUrl ? `${API_BASE}${fallbackArtworkUrl}` : null;
    return h(
      "div",
      { className: `lv-cover-wrap ${round ? "round" : ""}` },
      h(
        "div",
        { className: `lv-cover-media ${round ? "round" : ""}` },
        h(SafeArt, { src, fallbackSrc, iconName: round ? "artist" : "music", iconSize: fallbackIconSize })
      ),
      onPlay &&
        h(
          "button",
          {
            className: "lv-cover-play",
            title: "Play",
            onClick: (e) => {
              e.stopPropagation();
              onPlay();
            },
          },
          h(Icon, { name: "play", size: 16 })
        )
    );
  }

  // ---------------------------------------------------------------------------
  // Custom Portal Glass Select (replaces ALL flaky native <select> elements)
  // ---------------------------------------------------------------------------
  function GlassSelect({
    value,
    options,
    onChange,
    pill = false,
    ghost = false,
    sortDir = null,
    onToggleDir = null,
    style = {},
  }) {
    const React = getReact();
    const h = React.createElement;
    const btnRef = React.useRef(null);
    const [open, setOpen] = React.useState(false);
    const [pos, setPos] = React.useState({ left: 0, top: 0, width: 200 });

    const current = options.find((o) => o.value === value) || options[0] || { label: "" };
    const hasSubtitles = options.some((o) => o.sub);

    function openMenu() {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) {
        const alignRight = pill || ghost;
        const minW = hasSubtitles ? 290 : alignRight ? 192 : r.width;
        const menuW = Math.min(window.innerWidth - 20, Math.max(minW, r.width, 180));
        const estH = Math.min(340, options.length * (hasSubtitles ? 52 : 36) + 16);
        const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, alignRight ? r.right - menuW : r.left));
        const spaceBelow = window.innerHeight - r.bottom - 12;
        const top = spaceBelow >= estH ? r.bottom + 6 : Math.max(10, r.top - estH - 6);
        setPos({ left, top, width: menuW });
      }
      setOpen((prev) => !prev);
    }

    React.useEffect(() => {
      if (!open) return;
      const onKey = (e) => {
        if (e.key === "Escape") setOpen(false);
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [open]);

    return h(
      React.Fragment,
      null,
      h(
        "button",
        {
          ref: btnRef,
          type: "button",
          className: `lv-select-btn ${pill ? "pill" : ""} ${ghost ? "ghost" : ""} ${open ? "open" : ""}`,
          style,
          onClick: openMenu,
        },
        h("span", { className: "lv-truncate" }, current.label),
        h(
          "span",
          { style: { display: "inline-flex", alignItems: "center", gap: 3, color: "var(--lv-subtext)" } },
          sortDir && h(Icon, { name: sortDir === "asc" ? "chevronUp" : "chevronDown", size: 13 }),
          !sortDir && h(Icon, { name: "chevronDown", size: 13 })
        )
      ),
      open &&
        h(
          Portal,
          null,
          h("div", { className: "lv-menu-backdrop", onClick: () => setOpen(false) }),
          h(
            "div",
            {
              className: "lv-sheet lv-menu",
              style: { left: pos.left, top: pos.top, minWidth: pos.width, maxWidth: Math.max(pos.width, 320) },
            },
            options.map((opt) => {
              const active = opt.value === value;
              return h(
                "button",
                {
                  key: opt.value,
                  type: "button",
                  className: `lv-menu-item ${active ? "active" : ""}`,
                  style: opt.sub ? { alignItems: "flex-start" } : null,
                  onClick: () => {
                    if (active && onToggleDir) {
                      onToggleDir();
                    } else {
                      onChange(opt.value);
                    }
                    setOpen(false);
                  },
                },
                h(
                  "div",
                  { style: { flex: 1, minWidth: 0 } },
                  h("div", { className: "lv-truncate" }, opt.label),
                  opt.sub && h("div", { className: "lv-menu-sub" }, opt.sub)
                ),
                active &&
                  h(
                    "span",
                    { style: { display: "inline-flex", alignItems: "center", gap: 4, color: "var(--lv-accent)", fontSize: 11, marginTop: opt.sub ? 2 : 0 } },
                    sortDir ? (sortDir === "asc" ? "↑" : "↓") : null,
                    h(Icon, { name: "check", size: 14 })
                  )
              );
            })
          )
        )
    );
  }

  // ---------------------------------------------------------------------------
  // Portaled Liquid Glass Overflow / Filter Menu Button
  // ---------------------------------------------------------------------------
  function OverflowMenu({
    items = [],
    triggerClassName = "lv-glass-icon-btn",
    triggerTitle = "More options",
    triggerContent = null,
    align = "right",
    disabled = false,
  }) {
    const React = getReact();
    const h = React.createElement;
    const btnRef = React.useRef(null);
    const [open, setOpen] = React.useState(false);
    const [pos, setPos] = React.useState({ left: 0, top: 0, width: 224 });

    const visibleItems = items.filter(Boolean);

    function toggle() {
      if (disabled) return;
      const r = btnRef.current?.getBoundingClientRect();
      if (r) {
        const menuW = 228;
        const estH = Math.min(380, visibleItems.length * 36 + 18);
        const rawLeft = align === "left" ? r.left : r.right - menuW;
        const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, rawLeft));
        const spaceBelow = window.innerHeight - r.bottom - 12;
        const top = spaceBelow >= estH ? r.bottom + 6 : Math.max(10, r.top - estH - 6);
        setPos({ left, top, width: menuW });
      }
      setOpen((prev) => !prev);
    }

    React.useEffect(() => {
      if (!open) return;
      const onKey = (e) => {
        if (e.key === "Escape") setOpen(false);
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [open]);

    return h(
      React.Fragment,
      null,
      h(
        "button",
        {
          ref: btnRef,
          type: "button",
          className: triggerClassName,
          title: triggerTitle,
          "aria-label": triggerTitle,
          "aria-expanded": open ? "true" : "false",
          disabled,
          onClick: toggle,
        },
        triggerContent || h(Icon, { name: "more", size: 16 })
      ),
      open &&
        h(
          Portal,
          null,
          h("div", { className: "lv-menu-backdrop", onClick: () => setOpen(false) }),
          h(
            "div",
            { className: "lv-sheet lv-menu", style: { left: pos.left, top: pos.top, width: pos.width } },
            visibleItems.map((it, idx) => {
              if (it.type === "sep") {
                return h("div", { key: `sep-${idx}`, className: "lv-menu-sep" });
              }
              return h(
                "button",
                {
                  key: it.key || it.label || idx,
                  type: "button",
                  className: `lv-menu-item ${it.active ? "active" : ""} ${it.danger ? "danger" : ""}`,
                  disabled: Boolean(it.disabled),
                  onClick: () => {
                    setOpen(false);
                    it.onClick?.();
                  },
                },
                it.icon && h(Icon, { name: it.icon, size: 14 }),
                h("span", { className: "lv-truncate", style: { flex: 1 } }, it.label),
                it.badge !== undefined && it.badge !== null && it.badge !== "" &&
                  h("span", { className: "lv-menu-badge" }, it.badge),
                it.active && h(Icon, { name: "check", size: 14 })
              );
            })
          )
        )
    );
  }

  // ---------------------------------------------------------------------------
  // Searchable Combobox Dropdown (Artist / Album / Album Artist / Genre picker)
  // ---------------------------------------------------------------------------
  function SearchableCombobox({
    value,
    onChange,
    options = [],
    placeholder = "",
    roundAvatar = false,
    iconName = "artist",
  }) {
    const React = getReact();
    const h = React.createElement;
    const wrapRef = React.useRef(null);
    const inputRef = React.useRef(null);
    const [open, setOpen] = React.useState(false);
    const [hiIdx, setHiIdx] = React.useState(0);
    const [pos, setPos] = React.useState({ left: 0, top: 0, width: 240 });

    const q = (value || "").trim().toLowerCase();
    const filtered = React.useMemo(() => {
      const list = options.filter((o) => o && o.value);
      if (!q || q === "unknown artist" || q === "unknown album") return list.slice(0, 60);
      const starts = [];
      const contains = [];
      for (const o of list) {
        const low = o.value.toLowerCase();
        if (low.startsWith(q)) starts.push(o);
        else if (low.includes(q) || (o.sub || "").toLowerCase().includes(q)) contains.push(o);
      }
      return [...starts, ...contains].slice(0, 60);
    }, [options, q]);

    const exactExists = options.some((o) => o.value.toLowerCase() === q);
    const isGenericDraft = q === "unknown album" || q === "unknown artist";

    function syncPosition() {
      const r = wrapRef.current?.getBoundingClientRect();
      if (!r) return;
      const spaceBelow = window.innerHeight - r.bottom - 14;
      const top = spaceBelow >= 180 ? r.bottom + 5 : Math.max(12, r.top - 245);
      setPos({ left: r.left, top, width: Math.max(r.width, 230) });
    }

    function openDrop() {
      syncPosition();
      setOpen(true);
      setHiIdx(0);
    }

    React.useEffect(() => {
      if (!open) return;
      const onDown = (e) => {
        if (wrapRef.current?.contains(e.target)) return;
        if (e.target?.closest?.(".lv-combo-dropdown")) return;
        setOpen(false);
      };
      const onScroll = () => syncPosition();
      window.addEventListener("mousedown", onDown, true);
      window.addEventListener("resize", onScroll);
      return () => {
        window.removeEventListener("mousedown", onDown, true);
        window.removeEventListener("resize", onScroll);
      };
    }, [open]);

    function pickOption(val) {
      onChange(val);
      setOpen(false);
    }

    return h(
      "div",
      { ref: wrapRef, className: "lv-combo-wrap" },
      h("input", {
        ref: inputRef,
        className: "lv-input",
        placeholder,
        value,
        onFocus: openDrop,
        onChange: (e) => {
          onChange(e.target.value);
          if (!open) openDrop();
          setHiIdx(0);
        },
        onKeyDown: (e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            if (!open) openDrop();
            else setHiIdx((i) => Math.min(filtered.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setHiIdx((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter" && open && filtered[hiIdx]) {
            e.preventDefault();
            pickOption(filtered[hiIdx].value);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        },
      }),
      h(
        "button",
        {
          type: "button",
          tabIndex: -1,
          className: "lv-combo-toggle",
          title: "Choose from library",
          onMouseDown: (e) => {
            e.preventDefault();
            if (open) setOpen(false);
            else {
              inputRef.current?.focus();
              openDrop();
            }
          },
        },
        h(Icon, { name: open ? "chevronUp" : "chevronDown", size: 13 })
      ),
      open &&
        h(
          Portal,
          null,
          h(
            "div",
            {
              className: "lv-sheet lv-combo-dropdown",
              style: { left: pos.left, top: pos.top, width: pos.width },
              onMouseDown: (e) => e.preventDefault(),
            },
            filtered.length === 0 &&
              !q &&
              h("div", { style: { padding: "10px 12px", fontSize: 12, color: "var(--lv-subtext)" } }, "No existing entries yet — type a new name."),
            filtered.map((opt, idx) =>
              h(
                "button",
                {
                  key: opt.value,
                  type: "button",
                  className: `lv-combo-opt ${opt.value.toLowerCase() === q ? "selected" : ""} ${idx === hiIdx ? "highlighted" : ""}`,
                  onMouseEnter: () => setHiIdx(idx),
                  onClick: () => pickOption(opt.value),
                },
                h(
                  "div",
                  { className: `lv-combo-avatar ${roundAvatar ? "round" : ""}` },
                  h(SafeArt, {
                    src: opt.artworkUrl ? `${API_BASE}${opt.artworkUrl}` : null,
                    iconName,
                    iconSize: 13,
                  })
                ),
                h(
                  "div",
                  { style: { minWidth: 0, flex: 1 } },
                  h("div", { className: "lv-truncate" }, opt.value),
                  opt.sub && h("div", { className: "lv-truncate", style: { fontSize: 11, color: "var(--lv-subtext)" } }, opt.sub)
                ),
                opt.meta && h("span", { className: "lv-combo-meta" }, opt.meta)
              )
            ),
            q &&
              !exactExists &&
              !isGenericDraft &&
              h(
                "button",
                {
                  type: "button",
                  className: "lv-combo-opt",
                  style: { borderTop: filtered.length ? "1px solid var(--lv-hairline)" : "none", marginTop: filtered.length ? 3 : 0, color: "var(--lv-accent)" },
                  onClick: () => pickOption(value.trim()),
                },
                h(Icon, { name: "plus", size: 13 }),
                h("span", { className: "lv-truncate" }, `Use "${value.trim()}"`)
              )
          )
        )
    );
  }

  const COMMA_ARTIST_EXCEPTIONS_JS = [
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

  function splitArtistString(raw) {
    const str = String(raw || "").trim();
    if (!str || str.toLowerCase() === "unknown artist") return [];
    let working = str;
    const sentinels = {};
    COMMA_ARTIST_EXCEPTIONS_JS.forEach((exc, idx) => {
      const re = new RegExp(exc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
      working = working.replace(re, (m) => {
        const tok = `__LVCOMMA${idx}__`;
        sentinels[tok] = m;
        return tok;
      });
    });
    const parts = working
      .split(/\s*(?:,|;|\/|\b(?:feat\.?|ft\.?|featuring)\b)\s*/i)
      .map((p) => {
        let out = p.trim();
        for (const [tok, orig] of Object.entries(sentinels)) {
          out = out.replace(tok, orig);
        }
        return out.replace(/^[\(\[\-\s]+|[\)\]\-\s]+$/g, "").trim();
      })
      .filter((p) => p && p.toLowerCase() !== "unknown artist");
    const seen = new Set();
    const dedup = [];
    for (const p of parts) {
      const lk = p.toLowerCase();
      if (!seen.has(lk)) {
        seen.add(lk);
        dedup.push(p);
      }
    }
    return dedup;
  }

  function getTrackArtistsList(track) {
    if (Array.isArray(track?.artists) && track.artists.length) {
      return track.artists.filter((a) => a && a !== "Unknown Artist");
    }
    return splitArtistString(track?.artist || "");
  }

  // ---------------------------------------------------------------------------
  // Multi-Artist Tag / Chip Combobox (supports multiple separate artists per track!)
  // ---------------------------------------------------------------------------
  function MultiArtistCombobox({
    value,
    onChange,
    options = [],
    placeholder = "Add artists (pick from library or type)…",
  }) {
    const React = getReact();
    const h = React.createElement;
    const wrapRef = React.useRef(null);
    const inputRef = React.useRef(null);
    const [draft, setDraft] = React.useState("");
    const [open, setOpen] = React.useState(false);
    const [hiIdx, setHiIdx] = React.useState(0);
    const [pos, setPos] = React.useState({ left: 0, top: 0, width: 260 });

    const selectedList = React.useMemo(() => splitArtistString(value), [value]);
    const selectedLower = React.useMemo(() => new Set(selectedList.map((a) => a.toLowerCase())), [selectedList]);

    const q = draft.trim().toLowerCase();
    const filtered = React.useMemo(() => {
      const list = options.filter((o) => o && o.value);
      if (!q) return list.slice(0, 60);
      const starts = [];
      const contains = [];
      for (const o of list) {
        const low = o.value.toLowerCase();
        if (low.startsWith(q)) starts.push(o);
        else if (low.includes(q)) contains.push(o);
      }
      return [...starts, ...contains].slice(0, 60);
    }, [options, q]);

    const exactExists = options.some((o) => o.value.toLowerCase() === q) || selectedLower.has(q);
    const isGenericDraft = q === "unknown album" || q === "unknown artist";

    function syncPosition() {
      const r = wrapRef.current?.getBoundingClientRect();
      if (!r) return;
      const spaceBelow = window.innerHeight - r.bottom - 14;
      const top = spaceBelow >= 180 ? r.bottom + 5 : Math.max(12, r.top - 245);
      setPos({ left: r.left, top, width: Math.max(r.width, 250) });
    }

    function openDrop() {
      syncPosition();
      setOpen(true);
      setHiIdx(0);
    }

    React.useEffect(() => {
      if (!open) return;
      const onDown = (e) => {
        if (wrapRef.current?.contains(e.target)) return;
        if (e.target?.closest?.(".lv-combo-dropdown")) return;
        setOpen(false);
      };
      const onResize = () => syncPosition();
      window.addEventListener("mousedown", onDown, true);
      window.addEventListener("resize", onResize);
      return () => {
        window.removeEventListener("mousedown", onDown, true);
        window.removeEventListener("resize", onResize);
      };
    }, [open]);

    function commitList(nextList) {
      onChange(nextList.join(", "));
      setTimeout(syncPosition, 0);
    }

    function toggleArtist(name) {
      const clean = String(name || "").trim();
      if (!clean) return;
      const lk = clean.toLowerCase();
      if (selectedLower.has(lk)) {
        commitList(selectedList.filter((a) => a.toLowerCase() !== lk));
      } else {
        commitList([...selectedList, clean]);
      }
      setDraft("");
      setHiIdx(0);
      inputRef.current?.focus();
    }

    function addRawText(raw) {
      const additions = splitArtistString(raw);
      if (!additions.length) return;
      const next = [...selectedList];
      const seen = new Set(selectedLower);
      for (const a of additions) {
        const lk = a.toLowerCase();
        if (!seen.has(lk)) {
          seen.add(lk);
          next.push(a);
        }
      }
      commitList(next);
      setDraft("");
      setHiIdx(0);
    }

    function removeArtist(name) {
      const lk = name.toLowerCase();
      commitList(selectedList.filter((a) => a.toLowerCase() !== lk));
    }

    return h(
      "div",
      {
        ref: wrapRef,
        className: `lv-multi-combo ${open ? "focused" : ""}`,
        onClick: () => {
          inputRef.current?.focus();
          if (!open) openDrop();
        },
      },
      h(
        "div",
        { className: "lv-multi-chips" },
        selectedList.map((name) =>
          h(
            "span",
            { key: name.toLowerCase(), className: "lv-artist-chip" },
            h("span", { className: "lv-truncate", style: { maxWidth: 160 } }, name),
            h(
              "button",
              {
                type: "button",
                className: "lv-artist-chip-x",
                title: `Remove ${name}`,
                onMouseDown: (e) => e.preventDefault(),
                onClick: (e) => {
                  e.stopPropagation();
                  removeArtist(name);
                },
              },
              h(Icon, { name: "close", size: 10 })
            )
          )
        ),
        h("input", {
          ref: inputRef,
          className: "lv-multi-input",
          placeholder: selectedList.length ? "Add another artist…" : placeholder,
          value: draft,
          onFocus: openDrop,
          onBlur: () => {
            if (draft.trim()) addRawText(draft);
          },
          onChange: (e) => {
            const v = e.target.value;
            if (v.includes(",")) {
              const parts = v.split(",");
              const tail = parts.pop() || "";
              const head = parts.join(",");
              if (head.trim()) addRawText(head);
              setDraft(tail);
            } else {
              setDraft(v);
            }
            if (!open) openDrop();
            setHiIdx(0);
          },
          onKeyDown: (e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (!open) openDrop();
              else setHiIdx((i) => Math.min(filtered.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setHiIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (draft.trim()) {
                if (open && filtered[hiIdx] && filtered[hiIdx].value.toLowerCase().includes(q)) {
                  toggleArtist(filtered[hiIdx].value);
                } else {
                  addRawText(draft);
                }
              } else if (open && filtered[hiIdx]) {
                toggleArtist(filtered[hiIdx].value);
              }
            } else if (e.key === "Backspace" && !draft && selectedList.length) {
              removeArtist(selectedList[selectedList.length - 1]);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          },
        })
      ),
      h(
        "button",
        {
          type: "button",
          tabIndex: -1,
          className: "lv-combo-toggle",
          title: "Pick artists from library",
          onMouseDown: (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (open) setOpen(false);
            else {
              inputRef.current?.focus();
              openDrop();
            }
          },
        },
        h(Icon, { name: open ? "chevronUp" : "chevronDown", size: 13 })
      ),
      open &&
        h(
          Portal,
          null,
          h(
            "div",
            {
              className: "lv-sheet lv-combo-dropdown",
              style: { left: pos.left, top: pos.top, width: pos.width },
              onMouseDown: (e) => e.preventDefault(),
            },
            filtered.length === 0 &&
              !q &&
              h("div", { style: { padding: "10px 12px", fontSize: 12, color: "var(--lv-subtext)" } }, "Type an artist name and press Enter."),
            filtered.map((opt, idx) => {
              const isPicked = selectedLower.has(opt.value.toLowerCase());
              return h(
                "button",
                {
                  key: opt.value,
                  type: "button",
                  className: `lv-combo-opt ${isPicked ? "selected" : ""} ${idx === hiIdx ? "highlighted" : ""}`,
                  onMouseEnter: () => setHiIdx(idx),
                  onClick: () => toggleArtist(opt.value),
                },
                h(
                  "div",
                  { className: "lv-combo-avatar round" },
                  h(SafeArt, {
                    src: opt.artworkUrl ? `${API_BASE}${opt.artworkUrl}` : null,
                    iconName: "artist",
                    iconSize: 13,
                  })
                ),
                h("div", { className: "lv-truncate", style: { flex: 1 } }, opt.value),
                isPicked
                  ? h(Icon, { name: "check", size: 14 })
                  : opt.meta && h("span", { className: "lv-combo-meta" }, opt.meta)
              );
            }),
            q &&
              !exactExists &&
              !isGenericDraft &&
              h(
                "button",
                {
                  type: "button",
                  className: "lv-combo-opt",
                  style: { borderTop: filtered.length ? "1px solid var(--lv-hairline)" : "none", marginTop: filtered.length ? 3 : 0, color: "var(--lv-accent)" },
                  onClick: () => addRawText(draft),
                },
                h(Icon, { name: "plus", size: 13 }),
                h("span", { className: "lv-truncate" }, `Add "${draft.trim()}"`)
              )
          )
        )
    );
  }

  // ---------------------------------------------------------------------------
  // Portaled Native Spotify-Style Context Menu + Searchable Add-to-Playlist Submenu
  // ---------------------------------------------------------------------------
  function TrackContextMenu({
    state,
    spotifyIndex,
    nowPlaying,
    onClose,
    onPlay,
    onQueue,
    onUploadSpotify,
    onGoArtist,
    onGoAlbum,
    onMarkSingle,
    onAiTag,
    onConvert,
    onEdit,
    onReveal,
    onDelete,
  }) {
    const React = getReact();
    const h = React.createElement;
    const [showPlaylists, setShowPlaylists] = React.useState(false);
    const [playlists, setPlaylists] = React.useState([]);
    const [loadingPl, setLoadingPl] = React.useState(false);
    const [plQuery, setPlQuery] = React.useState("");
    const [newPlName, setNewPlName] = React.useState("");
    const [creatingPl, setCreatingPl] = React.useState(false);

    React.useEffect(() => {
      if (!state) {
        setShowPlaylists(false);
        setPlQuery("");
        setNewPlName("");
        return;
      }
      const onKey = (e) => {
        if (e.key === "Escape") onClose();
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [state, onClose]);

    React.useEffect(() => {
      if (!showPlaylists) return;
      setLoadingPl(true);
      loadWritablePlaylists()
        .then((list) => setPlaylists(list))
        .finally(() => setLoadingPl(false));
    }, [showPlaylists]);

    if (!state) return null;
    const { tracks, x, y, contextTracks } = state;
    const isMulti = tracks.length > 1;
    const track = tracks[0];
    const resolvedItems = tracks.map((t) => resolveSpotifyItem(t, spotifyIndex)).filter(Boolean);
    const uris = resolvedItems.map((it) => it.uri);
    const spItem = !isMulti ? resolvedItems[0] || null : null;
    const isThisPlaying = Boolean(
      spItem &&
        nowPlaying.isPlaying &&
        (nowPlaying.uri === spItem.uri ||
          (spItem.altSynced && nowPlaying.uri === spItem.altSynced.uri) ||
          (spItem.importedItem && (nowPlaying.uri === spItem.importedItem.uri || nowPlaying.uri === spItem.importedItem.episodeUri)))
    );
    const unimportedTracks = tracks.filter((t) => !resolveSpotifyItem(t, spotifyIndex)?.isImported);

    const menuW = 236;
    const estH = isMulti ? 260 : 350;
    const left = Math.max(12, Math.min(window.innerWidth - menuW - 12, x));
    const top = Math.max(12, Math.min(window.innerHeight - estH - 12, y));

    // Submenu pops to the right if room, otherwise to the left
    const subW = 268;
    const subLeft = left + menuW + subW + 14 < window.innerWidth ? left + menuW + 6 : Math.max(12, left - subW - 6);
    const subTop = Math.max(12, Math.min(window.innerHeight - 370, top));

    const filteredPl = playlists.filter((p) => !plQuery.trim() || p.name.toLowerCase().includes(plQuery.trim().toLowerCase()));

    return h(
      Portal,
      null,
      h("div", { className: "lv-menu-backdrop", onClick: onClose, onContextMenu: (e) => { e.preventDefault(); onClose(); } }),
      h(
        "div",
        { className: "lv-sheet lv-menu", style: { left, top, width: menuW } },
        !isMulti &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onPlay(track, contextTracks);
              },
            },
            h(Icon, { name: isThisPlaying ? "pause" : "play", size: 14 }),
            isThisPlaying ? "Pause" : spItem ? "Play in Spotify" : "Play Preview"
          ),
        uris.length > 0 &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onQueue(tracks);
              },
            },
            h(Icon, { name: "queue", size: 14 }),
            isMulti ? `Add ${tracks.length} to Queue` : "Add to Queue"
          ),
        h(
          "button",
          {
            className: `lv-menu-item ${showPlaylists ? "active" : ""}`,
            disabled: uris.length === 0,
            title: uris.length === 0 ? "Only tracks indexed in Spotify Local Files can be added to playlists" : "",
            onMouseEnter: () => uris.length > 0 && setShowPlaylists(true),
            onClick: () => uris.length > 0 && setShowPlaylists((v) => !v),
          },
          h(Icon, { name: "playlistAdd", size: 14 }),
          h("span", { style: { flex: 1 } }, isMulti ? `Add ${uris.length} to Playlist` : "Add to Playlist"),
          h(Icon, { name: "chevronRight", size: 13 })
        ),
        unimportedTracks.length > 0 &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onUploadSpotify?.(unimportedTracks);
              },
            },
            h(Icon, { name: "cloudUpload", size: 14 }),
            isMulti ? `Upload ${unimportedTracks.length} to Spotify` : "Upload to Spotify Library"
          ),
        !isMulti && h("div", { className: "lv-menu-sep" }),
        !isMulti &&
          (() => {
            const artList = getTrackArtistsList(track);
            const targets = artList.length
              ? artList.slice(0, 4)
              : track.primary_artist && track.primary_artist !== "Unknown Artist"
              ? [track.primary_artist]
              : [];
            return targets.map((artName) =>
              h(
                "button",
                {
                  key: `go-art-${artName}`,
                  className: "lv-menu-item",
                  onClick: () => {
                    onClose();
                    onGoArtist(artName);
                  },
                },
                h(Icon, { name: "artist", size: 14 }),
                h("span", { className: "lv-truncate" }, targets.length > 1 ? `Go to ${artName}` : "Go to Artist")
              )
            );
          })(),
        !isMulti &&
          track.album &&
          !["unknown album", "singles", "single"].includes(track.album.trim().toLowerCase()) &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onGoAlbum(track.album, track.primary_artist);
              },
            },
            h(Icon, { name: "album", size: 14 }),
            "Go to Album"
          ),
        h("div", { className: "lv-menu-sep" }),
        h(
          "button",
          {
            className: "lv-menu-item",
            onClick: () => {
              onClose();
              onEdit(tracks);
            },
          },
          h(Icon, { name: "edit", size: 14 }),
          isMulti ? `Edit ${tracks.length} Tracks` : "Edit Tags & Artwork"
        ),
        tracks.some((tr) => !["single", "singles"].includes((tr.album || "").trim().toLowerCase())) &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onMarkSingle(tracks);
              },
            },
            h(Icon, { name: "music", size: 14 }),
            isMulti ? `Mark ${tracks.length} as Single` : "Mark as Single"
          ),
        h(
          "button",
          {
            className: "lv-menu-item",
            onClick: () => {
              onClose();
              onAiTag(tracks);
            },
          },
          h(Icon, { name: "sparkles", size: 14 }),
          isMulti ? `AI Auto-Tag (${tracks.length})` : "AI Auto-Tag"
        ),
        !isMulti &&
          (!track.spotify_compatible || !spItem) &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onConvert(track);
              },
            },
            h(Icon, { name: "convert", size: 14 }),
            "Create Spotify M4A Copy"
          ),
        !isMulti &&
          h(
            "button",
            {
              className: "lv-menu-item",
              onClick: () => {
                onClose();
                onReveal(track);
              },
            },
            h(Icon, { name: "folder", size: 14 }),
            "Reveal in Finder"
          ),
        h("div", { className: "lv-menu-sep" }),
        h(
          "button",
          {
            className: "lv-menu-item danger",
            onClick: () => {
              onClose();
              onDelete(tracks);
            },
          },
          h(Icon, { name: "trash", size: 14 }),
          isMulti ? `Move ${tracks.length} to Trash` : "Move to Trash"
        )
      ),
      showPlaylists &&
        uris.length > 0 &&
        h(
          "div",
          { className: "lv-sheet lv-submenu", style: { left: subLeft, top: subTop } },
          h("input", {
            className: "lv-input",
            style: { height: 32, fontSize: 12.5, borderRadius: 8 },
            placeholder: "Find a playlist…",
            autoFocus: true,
            value: plQuery,
            onChange: (e) => setPlQuery(e.target.value),
          }),
          h(
            "div",
            { style: { display: "flex", gap: 5 } },
            h("input", {
              className: "lv-input",
              style: { height: 30, fontSize: 12, borderRadius: 8, flex: 1 },
              placeholder: "New playlist name…",
              value: newPlName,
              onChange: (e) => setNewPlName(e.target.value),
              onKeyDown: async (e) => {
                if (e.key === "Enter" && newPlName.trim() && !creatingPl) {
                  setCreatingPl(true);
                  try {
                    await createPlaylistAndAdd(newPlName, uris);
                    onClose();
                  } finally {
                    setCreatingPl(false);
                  }
                }
              },
            }),
            h(
              "button",
              {
                className: "lv-btn lv-btn-primary lv-btn-sm",
                style: { height: 30, padding: "0 10px" },
                disabled: !newPlName.trim() || creatingPl,
                onClick: async () => {
                  setCreatingPl(true);
                  try {
                    await createPlaylistAndAdd(newPlName, uris);
                    onClose();
                  } finally {
                    setCreatingPl(false);
                  }
                },
              },
              h(Icon, { name: "plus", size: 13 })
            )
          ),
          h("div", { className: "lv-menu-sep" }),
          h(
            "div",
            { className: "lv-submenu-list" },
            loadingPl && h("div", { style: { padding: "12px", fontSize: 12, color: "var(--lv-subtext)" } }, "Loading playlists…"),
            !loadingPl &&
              filteredPl.length === 0 &&
              h("div", { style: { padding: "12px", fontSize: 12, color: "var(--lv-subtext)" } }, "No matching playlists."),
            filteredPl.map((pl) =>
              h(
                "button",
                {
                  key: pl.uri,
                  className: "lv-menu-item",
                  onClick: async () => {
                    onClose();
                    try {
                      await addUrisToPlaylist(pl.uri, pl.name, uris);
                    } catch (err) {
                      notify(`Could not add to playlist: ${err.message}`, true);
                    }
                  },
                },
                h(
                  "div",
                  { className: "lv-combo-avatar" },
                  h(SafeArt, { src: pl.image || null, iconName: "music", iconSize: 12 })
                ),
                h("span", { className: "lv-truncate", style: { flex: 1 } }, pl.name),
                pl.trackCount !== null && h("span", { className: "lv-combo-meta" }, pl.trackCount)
              )
            )
          )
        )
    );
  }

  // ---------------------------------------------------------------------------
  // Tag / Metadata Editor Modal (with Searchable Comboboxes & Cover Art Finder)
  // ---------------------------------------------------------------------------
  function TagEditorModal({ mode, tracks, library, onClose, onSaved }) {
    const React = getReact();
    const h = React.createElement;
    const isBatch = mode === "batch";
    const first = tracks[0] || {};

    const [title, setTitle] = React.useState(isBatch ? "" : first.title || "");
    const [artist, setArtist] = React.useState(isBatch ? "" : first.artist || "");
    const initialAlbum = isBatch
      ? ""
      : ["singles", "single"].includes((first.album || "").trim().toLowerCase())
      ? "Single"
      : first.album === "Unknown Album"
      ? ""
      : first.album || "";
    const [album, setAlbum] = React.useState(initialAlbum);
    const [albumArtist, setAlbumArtist] = React.useState(isBatch ? "" : first.album_artist || "");
    const [year, setYear] = React.useState(isBatch ? "" : first.year || "");
    const [genre, setGenre] = React.useState(isBatch ? "" : first.genre || "");
    const [trackNumber, setTrackNumber] = React.useState(isBatch ? "" : String(first.track_number || ""));
    const [discNumber, setDiscNumber] = React.useState(isBatch ? "" : String(first.disc_number || ""));
    const [autoTrackNumbers, setAutoTrackNumbers] = React.useState(false);
    const [artworkUrl, setArtworkUrl] = React.useState("");
    const [fallbackArtworkUrl, setFallbackArtworkUrl] = React.useState("");
    const [artworkBase64, setArtworkBase64] = React.useState("");
    const [artQuery, setArtQuery] = React.useState("");
    const [artResults, setArtResults] = React.useState([]);
    const [searchingArt, setSearchingArt] = React.useState(false);
    const [saving, setSaving] = React.useState(false);

    const artistOptions = React.useMemo(() => {
      const seen = new Set();
      const out = [];
      for (const a of library.artists || []) {
        if (!a.name || a.name === "Unknown Artist") continue;
        const lk = a.name.toLowerCase();
        if (seen.has(lk)) continue;
        seen.add(lk);
        out.push({
          value: a.name,
          artworkUrl: a.portrait_url || a.artwork_url,
          meta: plural(a.track_count, "track"),
        });
      }
      // Also include any artists currently entered on this track so Album Artist can pick them immediately
      for (const name of splitArtistString(artist)) {
        const lk = name.toLowerCase();
        if (!seen.has(lk)) {
          seen.add(lk);
          out.unshift({ value: name, artworkUrl: null, meta: "Current" });
        }
      }
      return out;
    }, [library.artists, artist]);

    const albumOptions = React.useMemo(() => {
      const realAlbums = (library.albums || [])
        .filter((a) => a.name && !["unknown album", "singles", "single"].includes(a.name.trim().toLowerCase()))
        .map((a) => ({
          value: a.name,
          sub: a.artist !== "Unknown Artist" ? a.artist : "",
          artworkUrl: a.artwork_url,
          meta: plural(a.track_count, "track"),
        }));
      return [
        { value: "Single", sub: "Standalone track (not shown as an album)", artworkUrl: null, meta: "Single" },
        ...realAlbums,
      ];
    }, [library.albums]);
    const isMarkedSingle = ["single", "singles"].includes((album || "").trim().toLowerCase());

    const genreOptions = React.useMemo(() => {
      const counts = new Map();
      for (const t of library.tracks || []) {
        const g = (t.genre || "").trim();
        if (g) counts.set(g, (counts.get(g) || 0) + 1);
      }
      return Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([g, c]) => ({ value: g, meta: String(c) }));
    }, [library.tracks]);

    function handleArtistChange(next) {
      const prevParts = splitArtistString(artist);
      const nextParts = splitArtistString(next);
      setArtist(next);
      if (
        !isBatch &&
        nextParts.length > 0 &&
        (!albumArtist || albumArtist === "Unknown Artist" || albumArtist === prevParts[0] || albumArtist === artist)
      ) {
        setAlbumArtist(nextParts[0]);
      }
    }

    function handleArtFile(e) {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        setArtworkBase64(String(reader.result || ""));
        setArtworkUrl("");
        setFallbackArtworkUrl("");
      };
      reader.readAsDataURL(file);
    }

    async function handleSearchArt(customQ) {
      const primaryArt =
        (albumArtist && albumArtist !== "Unknown Artist" ? albumArtist : "") ||
        splitArtistString(artist)[0] ||
        "";
      const q = (customQ ?? artQuery).trim() || [
        primaryArt,
        album && album !== "Unknown Album" ? album : title,
      ]
        .filter(Boolean)
        .join(" ")
        .trim();
      if (!q) return notify("Enter a cover art search (e.g. 'Turbo Grafx 16')", true);
      setSearchingArt(true);
      try {
        const params = new URLSearchParams({
          q,
          title: title || "",
          artist: primaryArt,
          album: album || "",
          manual: "1",
          limit: "8",
        });
        const res = await api(`/api/artwork/search?${params.toString()}`);
        setArtResults(res.results || []);
        if (!(res.results || []).length) notify("No matching cover art found across Web, Genius, iTunes & Deezer");
      } catch (err) {
        notify(err.message, true);
      } finally {
        setSearchingArt(false);
      }
    }

    async function handleSave() {
      setSaving(true);
      try {
        const cleanArtists = splitArtistString(artist);
        const finalArtistStr = cleanArtists.length ? cleanArtists.join(", ") : artist.trim();
        const finalAlbumArtist = albumArtist.trim() || cleanArtists[0] || finalArtistStr;
        if (isBatch) {
          const tags = {};
          if (finalArtistStr) tags.artist = finalArtistStr;
          if (album.trim()) tags.album = album.trim();
          if (albumArtist.trim()) tags.album_artist = albumArtist.trim();
          if (year.trim()) tags.year = year.trim();
          if (genre.trim()) tags.genre = genre.trim();
          if (autoTrackNumbers) tags.auto_track_numbers = true;
          await api("/api/tracks/batch-edit", {
            method: "POST",
            body: JSON.stringify({
              track_ids: tracks.map((t) => t.id),
              tags,
              artwork_url: artworkUrl.trim() || null,
              fallback_artwork_url: fallbackArtworkUrl.trim() || null,
              artwork_base64: artworkBase64 || null,
            }),
          });
          notify(`Updated ${plural(tracks.length, "track")}`);
        } else {
          await api(`/api/tracks/${encodeURIComponent(first.id)}`, {
            method: "PATCH",
            body: JSON.stringify({
              tags: {
                title,
                artist: finalArtistStr,
                album,
                album_artist: finalAlbumArtist,
                year,
                genre,
                track_number: Number(trackNumber) || 0,
                disc_number: Number(discNumber) || 0,
              },
              artwork_url: artworkUrl.trim() || null,
              fallback_artwork_url: fallbackArtworkUrl.trim() || null,
              artwork_base64: artworkBase64 || null,
            }),
          });
          notify(`Saved tags for "${title || first.title}"`);
        }
        onSaved();
        onClose();
      } catch (err) {
        notify(err.message, true);
      } finally {
        setSaving(false);
      }
    }

    return h(
      Portal,
      null,
      h(
        "div",
        { className: "lv-modal-backdrop", onClick: (e) => e.target === e.currentTarget && onClose() },
        h(
          "div",
          { className: "lv-sheet lv-modal" },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 } },
            h(
              "div",
              null,
              h("h2", { style: { margin: 0, fontSize: 19 } }, isBatch ? `Edit ${plural(tracks.length, "Track")}` : "Edit Track"),
              h(
                "div",
                { style: { fontSize: 12, color: "var(--lv-subtext)", marginTop: 3 } },
                isBatch ? "Blank fields keep each track's existing metadata." : first.filename
              )
            ),
            h("button", { className: "lv-btn lv-btn-icon", onClick: onClose }, h(Icon, { name: "close" }))
          ),
          h(
            "div",
            { className: "lv-form-grid" },
            !isBatch &&
              h(
                "div",
                { className: "lv-field", style: { gridColumn: "1 / -1" } },
                h("label", null, "Title"),
                h("input", { className: "lv-input", value: title, onChange: (e) => setTitle(e.target.value) })
              ),
            h(
              "div",
              { className: "lv-field", style: { gridColumn: "1 / -1" } },
              h("label", null, "Artists (pick multiple or type & press Enter)"),
              h(MultiArtistCombobox, {
                value: artist,
                onChange: handleArtistChange,
                options: artistOptions,
                placeholder: isBatch ? "Pick or type artists…" : "Add artists (e.g. Alicia Keys, Kanye West, Travis Scott)…",
              })
            ),
            h(
              "div",
              { className: "lv-field" },
              h(
                "div",
                { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 } },
                h("label", { style: { marginBottom: 0 } }, "Album"),
                h(
                  "button",
                  {
                    type: "button",
                    className: `lv-pill ${isMarkedSingle ? "active" : ""}`,
                    style: { height: 22, padding: "0 9px", fontSize: 11 },
                    onClick: () => setAlbum(isMarkedSingle ? "" : "Single"),
                  },
                  isMarkedSingle ? "Single ✓" : "Mark as Single"
                )
              ),
              h(SearchableCombobox, {
                value: album,
                onChange: setAlbum,
                options: albumOptions,
                placeholder: isBatch ? "Pick album or Single…" : "Pick album, type new, or mark Single…",
                roundAvatar: false,
                iconName: "album",
              })
            ),
            h(
              "div",
              { className: "lv-field" },
              h("label", null, "Album Artist (Primary Grouping)"),
              h(SearchableCombobox, {
                value: albumArtist,
                onChange: setAlbumArtist,
                options: artistOptions,
                placeholder: isBatch ? "Keep existing" : "Canonical primary artist…",
                roundAvatar: true,
                iconName: "artist",
              })
            ),
            h(
              "div",
              { className: "lv-field" },
              h("label", null, "Year"),
              h("input", { className: "lv-input", placeholder: "2026", value: year, onChange: (e) => setYear(e.target.value) })
            ),
            h(
              "div",
              { className: "lv-field" },
              h("label", null, "Genre"),
              h(SearchableCombobox, {
                value: genre,
                onChange: setGenre,
                options: genreOptions,
                placeholder: "Optional",
                iconName: "music",
              })
            ),
            !isBatch &&
              h(
                "div",
                { className: "lv-field" },
                h("label", null, "Track #"),
                h("input", { className: "lv-input", type: "number", min: 0, value: trackNumber, onChange: (e) => setTrackNumber(e.target.value) })
              ),
            !isBatch &&
              h(
                "div",
                { className: "lv-field" },
                h("label", null, "Disc #"),
                h("input", { className: "lv-input", type: "number", min: 0, value: discNumber, onChange: (e) => setDiscNumber(e.target.value) })
              )
          ),
          isBatch &&
            h(
              "label",
              { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 14, fontSize: 13, cursor: "pointer" } },
              h("input", { type: "checkbox", checked: autoTrackNumbers, onChange: (e) => setAutoTrackNumbers(e.target.checked) }),
              "Auto-number tracks sequentially (1 … N)"
            ),
          h(
            "div",
            { style: { marginBottom: 18 } },
            h(
              "div",
              { style: { fontSize: 11.5, fontWeight: 600, color: "var(--lv-subtext)", marginBottom: 6 } },
              ["", "unknown album", "single", "singles"].includes((album || "").trim().toLowerCase())
                ? "Cover Artwork (Single — unique to this track · auto square-cropped)"
                : "Cover Artwork (shared across every track in this album · auto square-cropped)"
            ),
            h(
              "div",
              { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 8 } },
              h("input", {
                className: "lv-input",
                style: { flex: 1, minWidth: 180 },
                placeholder: "Search cover art (e.g. Turbo Grafx 16, Yandhi)…",
                value: artQuery,
                onChange: (e) => setArtQuery(e.target.value),
                onKeyDown: (e) => e.key === "Enter" && handleSearchArt(),
              }),
              h(
                "button",
                { type: "button", className: "lv-btn lv-btn-sm", disabled: searchingArt, onClick: () => handleSearchArt() },
                h(Icon, { name: "image", size: 13 }),
                searchingArt ? "Searching…" : "Find Art"
              ),
              h(
                "label",
                { className: "lv-btn lv-btn-sm", style: { cursor: "pointer" } },
                artworkBase64 ? "Image Selected ✓" : "Upload",
                h("input", { type: "file", accept: "image/*", style: { display: "none" }, onChange: handleArtFile })
              )
            ),
            h("input", {
              className: "lv-input",
              style: { height: 32, fontSize: 12 },
              placeholder: "Or paste direct image URL…",
              value: artworkUrl,
              onChange: (e) => {
                setArtworkUrl(e.target.value);
                setFallbackArtworkUrl("");
                setArtworkBase64("");
              },
            }),
            artResults.length > 0 &&
              h(
                "div",
                { className: "lv-art-grid" },
                artResults.map((a, idx) =>
                  h(
                    "button",
                    {
                      key: a.url,
                      type: "button",
                      className: `lv-art-pick ${artworkUrl === a.url ? "selected" : ""}`,
                      style: { position: "relative" },
                      title: `${a.label || a.album} (${a.source || "Web"} · Score ${a.score || ""})`,
                      onClick: () => {
                        setArtworkUrl(a.url);
                        setFallbackArtworkUrl(a.thumb || "");
                        setArtworkBase64("");
                      },
                    },
                    h("span", { className: "lv-art-choice-badge" }, `#${a.rank || idx + 1}`),
                    h("img", { src: a.thumb || a.url, alt: a.album || a.title }),
                    h("div", { className: "lv-truncate", style: { fontSize: 10.5, marginTop: 4, fontWeight: 600 } }, a.album || a.title),
                    h("div", { className: "lv-truncate", style: { fontSize: 9.5, color: "var(--lv-subtext)" } }, `${a.source || "Web"}${a.score ? ` · ${a.score}%` : ""}`)
                  )
                )
              )
          ),
          h(
            "div",
            { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
            h("button", { className: "lv-btn lv-btn-ghost", onClick: onClose }, "Cancel"),
            h("button", { className: "lv-btn lv-btn-primary", disabled: saving, onClick: handleSave }, saving ? "Saving…" : "Save")
          )
        )
      )
    );
  }

  // ---------------------------------------------------------------------------
  // AI Auto-Tag & Review Diff Modal (Hints, Ranked Metadata Choices & Ranked Cover Art)
  // ---------------------------------------------------------------------------
  function AiCleanupModal({ initialTracks, initialMode, library, onOpenSettings, onClose, onApplied }) {
    const React = getReact();
    const h = React.createElement;

    const [scope, setScope] = React.useState(initialTracks?.length ? "selected" : initialMode || "needs_meta");
    const [fetchArt, setFetchArt] = React.useState(true);
    const [userHint, setUserHint] = React.useState("");
    const [trackHints, setTrackHints] = React.useState({}); // { [id]: string }
    const [aiStatus, setAiStatus] = React.useState(null);
    const [running, setRunning] = React.useState(false);
    const [rerunningId, setRerunningId] = React.useState(null);
    const [applying, setApplying] = React.useState(false);
    const [report, setReport] = React.useState(null);

    // Interactive per-track selections
    const [approved, setApproved] = React.useState({});
    const [selectedRank, setSelectedRank] = React.useState({}); // { [id]: candidateIndex }
    const [editedTags, setEditedTags] = React.useState({}); // { [id]: { title, artist, album, album_artist, year, genre } }
    const [selectedArt, setSelectedArt] = React.useState({}); // { [id]: url | null }
    const [customArtList, setCustomArtList] = React.useState({}); // { [id]: ArtCandidate[] }
    const [artSearchText, setArtSearchText] = React.useState({}); // { [id]: string }
    const [artSearchingId, setArtSearchingId] = React.useState(null);
    const [expandedEdit, setExpandedEdit] = React.useState({}); // { [id]: bool }
    const [approvedAliases, setApprovedAliases] = React.useState({});

    React.useEffect(() => {
      api("/api/ai/status")
        .then((r) => setAiStatus(r.status))
        .catch(() => {});
    }, []);

    function hydrateSelections(results, mergeIntoExisting = false) {
      setApproved((prev) => {
        const next = mergeIntoExisting ? { ...prev } : {};
        for (const item of results) {
          if (item.has_changes) next[item.id] = true;
        }
        return next;
      });
      setSelectedRank((prev) => {
        const next = mergeIntoExisting ? { ...prev } : {};
        for (const item of results) next[item.id] = 0;
        return next;
      });
      setEditedTags((prev) => {
        const next = mergeIntoExisting ? { ...prev } : {};
        for (const item of results) next[item.id] = { ...item.suggested };
        return next;
      });
      setSelectedArt((prev) => {
        const next = mergeIntoExisting ? { ...prev } : {};
        for (const item of results) next[item.id] = item.suggested_artwork_url || null;
        return next;
      });
    }

    const runAnalysis = React.useCallback(
      async (overrideScope, overrideHint) => {
        const useScope = overrideScope || scope;
        const useHint = overrideHint !== undefined ? overrideHint : userHint;
        setRunning(true);
        setReport(null);
        try {
          const payload = {
            mode: useScope,
            track_ids: useScope === "selected" ? (initialTracks || []).map((t) => t.id) : undefined,
            use_ai: true,
            use_music_db: true,
            fetch_artwork: fetchArt,
            user_hint: useHint.trim(),
            track_hints: trackHints,
          };
          const res = await api("/api/metadata/analyze", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          setReport(res);
          setAiStatus(res.ai_status || aiStatus);
          hydrateSelections(res.results || [], false);
          const nextAl = {};
          for (const al of res.suggested_aliases || []) {
            nextAl[al.alias.toLowerCase()] = true;
          }
          setApprovedAliases(nextAl);
        } catch (err) {
          notify(`Analysis failed: ${err.message}`, true);
        } finally {
          setRunning(false);
        }
      },
      [scope, initialTracks, fetchArt, userHint, trackHints, aiStatus]
    );

    // Re-run AI on a single track with a specific user hint
    async function rerunSingleTrack(item) {
      const hint = (trackHints[item.id] || "").trim() || userHint.trim();
      setRerunningId(item.id);
      try {
        const res = await api("/api/metadata/analyze", {
          method: "POST",
          body: JSON.stringify({
            mode: "selected",
            track_ids: [item.id],
            use_ai: true,
            use_music_db: true,
            fetch_artwork: fetchArt,
            user_hint: userHint.trim(),
            track_hints: hint ? { [item.id]: hint } : {},
          }),
        });
        const updated = (res.results || [])[0];
        if (updated) {
          setReport((prev) =>
            prev
              ? {
                  ...prev,
                  results: (prev.results || []).map((r) => (r.id === item.id ? updated : r)),
                  ai_error: res.ai_error || null,
                }
              : res
          );
          hydrateSelections([updated], true);
          setCustomArtList((prev) => {
            const copy = { ...prev };
            delete copy[item.id];
            return copy;
          });
          notify(`Updated suggestions for "${updated.suggested?.title || item.filename}"`);
        }
      } catch (err) {
        notify(`Re-analyze failed: ${err.message}`, true);
      } finally {
        setRerunningId(null);
      }
    }

    async function searchTrackArt(item, customQuery, overrideTags = null) {
      const tags = overrideTags || editedTags[item.id] || item.suggested;
      const q =
        (customQuery ?? artSearchText[item.id] ?? "").trim() ||
        `${tags.album_artist || tags.artist || ""} ${tags.album && tags.album !== "Unknown Album" ? tags.album : tags.title || ""}`.trim();
      if (!q) return;
      setArtSearchingId(item.id);
      try {
        const params = new URLSearchParams({
          q,
          title: tags.title || "",
          artist: tags.album_artist || tags.artist || "",
          album: tags.album || "",
          release_type: item.release_type || "unreleased",
          manual: "1",
          limit: "6",
        });
        const res = await api(`/api/artwork/search?${params.toString()}`);
        const found = res.results || [];
        setCustomArtList((prev) => ({ ...prev, [item.id]: found }));
        if (found.length && found[0].score >= 55) {
          setSelectedArt((prev) => ({ ...prev, [item.id]: found[0].url }));
          setApproved((prev) => ({ ...prev, [item.id]: true }));
        } else if (!found.length) {
          notify("No cover art found for that query");
        }
      } catch (err) {
        notify(err.message, true);
      } finally {
        setArtSearchingId(null);
      }
    }

    function pickRankedCandidate(item, candIdx) {
      const cand = (item.candidates || [])[candIdx];
      if (!cand) return;
      setSelectedRank((prev) => ({ ...prev, [item.id]: candIdx }));
      const nextTags = {
        title: cand.title || item.suggested.title,
        artist: cand.artist || item.suggested.artist,
        album: cand.album || item.suggested.album,
        album_artist: cand.album_artist || item.suggested.album_artist,
        year: cand.year ?? "",
        genre: cand.genre ?? "",
      };
      setEditedTags((prev) => ({ ...prev, [item.id]: nextTags }));
      setApproved((prev) => ({ ...prev, [item.id]: true }));
      // Refresh cover art to match the newly chosen candidate's album/query
      if (fetchArt && (cand.artwork_query || cand.album)) {
        searchTrackArt(
          { ...item, release_type: cand.release_type || item.release_type },
          cand.artwork_query || `${nextTags.album_artist} ${nextTags.album}`,
          nextTags
        );
      }
    }

    // Auto-run immediately when launched for specific tracks
    React.useEffect(() => {
      if (initialTracks?.length) {
        runAnalysis("selected", "");
      }
    }, []);

    function computeEffectiveDiffFields(item) {
      const chosen = editedTags[item.id] || item.suggested;
      const fields = ["title", "artist", "album", "album_artist", "year", "genre"].filter(
        (f) => String(chosen[f] || "").trim() !== String(item.current[f] || "").trim()
      );
      if (selectedArt[item.id]) fields.push("artwork");
      return fields;
    }

    async function handleApply() {
      if (!report) return;
      const items = (report.results || [])
        .filter((r) => approved[r.id] && computeEffectiveDiffFields(r).length > 0)
        .map((r) => {
          const chosenUrl = selectedArt[r.id] || null;
          const allCands = customArtList[r.id] || r.artwork_candidates || [];
          const matchedArt = chosenUrl ? allCands.find((c) => c.url === chosenUrl) : null;
          return {
            id: r.id,
            tags: editedTags[r.id] || r.suggested,
            artwork_url: chosenUrl,
            fallback_artwork_url: matchedArt?.thumb || null,
          };
        });
      const saveAliases = (report.suggested_aliases || []).filter((al) => approvedAliases[al.alias.toLowerCase()]);
      if (!items.length && !saveAliases.length) {
        return notify("Select at least one track change to apply", true);
      }
      setApplying(true);
      try {
        const res = await api("/api/metadata/apply", {
          method: "POST",
          body: JSON.stringify({ items, save_aliases: saveAliases }),
        });
        notify(`Updated ${plural(res.updated_count || 0, "track")}${res.errors?.length ? ` (${res.errors.length} failed)` : ""}`);
        onApplied();
        onClose();
      } catch (err) {
        notify(err.message, true);
      } finally {
        setApplying(false);
      }
    }

    // When analyzing specific selected tracks (or with a hint), show every analyzed track so user can always refine/pick art
    const allResults = report?.results || [];
    const displayItems =
      scope === "selected" || userHint.trim()
        ? allResults
        : allResults.filter((r) => r.has_changes || computeEffectiveDiffFields(r).length > 0);
    const approvedCount = displayItems.filter((r) => approved[r.id] && computeEffectiveDiffFields(r).length > 0).length;

    return h(
      Portal,
      null,
      h(
        "div",
        { className: "lv-modal-backdrop", onClick: (e) => e.target === e.currentTarget && onClose() },
        h(
          "div",
          { className: "lv-sheet lv-modal lv-modal-wide" },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, marginBottom: 14 } },
            h(
              "div",
              null,
              h("h2", { style: { margin: 0, fontSize: 19, display: "flex", alignItems: "center", gap: 8 } }, h(Icon, { name: "sparkles", size: 17 }), "AI Metadata & Consistency Assistant"),
              h(
                "div",
                { style: { fontSize: 12, color: "var(--lv-subtext)", marginTop: 4, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } },
                h("span", null, aiStatus?.detail || "Checking available AI providers (Groq, OpenRouter, Gemini, Ollama) + Genius/iTunes/Deezer…"),
                aiStatus?.rate_limit &&
                  (aiStatus.rate_limit.cooldown_sec > 0 || aiStatus.rate_limit.cache_hits > 0) &&
                  h(
                    "span",
                    {
                      style: {
                        fontSize: 11,
                        padding: "1px 7px",
                        borderRadius: 999,
                        background: aiStatus.rate_limit.cooldown_sec > 0 ? "rgba(255, 159, 10, 0.16)" : "var(--lv-surface)",
                        color: aiStatus.rate_limit.cooldown_sec > 0 ? "var(--lv-warn)" : "var(--lv-subtext)",
                      },
                    },
                    aiStatus.rate_limit.cooldown_sec > 0
                      ? `Rate-limit cooldown ${Math.ceil(aiStatus.rate_limit.cooldown_sec)}s`
                      : `${aiStatus.rate_limit.cache_hits} cache hits`
                  )
              )
            ),
            h("button", { className: "lv-btn lv-btn-icon", onClick: onClose }, h(Icon, { name: "close" }))
          ),

          // Provider status / quick link to Settings if no AI configured yet
          aiStatus &&
            !aiStatus.ready &&
            h(
              "div",
              { className: "lv-banner", style: { padding: "10px 14px", marginBottom: 12 } },
              h(
                "div",
                { style: { fontSize: 12.5, flex: 1 } },
                h("strong", null, "Running in Zero-Key Mode (Rules + Genius + MusicBrainz + iTunes). "),
                "Add a free Groq / Gemini / OpenRouter key or run Ollama locally in Settings for smarter leak & live-session identification."
              ),
              h(
                "button",
                {
                  className: "lv-btn lv-btn-sm",
                  onClick: () => {
                    onClose();
                    onOpenSettings();
                  },
                },
                "Configure AI…"
              )
            ),

          // User Hint / Guidance Bar for the AI
          h(
            "div",
            { className: "lv-hint-box" },
            h("input", {
              className: "lv-input",
              style: { flex: 1, height: 34, fontSize: 12.5 },
              placeholder: "Hint for AI (optional) — e.g. \"Kanye West Yandhi unreleased leaks (2018)\" or \"Frank Ocean Lonny Breaux mixtape\"",
              value: userHint,
              onChange: (e) => setUserHint(e.target.value),
              onKeyDown: (e) => e.key === "Enter" && !running && runAnalysis(),
            }),
            userHint &&
              h("button", { type: "button", className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => setUserHint("") }, "Clear")
          ),

          // Scope controls
          h(
            "div",
            { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 12 } },
            h(
              "div",
              { className: "lv-filter-pills" },
              initialTracks?.length > 0 &&
                h("button", { className: `lv-pill ${scope === "selected" ? "active" : ""}`, onClick: () => setScope("selected") }, `Selected (${initialTracks.length})`),
              h("button", { className: `lv-pill ${scope === "needs_meta" ? "active" : ""}`, onClick: () => setScope("needs_meta") }, `Needs Tags (${library.stats?.needs_metadata || 0})`),
              h("button", { className: `lv-pill ${scope === "all" ? "active" : ""}`, onClick: () => setScope("all") }, `All Tracks (${library.stats?.track_count || 0})`)
            ),
            h(
              "div",
              { style: { display: "flex", alignItems: "center", gap: 10 } },
              h(
                "label",
                { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, cursor: "pointer" } },
                h("input", { type: "checkbox", checked: fetchArt, onChange: (e) => setFetchArt(e.target.checked) }),
                "Fetch ranked cover art"
              ),
              h(
                "button",
                { className: "lv-btn lv-btn-primary lv-btn-sm", disabled: running, onClick: () => runAnalysis() },
                h(Icon, { name: "sparkles", size: 13 }),
                running ? "Analyzing…" : report ? "Re-Analyze" : "Analyze"
              )
            )
          ),

          report?.ai_error &&
            h(
              "div",
              { className: "lv-banner", style: { borderColor: "var(--lv-warn)", fontSize: 12.5 } },
              `AI provider returned an error (${report.ai_error}). Fell back to local rules + Genius/iTunes.`
            ),

          running &&
            h("div", { className: "lv-empty", style: { padding: "40px 16px" } }, "Analyzing tags, generating ranked choices & fetching Genius / iTunes / Deezer cover art…"),

          !running &&
            report &&
            h(
              "div",
              null,
              h(
                "div",
                { style: { display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, color: "var(--lv-subtext)" } },
                h(
                  "span",
                  null,
                  `Showing ${plural(displayItems.length, "track")} of ${allResults.length}` +
                    (report.ai_used ? ` · Powered by ${report.ai_provider} (${report.ai_model})` : " · Powered by Rules + Genius + MusicBrainz + iTunes")
                ),
                displayItems.length > 0 &&
                  h(
                    "div",
                    { style: { display: "flex", gap: 6 } },
                    h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => { const m = {}; displayItems.forEach((x) => (m[x.id] = true)); setApproved(m); } }, "Select All"),
                    h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => setApproved({}) }, "None")
                  )
              ),

              (report.suggested_aliases || []).length > 0 &&
                h(
                  "div",
                  { className: "lv-banner lv-banner-accent", style: { marginTop: 10, marginBottom: 4, padding: "10px 14px" } },
                  h(
                    "div",
                    { style: { fontSize: 12.5 } },
                    h("div", { style: { fontWeight: 600, marginBottom: 4 } }, "Discovered Artist Aliases (save permanently):"),
                    h(
                      "div",
                      { style: { display: "flex", flexWrap: "wrap", gap: 10 } },
                      report.suggested_aliases.map((al) =>
                        h(
                          "label",
                          { key: al.alias, style: { display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" } },
                          h("input", {
                            type: "checkbox",
                            checked: Boolean(approvedAliases[al.alias.toLowerCase()]),
                            onChange: (e) => setApprovedAliases({ ...approvedAliases, [al.alias.toLowerCase()]: e.target.checked }),
                          }),
                          `${al.alias} → ${al.canonical}`
                        )
                      )
                    )
                  )
                ),

              displayItems.length === 0
                ? h("div", { className: "lv-empty", style: { padding: "36px 16px" } }, "No tag changes suggested — add a hint above if you want to guide the AI.")
                : h(
                    "div",
                    { className: "lv-diff-list" },
                    displayItems.map((item) => {
                      const checked = Boolean(approved[item.id]);
                      const chosenTags = editedTags[item.id] || item.suggested;
                      const chosenArt = selectedArt[item.id] ?? null;
                      const effFields = computeEffectiveDiffFields(item);
                      const activeRankIdx = selectedRank[item.id] || 0;
                      const metaCands = item.candidates || [];
                      const artCands = customArtList[item.id] || item.artwork_candidates || [];
                      const isEditing = Boolean(expandedEdit[item.id]);
                      const isRerunning = rerunningId === item.id;

                      return h(
                        "div",
                        { key: item.id, className: `lv-diff-card ${checked ? "selected" : ""}` },
                        h("input", {
                          type: "checkbox",
                          style: { marginTop: 4 },
                          checked,
                          onChange: (e) => setApproved({ ...approved, [item.id]: e.target.checked }),
                        }),
                        h(
                          "div",
                          { className: "lv-track-thumb", style: { width: 52, height: 52 } },
                          h(SafeArt, {
                            src: chosenArt || (item.current_artwork_url ? `${API_BASE}${item.current_artwork_url}` : null),
                            iconSize: 18,
                          })
                        ),
                        h(
                          "div",
                          { style: { flex: 1, minWidth: 0 } },
                          h(
                            "div",
                            { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
                            h(
                              "div",
                              { style: { display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 } },
                              h("span", { style: { fontWeight: 600, fontSize: 13.5 } }, chosenTags.title || item.current.title),
                              h("span", { className: "lv-badge lv-badge-accent" }, item.confidence),
                              item.release_type && item.release_type !== "official" && h("span", { className: "lv-badge lv-badge-dup" }, item.release_type),
                              h("span", { style: { fontSize: 11.5, color: "var(--lv-subtext)" } }, item.reason)
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                className: "lv-btn lv-btn-sm lv-btn-ghost",
                                style: { height: 24, padding: "0 9px", fontSize: 11 },
                                onClick: () => setExpandedEdit((prev) => ({ ...prev, [item.id]: !prev[item.id] })),
                              },
                              isEditing ? "Hide Hint / Edit" : "Hint / Edit"
                            )
                          ),

                          // Ranked AI Metadata Candidates (#1, #2, #3)
                          metaCands.length > 1 &&
                            h(
                              "div",
                              { className: "lv-rank-pills" },
                              metaCands.map((cand, cIdx) =>
                                h(
                                  "button",
                                  {
                                    key: `${item.id}-c-${cIdx}`,
                                    type: "button",
                                    className: `lv-rank-pill ${activeRankIdx === cIdx ? "active" : ""}`,
                                    title: cand.reason || cand.label,
                                    onClick: () => pickRankedCandidate(item, cIdx),
                                  },
                                  h("span", { className: "lv-rank-num" }, `#${cand.rank || cIdx + 1}`),
                                  h("span", null, cand.label || `${cand.artist} · ${cand.album}`)
                                )
                              )
                            ),

                          // Field Before -> After diffs
                          effFields
                            .filter((f) => f !== "artwork")
                            .map((field) =>
                              h(
                                "div",
                                { key: field, className: "lv-diff-row" },
                                h("span", { style: { textTransform: "uppercase", fontSize: 10.5, fontWeight: 600, color: "var(--lv-subtext)", minWidth: 74 } }, field.replace("_", " ")),
                                h("span", { className: "lv-diff-old" }, item.current[field] || "(empty)"),
                                h("span", { style: { color: "var(--lv-subtext)" } }, "→"),
                                h("span", { className: "lv-diff-new" }, chosenTags[field])
                              )
                            ),

                          // Per-track Hint + Inline Manual Tag Override
                          isEditing &&
                            h(
                              "div",
                              { style: { marginTop: 8 } },
                              h(
                                "div",
                                { style: { display: "flex", gap: 6, marginBottom: 8 } },
                                h("input", {
                                  className: "lv-input",
                                  style: { flex: 1, height: 30, fontSize: 12 },
                                  placeholder: "Track hint — e.g. \"Yandhi 2018 leak by Kanye West\"…",
                                  value: trackHints[item.id] || "",
                                  onChange: (e) => setTrackHints((prev) => ({ ...prev, [item.id]: e.target.value })),
                                  onKeyDown: (e) => e.key === "Enter" && !isRerunning && rerunSingleTrack(item),
                                }),
                                h(
                                  "button",
                                  {
                                    type: "button",
                                    className: "lv-btn lv-btn-primary lv-btn-sm",
                                    style: { height: 30 },
                                    disabled: isRerunning,
                                    onClick: () => rerunSingleTrack(item),
                                  },
                                  isRerunning ? "Thinking…" : "Re-run AI"
                                )
                              ),
                              h(
                                "div",
                                { className: "lv-inline-edit-grid" },
                                ["title", "artist", "album", "album_artist", "year", "genre"].map((field) =>
                                  h(
                                    "div",
                                    { key: field, className: "lv-field" },
                                    h("label", { style: { textTransform: "capitalize" } }, field.replace("_", " ")),
                                    h("input", {
                                      className: "lv-input",
                                      style: { height: 30, fontSize: 12 },
                                      value: chosenTags[field] || "",
                                      onChange: (e) => {
                                        const val = e.target.value;
                                        setEditedTags((prev) => ({
                                          ...prev,
                                          [item.id]: { ...(prev[item.id] || item.suggested), [field]: val },
                                        }));
                                        setApproved((prev) => ({ ...prev, [item.id]: true }));
                                      },
                                    })
                                  )
                                )
                              )
                            ),

                          // Ranked Cover Art Candidate Strip + Custom Cover Search
                          fetchArt &&
                            h(
                              "div",
                              { style: { marginTop: 8 } },
                              h(
                                "div",
                                { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
                                h(
                                  "span",
                                  { style: { fontSize: 10.5, fontWeight: 600, color: "var(--lv-subtext)", textTransform: "uppercase", letterSpacing: "0.04em" } },
                                  artCands.length ? `Cover Art Choices (${artCands.length} ranked)` : "Cover Art"
                                ),
                                h(
                                  "div",
                                  { style: { display: "flex", gap: 5, alignItems: "center" } },
                                  h("input", {
                                    className: "lv-input",
                                    style: { width: 190, height: 26, fontSize: 11.5, padding: "0 8px", borderRadius: 7 },
                                    placeholder: "Search cover (e.g. Yandhi)…",
                                    value: artSearchText[item.id] || "",
                                    onChange: (e) => setArtSearchText((prev) => ({ ...prev, [item.id]: e.target.value })),
                                    onKeyDown: (e) => e.key === "Enter" && searchTrackArt(item),
                                  }),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "lv-btn lv-btn-sm",
                                      style: { height: 26, padding: "0 9px", fontSize: 11 },
                                      disabled: artSearchingId === item.id,
                                      onClick: () => searchTrackArt(item),
                                    },
                                    artSearchingId === item.id ? "…" : "Search"
                                  )
                                )
                              ),
                              artCands.length > 0 &&
                                h(
                                  "div",
                                  { className: "lv-art-strip" },
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: `lv-art-choice ${!chosenArt ? "selected" : ""}`,
                                      onClick: () => setSelectedArt((prev) => ({ ...prev, [item.id]: null })),
                                    },
                                    h(
                                      "div",
                                      {
                                        style: {
                                          width: "100%",
                                          aspectRatio: "1 / 1",
                                          borderRadius: 6,
                                          background: "var(--lv-surface-hover)",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "center",
                                          color: "var(--lv-subtext)",
                                          fontSize: 10.5,
                                          textAlign: "center",
                                          padding: 4,
                                        },
                                      },
                                      item.current_artwork_url ? "Keep Current" : "No Art"
                                    ),
                                    h("div", { className: "lv-art-choice-src" }, "Skip art")
                                  ),
                                  artCands.map((ac, aIdx) =>
                                    h(
                                      "button",
                                      {
                                        key: ac.url,
                                        type: "button",
                                        className: `lv-art-choice ${chosenArt === ac.url ? "selected" : ""}`,
                                        title: `${ac.label} (${ac.source} · ${ac.match_reason} · Score ${ac.score}%)`,
                                        onClick: () => {
                                          setSelectedArt((prev) => ({ ...prev, [item.id]: ac.url }));
                                          setApproved((prev) => ({ ...prev, [item.id]: true }));
                                        },
                                      },
                                      h("span", { className: "lv-art-choice-badge" }, `#${ac.rank || aIdx + 1} · ${ac.score}%`),
                                      h("img", { src: ac.thumb || ac.url, alt: ac.label }),
                                      h("div", { className: "lv-art-choice-src", style: { fontWeight: 600, color: "var(--lv-text)" } }, ac.album || ac.title),
                                      h("div", { className: "lv-art-choice-src" }, ac.source)
                                    )
                                  )
                                )
                            )
                        )
                      );
                    })
                  )
            ),

          h(
            "div",
            { style: { display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 12, borderTop: "1px solid var(--lv-hairline)" } },
            h("button", { className: "lv-btn lv-btn-ghost", onClick: onClose }, "Close"),
            report &&
              displayItems.length > 0 &&
              h(
                "button",
                { className: "lv-btn lv-btn-primary", disabled: applying || approvedCount === 0, onClick: handleApply },
                applying ? "Applying to Files…" : `Apply ${plural(approvedCount, "Change")}`
              )
          )
        )
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Artist Photo Picker Modal (Deezer + Genius + Web Square Portraits + Upload)
  // ---------------------------------------------------------------------------
  function ArtistPhotoModal({ artistName, onClose, onSaved }) {
    const React = getReact();
    const h = React.createElement;
    const [query, setQuery] = React.useState(artistName || "");
    const [results, setResults] = React.useState([]);
    const [searching, setSearching] = React.useState(false);
    const [chosenUrl, setChosenUrl] = React.useState("");
    const [fallbackUrl, setFallbackUrl] = React.useState("");
    const [uploadedB64, setUploadedB64] = React.useState("");
    const [saving, setSaving] = React.useState(false);

    async function doSearch(qOverride) {
      const qVal = (qOverride ?? query).trim() || artistName;
      if (!qVal) return;
      setSearching(true);
      try {
        const params = new URLSearchParams({ name: artistName, q: qVal, limit: "8" });
        const res = await api(`/api/artists/portrait-search?${params.toString()}`);
        setResults(res.results || []);
      } catch (err) {
        notify(err.message, true);
      } finally {
        setSearching(false);
      }
    }

    React.useEffect(() => {
      doSearch(artistName);
    }, [artistName]);

    function handleUpload(e) {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        setUploadedB64(String(reader.result || ""));
        setChosenUrl("");
        setFallbackUrl("");
      };
      reader.readAsDataURL(file);
    }

    async function handleSave() {
      if (!chosenUrl.trim() && !uploadedB64) return notify("Pick a photo, paste a URL, or upload an image", true);
      setSaving(true);
      try {
        await api("/api/artists/portrait", {
          method: "POST",
          body: JSON.stringify({
            artist: artistName,
            artwork_url: chosenUrl.trim() || null,
            fallback_artwork_url: fallbackUrl.trim() || null,
            artwork_base64: uploadedB64 || null,
          }),
        });
        notify(`Updated artist photo for "${artistName}"`);
        onSaved();
        onClose();
      } catch (err) {
        notify(err.message, true);
      } finally {
        setSaving(false);
      }
    }

    return h(
      Portal,
      null,
      h(
        "div",
        { className: "lv-modal-backdrop", onClick: (e) => e.target === e.currentTarget && onClose() },
        h(
          "div",
          { className: "lv-sheet lv-modal" },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 } },
            h(
              "div",
              null,
              h("h2", { style: { margin: 0, fontSize: 19 } }, `Artist Photo — ${artistName}`),
              h("div", { style: { fontSize: 12, color: "var(--lv-subtext)", marginTop: 3 } }, "Deezer · Genius · Web Portraits (auto square-cropped & cached locally)")
            ),
            h("button", { className: "lv-btn lv-btn-icon", onClick: onClose }, h(Icon, { name: "close" }))
          ),
          h(
            "div",
            { style: { display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" } },
            h("input", {
              className: "lv-input",
              style: { flex: 1, minWidth: 180 },
              placeholder: "Search artist photo…",
              value: query,
              onChange: (e) => setQuery(e.target.value),
              onKeyDown: (e) => e.key === "Enter" && doSearch(),
            }),
            h(
              "button",
              { type: "button", className: "lv-btn lv-btn-sm", disabled: searching, onClick: () => doSearch() },
              h(Icon, { name: "search", size: 13 }),
              searching ? "Searching…" : "Search"
            ),
            h(
              "label",
              { className: "lv-btn lv-btn-sm", style: { cursor: "pointer" } },
              uploadedB64 ? "Uploaded ✓" : "Upload",
              h("input", { type: "file", accept: "image/*", style: { display: "none" }, onChange: handleUpload })
            )
          ),
          h("input", {
            className: "lv-input",
            style: { height: 32, fontSize: 12, marginBottom: 12 },
            placeholder: "Or paste direct image URL…",
            value: chosenUrl,
            onChange: (e) => {
              setChosenUrl(e.target.value);
              setFallbackUrl("");
              setUploadedB64("");
            },
          }),
          searching
            ? h("div", { className: "lv-empty", style: { padding: "28px 12px" } }, "Finding artist portraits…")
            : results.length > 0 &&
                h(
                  "div",
                  { className: "lv-art-grid", style: { marginBottom: 16 } },
                  results.map((item, idx) =>
                    h(
                      "button",
                      {
                        key: item.url,
                        type: "button",
                        className: `lv-art-pick ${chosenUrl === item.url ? "selected" : ""}`,
                        style: { position: "relative" },
                        onClick: () => {
                          setChosenUrl(item.url);
                          setFallbackUrl(item.thumb || "");
                          setUploadedB64("");
                        },
                      },
                      h("span", { className: "lv-art-choice-badge" }, `#${item.rank || idx + 1}`),
                      h("img", { src: item.thumb || item.url, alt: item.label, style: { borderRadius: "50%" } }),
                      h("div", { className: "lv-truncate", style: { fontSize: 10.5, marginTop: 4, fontWeight: 600, textAlign: "center" } }, item.source)
                    )
                  )
                ),
          h(
            "div",
            { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
            h("button", { className: "lv-btn lv-btn-ghost", onClick: onClose }, "Cancel"),
            h("button", { className: "lv-btn lv-btn-primary", disabled: saving, onClick: handleSave }, saving ? "Saving…" : "Save Photo")
          )
        )
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Artist Merge & Alias Manager Modal (e.g. Lonny Breaux -> Frank Ocean)
  // ---------------------------------------------------------------------------
  function ArtistMergeModal({ library, config, prefillSource = "", onClose, onMerged }) {
    const React = getReact();
    const h = React.createElement;
    const [subTab, setSubTab] = React.useState("merge");
    const [selectedSources, setSelectedSources] = React.useState(prefillSource ? [prefillSource] : []);
    const [targetArtist, setTargetArtist] = React.useState("");
    const [saveAlias, setSaveAlias] = React.useState(true);
    const [busy, setBusy] = React.useState(false);

    // Alias editor state
    const [aliases, setAliases] = React.useState(() => ({ ...(config?.artist_aliases || {}) }));
    const [newAliasFrom, setNewAliasFrom] = React.useState("");
    const [newAliasTo, setNewAliasTo] = React.useState("");

    const allArtistNames = React.useMemo(() => {
      const set = new Set();
      for (const a of library.artists || []) {
        if (a.name && a.name !== "Unknown Artist") set.add(a.name);
        for (const rv of a.raw_variants || []) {
          if (rv && rv !== "Unknown Artist") set.add(rv);
        }
      }
      return Array.from(set).sort((a, b) => a.localeCompare(b));
    }, [library.artists]);

    const targetOptions = React.useMemo(
      () =>
        (library.artists || [])
          .filter((a) => a.name && a.name !== "Unknown Artist")
          .map((a) => ({ value: a.name, artworkUrl: a.artwork_url, meta: plural(a.track_count, "track") })),
      [library.artists]
    );

    const suggestions = library.artist_merge_suggestions || [];

    function toggleSource(name) {
      setSelectedSources((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]));
    }

    async function runMerge(sources, target) {
      if (!sources.length || !target.trim()) return notify("Choose at least one source artist and a target artist", true);
      setBusy(true);
      try {
        const res = await api("/api/artists/merge", {
          method: "POST",
          body: JSON.stringify({
            source_artists: sources,
            target_artist: target.trim(),
            save_alias: saveAlias,
          }),
        });
        notify(`Merged into "${target.trim()}" (${plural(res.updated_count || 0, "file")} updated)`);
        if (res.artist_aliases) setAliases(res.artist_aliases);
        setSelectedSources([]);
        setTargetArtist("");
        onMerged();
      } catch (err) {
        notify(err.message, true);
      } finally {
        setBusy(false);
      }
    }

    async function saveAliasesMap(nextMap) {
      setBusy(true);
      try {
        const res = await api("/api/aliases", {
          method: "POST",
          body: JSON.stringify({ artist_aliases: nextMap }),
        });
        setAliases(res.artist_aliases || nextMap);
        notify("Saved artist alias rules");
        onMerged();
      } catch (err) {
        notify(err.message, true);
      } finally {
        setBusy(false);
      }
    }

    return h(
      Portal,
      null,
      h(
        "div",
        { className: "lv-modal-backdrop", onClick: (e) => e.target === e.currentTarget && onClose() },
        h(
          "div",
          { className: "lv-sheet lv-modal" },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 } },
            h(
              "div",
              null,
              h("h2", { style: { margin: 0, fontSize: 19, display: "flex", alignItems: "center", gap: 8 } }, h(Icon, { name: "merge", size: 17 }), "Merge Artists & Aliases"),
              h("div", { style: { fontSize: 12, color: "var(--lv-subtext)", marginTop: 3 } }, "Keep aliases like Lonny Breaux → Frank Ocean unified across all files.")
            ),
            h("button", { className: "lv-btn lv-btn-icon", onClick: onClose }, h(Icon, { name: "close" }))
          ),

          h(
            "div",
            { className: "lv-tabs", style: { marginBottom: 16 } },
            h("button", { className: `lv-tab ${subTab === "merge" ? "active" : ""}`, onClick: () => setSubTab("merge") }, "Merge Artists"),
            h("button", { className: `lv-tab ${subTab === "aliases" ? "active" : ""}`, onClick: () => setSubTab("aliases") }, `Alias Rules (${Object.keys(aliases).length})`)
          ),

          subTab === "merge" &&
            h(
              "div",
              null,
              suggestions.length > 0 &&
                h(
                  "div",
                  { style: { marginBottom: 18 } },
                  h("div", { style: { fontSize: 11.5, fontWeight: 600, color: "var(--lv-subtext)", marginBottom: 8 } }, "Suggested Merges Found in Your Library"),
                  h(
                    "div",
                    { style: { display: "flex", flexDirection: "column", gap: 6 } },
                    suggestions.map((s) =>
                      h(
                        "div",
                        {
                          key: `${s.source}->${s.target}`,
                          style: {
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            padding: "8px 12px",
                            borderRadius: 10,
                            background: "var(--lv-surface)",
                            fontSize: 13,
                          },
                        },
                        h(
                          "div",
                          null,
                          h("strong", null, s.source),
                          " → ",
                          h("strong", { style: { color: "var(--lv-accent)" } }, s.target),
                          h("span", { style: { fontSize: 11.5, color: "var(--lv-subtext)", marginLeft: 8 } }, `${s.reason} · ${plural(s.track_hits, "tag")}`)
                        ),
                        h("button", { className: "lv-btn lv-btn-primary lv-btn-sm", disabled: busy, onClick: () => runMerge([s.source], s.target) }, "Merge")
                      )
                    )
                  )
                ),

              h("div", { style: { fontSize: 11.5, fontWeight: 600, color: "var(--lv-subtext)", marginBottom: 4 } }, "1. Select Artist(s) to Merge"),
              h(
                "div",
                { className: "lv-chip-wrap", style: { maxHeight: 150, overflowY: "auto", padding: "4px 0 12px" } },
                allArtistNames.map((name) =>
                  h(
                    "button",
                    {
                      key: name,
                      type: "button",
                      className: `lv-chip ${selectedSources.includes(name) ? "selected" : ""}`,
                      onClick: () => toggleSource(name),
                    },
                    name
                  )
                )
              ),

              h(
                "div",
                { className: "lv-field", style: { marginBottom: 12 } },
                h("label", null, "2. Merge Into Canonical Artist"),
                h(SearchableCombobox, {
                  value: targetArtist,
                  onChange: setTargetArtist,
                  options: targetOptions,
                  placeholder: "e.g. Frank Ocean",
                  roundAvatar: true,
                  iconName: "artist",
                })
              ),

              h(
                "label",
                { style: { display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, marginBottom: 16, cursor: "pointer" } },
                h("input", { type: "checkbox", checked: saveAlias, onChange: (e) => setSaveAlias(e.target.checked) }),
                "Save as permanent alias rule for future downloads & AI cleanup"
              ),

              h(
                "div",
                { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
                h("button", { className: "lv-btn lv-btn-ghost", onClick: onClose }, "Close"),
                h(
                  "button",
                  {
                    className: "lv-btn lv-btn-primary",
                    disabled: busy || !selectedSources.length || !targetArtist.trim(),
                    onClick: () => runMerge(selectedSources, targetArtist),
                  },
                  busy ? "Merging…" : `Merge ${plural(selectedSources.length, "Artist")}`
                )
              )
            ),

          subTab === "aliases" &&
            h(
              "div",
              null,
              h(
                "div",
                { style: { display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" } },
                h("input", {
                  className: "lv-input",
                  style: { flex: 1, minWidth: 140 },
                  placeholder: "Alias (e.g. Lonny Breaux)",
                  value: newAliasFrom,
                  onChange: (e) => setNewAliasFrom(e.target.value),
                }),
                h("input", {
                  className: "lv-input",
                  style: { flex: 1, minWidth: 140 },
                  placeholder: "Canonical (e.g. Frank Ocean)",
                  value: newAliasTo,
                  onChange: (e) => setNewAliasTo(e.target.value),
                }),
                h(
                  "button",
                  {
                    className: "lv-btn lv-btn-primary",
                    disabled: busy || !newAliasFrom.trim() || !newAliasTo.trim(),
                    onClick: () => {
                      const next = { ...aliases, [newAliasFrom.trim().toLowerCase()]: newAliasTo.trim() };
                      setNewAliasFrom("");
                      setNewAliasTo("");
                      saveAliasesMap(next);
                    },
                  },
                  "Add"
                )
              ),
              h(
                "div",
                { style: { maxHeight: 280, overflowY: "auto", display: "flex", flexDirection: "column", gap: 5 } },
                Object.entries(aliases)
                  .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
                  .map(([k, v]) =>
                    h(
                      "div",
                      {
                        key: k,
                        style: {
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          padding: "7px 11px",
                          borderRadius: 9,
                          background: "var(--lv-surface)",
                          fontSize: 12.5,
                        },
                      },
                      h("span", null, h("span", { style: { color: "var(--lv-subtext)" } }, k), " → ", h("strong", null, v)),
                      h(
                        "button",
                        {
                          className: "lv-btn lv-btn-icon lv-btn-danger",
                          title: "Remove alias",
                          onClick: () => {
                            const next = { ...aliases };
                            delete next[k];
                            saveAliasesMap(next);
                          },
                        },
                        h(Icon, { name: "close", size: 13 })
                      )
                    )
                  )
              )
            )
        )
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Settings Modal (Folders, Formats, AI Provider & Connection Test)
  // ---------------------------------------------------------------------------
  function SettingsModal({ config, onClose, onSaved }) {
    const React = getReact();
    const h = React.createElement;

    const [downloadDir, setDownloadDir] = React.useState(config?.download_dir || "");
    const [watchedDirs, setWatchedDirs] = React.useState(config?.watched_dirs || []);
    const [defaultFormat, setDefaultFormat] = React.useState(config?.default_format || "best_spotify");
    const [organize, setOrganize] = React.useState(Boolean(config?.organize_by_artist_album));
    const [embedArt, setEmbedArt] = React.useState(config?.embed_artwork !== false);
    const [cleanTitles, setCleanTitles] = React.useState(config?.clean_titles !== false);

    // YouTube / yt-dlp cookies settings
    const [ytCookiesMode, setYtCookiesMode] = React.useState(config?.yt_cookies_mode || "none");
    const [ytCookiesBrowser, setYtCookiesBrowser] = React.useState(config?.yt_cookies_browser || "firefox");
    const [ytCookiesFile, setYtCookiesFile] = React.useState(config?.yt_cookies_file || "");

    // AI Settings
    const [aiProvider, setAiProvider] = React.useState(config?.ai_provider || "auto");
    const [aiApiKey, setAiApiKey] = React.useState(config?.ai_api_key || "");
    const [aiModel, setAiModel] = React.useState(config?.ai_model || "");
    const [ollamaUrl, setOllamaUrl] = React.useState(config?.ollama_url || "http://127.0.0.1:11434");
    const [autoFetchArt, setAutoFetchArt] = React.useState(config?.auto_fetch_artwork !== false);
    const [preserveVersionTags, setPreserveVersionTags] = React.useState(config?.preserve_version_tags !== false);
    const [aiStatus, setAiStatus] = React.useState(null);
    const [testingAi, setTestingAi] = React.useState(false);
    const [testMsg, setTestMsg] = React.useState("");
    const [storageStats, setStorageStats] = React.useState(null);
    const [cleaningStorage, setCleaningStorage] = React.useState(false);
    const [cleanMsg, setCleanMsg] = React.useState("");
    const [picking, setPicking] = React.useState(null); // "download" | "watched" | "cookies" | null
    const [manualWatchedDir, setManualWatchedDir] = React.useState("");
    const [busy, setBusy] = React.useState(false);

    React.useEffect(() => {
      api("/api/ai/status")
        .then((r) => setAiStatus(r.status))
        .catch(() => {});
      api("/api/storage")
        .then((r) => setStorageStats(r.storage))
        .catch(() => {});
    }, []);

    async function handleCleanupStorage() {
      setCleaningStorage(true);
      setCleanMsg("");
      try {
        const res = await api("/api/maintenance/cleanup", {
          method: "POST",
          body: JSON.stringify({ clear_metadata_cache: false }),
        });
        setStorageStats(res.storage || storageStats);
        const reclaimed = Number(res.reclaimed_bytes || 0);
        const msg = reclaimed > 0 ? `Freed ${formatSize(reclaimed)} and compacted database` : "Storage is already compact";
        setCleanMsg(msg);
        notify(msg);
      } catch (err) {
        setCleanMsg(`Error: ${err.message}`);
        notify(err.message, true);
      } finally {
        setCleaningStorage(false);
      }
    }

    function appendWatchedDir(dirPath) {
      const clean = String(dirPath || "").trim().replace(/^["']|["']$/g, "");
      if (!clean) return false;
      const key = clean.replace(/[\\/]+$/, "").toLowerCase();
      if (watchedDirs.some((d) => String(d || "").replace(/[\\/]+$/, "").toLowerCase() === key)) {
        return false;
      }
      setWatchedDirs([...watchedDirs, clean]);
      return true;
    }

    async function pickPrimaryFolder() {
      if (picking) return;
      setPicking("download");
      try {
        const res = await api("/api/pick-folder", {
          method: "POST",
          body: JSON.stringify({ prompt: "Choose primary Spotify Local Files folder" }),
        });
        if (res.path) {
          setDownloadDir(res.path);
          appendWatchedDir(res.path);
        }
      } catch (err) {
        notify(err.message, true);
      } finally {
        setPicking(null);
      }
    }

    async function addWatchedFolder() {
      if (picking) return;
      setPicking("watched");
      try {
        const res = await api("/api/pick-folder", {
          method: "POST",
          body: JSON.stringify({ prompt: "Add a local music folder to watch" }),
        });
        if (res.path) appendWatchedDir(res.path);
      } catch (err) {
        notify(err.message, true);
      } finally {
        setPicking(null);
      }
    }

    function addManualWatchedFolder() {
      const clean = manualWatchedDir.trim().replace(/^["']|["']$/g, "");
      if (!clean) return;
      appendWatchedDir(clean);
      setManualWatchedDir("");
    }

    async function pickCookiesFile() {
      if (picking) return;
      setPicking("cookies");
      try {
        const res = await api("/api/pick-file", {
          method: "POST",
          body: JSON.stringify({ prompt: "Choose exported cookies.txt file" }),
        });
        if (res.path) setYtCookiesFile(res.path);
      } catch (err) {
        notify(err.message, true);
      } finally {
        setPicking(null);
      }
    }

    async function handleTestAi() {
      setTestingAi(true);
      setTestMsg("");
      try {
        const res = await api("/api/ai/test", {
          method: "POST",
          body: JSON.stringify({
            ai_provider: aiProvider,
            ai_api_key: aiApiKey.trim(),
            ai_model: aiModel.trim(),
            ollama_url: ollamaUrl.trim(),
          }),
        });
        setTestMsg(`Connected: ${res.provider} (${res.model})`);
        setAiStatus(res.status || aiStatus);
      } catch (err) {
        setTestMsg(`Error: ${err.message}`);
      } finally {
        setTestingAi(false);
      }
    }

    async function handleSave() {
      setBusy(true);
      try {
        const res = await api("/api/config", {
          method: "POST",
          body: JSON.stringify({
            download_dir: downloadDir,
            watched_dirs: watchedDirs,
            default_format: defaultFormat,
            organize_by_artist_album: organize,
            embed_artwork: embedArt,
            clean_titles: cleanTitles,
            yt_cookies_mode: ytCookiesMode,
            yt_cookies_browser: ytCookiesMode === "browser" ? ytCookiesBrowser : "",
            yt_cookies_file: ytCookiesMode === "file" ? ytCookiesFile.trim() : "",
            ai_provider: aiProvider,
            ai_api_key: aiApiKey.trim(),
            ai_model: aiModel.trim(),
            ollama_url: ollamaUrl.trim() || "http://127.0.0.1:11434",
            auto_fetch_artwork: autoFetchArt,
            preserve_version_tags: preserveVersionTags,
          }),
        });
        notify("Settings saved");
        onSaved(res.config);
        onClose();
      } catch (err) {
        notify(err.message, true);
      } finally {
        setBusy(false);
      }
    }

    async function handleOrganizeAll() {
      if (!confirm(`Organize all indexed tracks into "${downloadDir}/<Artist>/<Album>/<Track>"?`)) return;
      setBusy(true);
      try {
        const res = await api("/api/tracks/organize", {
          method: "POST",
          body: JSON.stringify({ base_dir: downloadDir }),
        });
        notify(`Organized ${plural(res.moved, "track")} (${res.skipped} already tidy)`);
        onSaved(config);
      } catch (err) {
        notify(err.message, true);
      } finally {
        setBusy(false);
      }
    }

    const formatChoices = [
      { value: "best_spotify", label: "Best for Spotify (Auto M4A/MP3)" },
      { value: "best_raw", label: "Best Original Source (No Re-encode)" },
      { value: "m4a", label: "M4A (AAC)" },
      { value: "mp3", label: "MP3 (320 kbps)" },
      { value: "wav", label: "WAV (Lossless)" },
      { value: "flac", label: "FLAC (Lossless)" },
    ];

    const cookieModeChoices = [
      { value: "none", label: "Off (No Cookies)" },
      { value: "browser", label: "Import from Browser" },
      { value: "file", label: "Use Exported cookies.txt File" },
    ];

    const cookieBrowserChoices = [
      { value: "firefox", label: "Firefox (Recommended on Windows)" },
      { value: "chrome", label: "Google Chrome" },
      { value: "edge", label: "Microsoft Edge" },
      { value: "brave", label: "Brave" },
      { value: "safari", label: "Safari (macOS)" },
      { value: "opera", label: "Opera" },
      { value: "vivaldi", label: "Vivaldi" },
      { value: "chromium", label: "Chromium" },
    ];

    const aiChoices = [
      { value: "auto", label: "Auto (Cloud Key → Local Ollama → Music DB)" },
      { value: "groq", label: "Groq — Llama 3.3 70B (Free API Key)" },
      { value: "openrouter", label: "OpenRouter — Free Open-Source Models" },
      { value: "gemini", label: "Google Gemini — AI Studio Free Tier" },
      { value: "ollama", label: "Ollama — 100% Local on Mac (No Key)" },
      { value: "none", label: "Rules + MusicBrainz + iTunes Only" },
    ];

    const needsKey = ["auto", "groq", "openrouter", "gemini"].includes(aiProvider);
    const showOllama = ["auto", "ollama"].includes(aiProvider);

    return h(
      Portal,
      null,
      h(
        "div",
        { className: "lv-modal-backdrop", onClick: (e) => e.target === e.currentTarget && onClose() },
        h(
          "div",
          { className: "lv-sheet lv-modal" },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18 } },
            h("h2", { style: { margin: 0, fontSize: 19 } }, "Settings"),
            h("button", { className: "lv-btn lv-btn-icon", onClick: onClose }, h(Icon, { name: "close" }))
          ),

          h(
            "div",
            { className: "lv-field", style: { marginBottom: 14 } },
            h("label", null, "Download & Spotify Local Files Folder"),
            h(
              "div",
              { style: { display: "flex", gap: 8 } },
              h("input", { className: "lv-input", value: downloadDir, onChange: (e) => setDownloadDir(e.target.value) }),
              h("button", { type: "button", className: "lv-btn", disabled: Boolean(picking), onClick: pickPrimaryFolder }, picking === "download" ? "Opening…" : "Choose…")
            )
          ),
          h(
            "div",
            { className: "lv-field", style: { marginBottom: 14 } },
            h(
              "div",
              { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 } },
              h("label", { style: { margin: 0 } }, "Watched Folders (auto-scanned recursively)"),
              h("button", { type: "button", className: "lv-btn lv-btn-sm", disabled: Boolean(picking), onClick: addWatchedFolder }, picking === "watched" ? "Opening…" : "+ Browse…")
            ),
            h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 } },
              watchedDirs.map((dir) =>
                h(
                  "div",
                  {
                    key: dir,
                    style: {
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "7px 11px",
                      borderRadius: 9,
                      background: "var(--lv-surface)",
                      fontSize: 12.5,
                    },
                  },
                  h("span", { className: "lv-truncate" }, dir),
                  watchedDirs.length > 1 &&
                    h("button", { type: "button", className: "lv-btn lv-btn-sm lv-btn-ghost lv-btn-danger", onClick: () => setWatchedDirs(watchedDirs.filter((d) => d !== dir)) }, "Remove")
                )
              )
            ),
            h(
              "div",
              { style: { display: "flex", gap: 8 } },
              h("input", {
                className: "lv-input",
                placeholder: "Or paste a folder path to watch (e.g. E:\\Rayan\\Music)…",
                value: manualWatchedDir,
                onChange: (e) => setManualWatchedDir(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addManualWatchedFolder();
                  }
                },
              }),
              h("button", { type: "button", className: "lv-btn lv-btn-sm", disabled: !manualWatchedDir.trim(), onClick: addManualWatchedFolder }, "Add")
            )
          ),
          h(
            "div",
            { className: "lv-field", style: { marginBottom: 16 } },
            h("label", null, "Default Download Format"),
            h(GlassSelect, { value: defaultFormat, options: formatChoices, onChange: setDefaultFormat })
          ),

          // YouTube & Browser Cookies Section
          h(
            "div",
            { style: { paddingTop: 16, marginTop: 16, borderTop: "1px solid var(--lv-hairline)", marginBottom: 16 } },
            h("div", { style: { fontSize: 14, fontWeight: 600, marginBottom: 10 } }, "YouTube Cookies (Sign-In / Anti-Bot Fix)"),
            h(
              "div",
              { className: "lv-field", style: { marginBottom: 10 } },
              h("label", null, "Cookie Source"),
              h(GlassSelect, { value: ytCookiesMode, options: cookieModeChoices, onChange: setYtCookiesMode })
            ),
            ytCookiesMode === "browser" &&
              h(
                "div",
                { className: "lv-field", style: { marginBottom: 6 } },
                h("label", null, "Browser"),
                h(GlassSelect, { value: ytCookiesBrowser, options: cookieBrowserChoices, onChange: setYtCookiesBrowser }),
                h(
                  "div",
                  { style: { fontSize: 11.5, color: "var(--lv-subtext)", marginTop: 5 } },
                  "On Windows, Chrome & Edge lock their cookie store — Firefox or an exported cookies.txt file works most reliably."
                )
              ),
            ytCookiesMode === "file" &&
              h(
                "div",
                { className: "lv-field", style: { marginBottom: 6 } },
                h("label", null, "Netscape cookies.txt Path"),
                h(
                  "div",
                  { style: { display: "flex", gap: 8 } },
                  h("input", {
                    className: "lv-input",
                    placeholder: "Path to exported YouTube cookies.txt",
                    value: ytCookiesFile,
                    onChange: (e) => setYtCookiesFile(e.target.value),
                  }),
                  h("button", { type: "button", className: "lv-btn", disabled: Boolean(picking), onClick: pickCookiesFile }, picking === "cookies" ? "Opening…" : "Choose…")
                )
              )
          ),

          // AI Metadata Assistant Section
          h(
            "div",
            { style: { paddingTop: 16, marginTop: 16, borderTop: "1px solid var(--lv-hairline)", marginBottom: 16 } },
            h("div", { style: { fontSize: 14, fontWeight: 600, marginBottom: 10, display: "flex", alignItems: "center", gap: 6 } }, h(Icon, { name: "sparkles", size: 15 }), "AI Metadata & Tagging Assistant"),
            h(
              "div",
              { className: "lv-field", style: { marginBottom: 12 } },
              h("label", null, "AI Provider"),
              h(GlassSelect, { value: aiProvider, options: aiChoices, onChange: setAiProvider })
            ),
            needsKey &&
              h(
                "div",
                { className: "lv-field", style: { marginBottom: 12 } },
                h("label", null, "Free API Key (Groq gsk_… / OpenRouter sk-or-… / Gemini AIza…)"),
                h("input", {
                  className: "lv-input",
                  type: "password",
                  placeholder: "Optional — free key from console.groq.com, openrouter.ai, or aistudio.google.com",
                  value: aiApiKey,
                  onChange: (e) => setAiApiKey(e.target.value),
                })
              ),
            showOllama &&
              h(
                "div",
                { className: "lv-form-grid", style: { marginBottom: 12 } },
                h(
                  "div",
                  { className: "lv-field" },
                  h("label", null, "Ollama Local URL"),
                  h("input", { className: "lv-input", value: ollamaUrl, onChange: (e) => setOllamaUrl(e.target.value) })
                ),
                h(
                  "div",
                  { className: "lv-field" },
                  h("label", null, aiStatus?.ollama_models?.length ? `Model (${aiStatus.ollama_models.length} local detected)` : "Model Override (Optional)"),
                  h("input", {
                    className: "lv-input",
                    placeholder: aiStatus?.ollama_models?.[0] || "Blank = smart default",
                    value: aiModel,
                    onChange: (e) => setAiModel(e.target.value),
                  })
                )
              ),
            !showOllama &&
              aiProvider !== "none" &&
              h(
                "div",
                { className: "lv-field", style: { marginBottom: 12 } },
                h("label", null, "Model Override (Optional)"),
                h("input", { className: "lv-input", placeholder: "Leave blank for recommended default", value: aiModel, onChange: (e) => setAiModel(e.target.value) })
              ),
            h(
              "div",
              { style: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 } },
              h("button", { type: "button", className: "lv-btn lv-btn-sm", disabled: testingAi, onClick: handleTestAi }, testingAi ? "Testing…" : "Test AI Connection"),
              testMsg &&
                h("span", { style: { fontSize: 12, color: testMsg.startsWith("Error") ? "var(--lv-danger)" : "var(--lv-success)" } }, testMsg)
            )
          ),

          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 9, marginBottom: 18, fontSize: 13 } },
            h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: autoFetchArt, onChange: (e) => setAutoFetchArt(e.target.checked) }), "Auto-fetch ranked cover art during AI cleanup (Genius · iTunes · Deezer)"),
            h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: preserveVersionTags, onChange: (e) => setPreserveVersionTags(e.target.checked) }), "Keep version & live tags like [V3] / (Live) during AI cleanup"),
            h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: organize, onChange: (e) => setOrganize(e.target.checked) }), "Organize downloads into Artist / Album folders"),
            h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: embedArt, onChange: (e) => setEmbedArt(e.target.checked) }), "Square-crop & embed cover artwork on download"),
            h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: cleanTitles, onChange: (e) => setCleanTitles(e.target.checked) }), "Clean YouTube title tags like (Official Video)")
          ),

          // Storage & Cache Maintenance Section
          storageStats &&
            h(
              "div",
              { style: { paddingTop: 14, marginTop: 4, borderTop: "1px solid var(--lv-hairline)", marginBottom: 16 } },
              h(
                "div",
                { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" } },
                h(
                  "div",
                  null,
                  h("div", { style: { fontSize: 13.5, fontWeight: 600 } }, `Plugin Storage · ${formatSize(storageStats.total_companion_bytes)}`),
                  h(
                    "div",
                    { style: { fontSize: 11.5, color: "var(--lv-subtext)", marginTop: 2 } },
                    `Index DB ${formatSize(storageStats.database?.bytes)} · Art Cache ${formatSize(storageStats.art_cache?.bytes)} (${storageStats.art_cache?.files || 0}) · AI Cache ${formatSize(storageStats.metadata_cache?.bytes)} · Logs ${formatSize(storageStats.logs?.bytes)}`
                  )
                ),
                h(
                  "button",
                  { type: "button", className: "lv-btn lv-btn-sm", disabled: cleaningStorage, onClick: handleCleanupStorage },
                  cleaningStorage ? "Optimizing…" : "Optimize & Clean"
                )
              ),
              cleanMsg &&
                h("div", { style: { fontSize: 11.5, marginTop: 6, color: cleanMsg.startsWith("Error") ? "var(--lv-danger)" : "var(--lv-success)" } }, cleanMsg)
            ),

          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap", paddingTop: 14, borderTop: "1px solid var(--lv-hairline)" } },
            h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", disabled: busy, onClick: handleOrganizeAll }, "Organize Existing Library…"),
            h(
              "div",
              { style: { display: "flex", gap: 8 } },
              h("button", { className: "lv-btn lv-btn-ghost", onClick: onClose }, "Cancel"),
              h("button", { className: "lv-btn lv-btn-primary", disabled: busy, onClick: handleSave }, busy ? "Saving…" : "Save")
            )
          )
        )
      )
    );
  }

  const LIBRARY_CACHE_KEY = "lv-library-cache-v2";
  const EMPTY_LIBRARY = {
    tracks: [],
    albums: [],
    artists: [],
    folders: [],
    duplicates: { groups: [], duplicate_track_ids: [], redundant_count: 0 },
    artist_merge_suggestions: [],
    stats: {},
  };

  function readCachedLibrary() {
    try {
      const raw = sessionStorage.getItem(LIBRARY_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.tracks)) return parsed;
      }
    } catch {}
    return EMPTY_LIBRARY;
  }

  let _lastCachedLibSig = "";
  function writeCachedLibrary(lib) {
    try {
      if (lib && Array.isArray(lib.tracks)) {
        const st = lib.stats || {};
        const sig = `${lib.tracks.length}:${lib.albums?.length || 0}:${lib.artists?.length || 0}:${st.total_size || 0}:${st.scanned_at || 0}`;
        if (sig === _lastCachedLibSig) return;
        _lastCachedLibSig = sig;
        sessionStorage.setItem(LIBRARY_CACHE_KEY, JSON.stringify(lib));
      }
    } catch {}
  }

  // Lazy-memoized TrackRow so selecting/hovering/playing only re-renders affected rows
  let _MemoTrackRow = null;
  function getTrackRowComponent() {
    if (_MemoTrackRow) return _MemoTrackRow;
    const React = getReact();
    const h = React.createElement;
    function TrackRowImpl({
      t,
      index,
      spReady,
      isImported,
      uploadJob,
      isCurrent,
      isPlayingThis,
      isSelected,
      menuOpen,
      showCheck,
      showDupBadge,
      selectMode,
      actionsRef,
      tracksListRef,
    }) {
      const isLossless = t.ext === "flac" || t.ext === "wav" || t.ext === "aiff" || t.ext === "aif";
      return h(
        "div",
        {
          className: `lv-track-row ${isSelected ? "selected" : ""} ${menuOpen ? "menu-open" : ""} ${isCurrent ? "playing" : ""}`,
          onClick: (e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || selectMode) {
              e.preventDefault();
              actionsRef.current.toggleSelect(t.id, e.shiftKey, tracksListRef.current);
            }
          },
          onDoubleClick: () => actionsRef.current.play(t, tracksListRef.current),
          onContextMenu: (e) => {
            e.preventDefault();
            actionsRef.current.openMenu(t, isSelected, e.clientX, e.clientY, tracksListRef.current);
          },
        },
        // Column 1: # / Equalizer / Play-Pause on hover / Select checkbox
        h(
          "div",
          { className: "lv-idx-cell" },
          showCheck
            ? h("input", {
                type: "checkbox",
                checked: isSelected,
                onClick: (e) => e.stopPropagation(),
                onChange: (e) => actionsRef.current.toggleSelect(t.id, e.nativeEvent?.shiftKey, tracksListRef.current),
              })
            : h(
                React.Fragment,
                null,
                isPlayingThis
                  ? h("span", { className: "lv-eq", "aria-label": "Playing" }, h("span"), h("span"), h("span"))
                  : h("span", { className: "lv-idx-num", style: isCurrent ? { color: "var(--lv-accent)", fontWeight: 600 } : null }, index + 1),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-idx-play",
                    title: isPlayingThis ? "Pause" : spReady ? "Play in Spotify" : "Play preview",
                    onClick: (e) => {
                      e.stopPropagation();
                      actionsRef.current.play(t, tracksListRef.current);
                    },
                  },
                  h(Icon, { name: isPlayingThis ? "pause" : "play", size: 13 })
                )
              )
        ),

        // Column 2: Cover Art + Title + Clickable Artist
        h(
          "div",
          { className: "lv-title-cell" },
          h(
            "div",
            { className: "lv-track-thumb" },
            h(SafeArt, { src: t.artwork_url ? `${API_BASE}${t.artwork_url}` : null, iconSize: 16 })
          ),
          h(
            "div",
            { style: { minWidth: 0, flex: 1 } },
            h(
              "div",
              { style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 } },
              h("span", { className: "lv-track-title lv-truncate" }, t.title),
              showDupBadge &&
                (t.is_recommended_keep
                  ? h("span", { className: "lv-badge lv-badge-keep" }, "Keep")
                  : h("span", { className: "lv-badge lv-badge-dup" }, "Duplicate"))
            ),
            h(
              "div",
              { className: "lv-track-sub lv-truncate" },
              (() => {
                const artList = getTrackArtistsList(t);
                if (!artList.length) {
                  return h("span", { className: "lv-truncate" }, "Unknown Artist");
                }
                return artList.map((artName, aIdx) =>
                  h(
                    React.Fragment,
                    { key: `${artName}-${aIdx}` },
                    aIdx > 0 ? ", " : null,
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lv-link-btn",
                        onClick: (e) => {
                          e.stopPropagation();
                          actionsRef.current.goArtist(artName);
                        },
                      },
                      artName
                    )
                  )
                );
              })()
            )
          )
        ),

        // Column 3: Clickable Album (or plain "Single" for loose singles)
        h(
          "div",
          { className: "lv-col-album lv-truncate", style: { fontSize: 13, color: "var(--lv-subtext)" } },
          t.album && !["unknown album", "singles", "single"].includes(t.album.trim().toLowerCase())
            ? h(
                "button",
                {
                  type: "button",
                  className: "lv-link-btn",
                  onClick: (e) => {
                    e.stopPropagation();
                    actionsRef.current.goAlbum(t.album, t.primary_artist);
                  },
                },
                t.album
              )
            : t.album && ["singles", "single"].includes(t.album.trim().toLowerCase())
            ? "Single"
            : "Unknown Album"
        ),

        // Column 4: Spotify Cloud Imported Library status / 1-click Upload
        h(
          "div",
          { className: "lv-col-spotify" },
          uploadJob && uploadJob.status !== "error"
            ? h(
                "span",
                { className: "lv-imported-pill uploading", title: "Uploading to Spotify's Imported Library" },
                h(Icon, { name: "cloudUpload", size: 12 }),
                uploadJob.status === "finalizing"
                  ? "Processing…"
                  : uploadJob.uploadProgress > 0
                  ? `${Math.round(uploadJob.uploadProgress * 100)}%`
                  : "Uploading…"
              )
            : uploadJob && uploadJob.status === "error"
            ? h(
                "button",
                {
                  type: "button",
                  className: "lv-imported-pill error",
                  style: { border: 0, cursor: "pointer" },
                  title: uploadJob.errorKind
                    ? `Upload failed (${uploadJob.errorKind}) — click to retry`
                    : "Upload failed — click to retry in Spotify Import",
                  onClick: (e) => {
                    e.stopPropagation();
                    actionsRef.current.uploadSpotify([t]);
                  },
                },
                "Retry"
              )
            : isImported
            ? h(
                "span",
                { className: "lv-imported-pill", title: "Imported to Spotify's cloud Local Files library" },
                h(Icon, { name: "cloudCheck", size: 12 }),
                "Imported"
              )
            : h(
                React.Fragment,
                null,
                h("span", { className: "lv-upload-row-idle", title: "Stored on this device only" }, "Local"),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-upload-row-btn",
                    title: "Upload to Spotify's Imported Library",
                    onClick: (e) => {
                      e.stopPropagation();
                      actionsRef.current.uploadSpotify([t]);
                    },
                  },
                  h(Icon, { name: "cloudUpload", size: 12 }),
                  "Upload"
                )
              )
        ),

        // Column 5: Format & subtle indicator (quiet when ready; dot only when attention needed)
        h(
          "div",
          {
            className: "lv-fmt-label",
            title: isImported
              ? "Imported to Spotify cloud library"
              : spReady
              ? "Ready to play in Spotify & add to playlists"
              : t.spotify_compatible
              ? "Compatible format — enable this folder in Spotify Settings > Local Files"
              : "Lossless / non-native format — convert to M4A to play in Spotify",
          },
          !spReady && h("span", { className: `lv-fmt-dot ${isLossless ? "lossless" : ""}` }),
          `${t.ext.toUpperCase()}${t.bitrate ? ` · ${t.bitrate}k` : ""}`
        ),

        // Column 5: Duration
        h("div", { className: "lv-col-dur" }, formatDuration(t.duration)),

        // Column 6: Native More (...) action
        h(
          "div",
          { className: "lv-row-actions" },
          h(
            "button",
            {
              type: "button",
              className: "lv-btn lv-btn-icon",
              title: "More options",
              onClick: (e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                actionsRef.current.openMenu(t, isSelected, r.right - 220, r.bottom + 6, tracksListRef.current);
              },
            },
            h(Icon, { name: "more", size: 15 })
          )
        )
      );
    }
    _MemoTrackRow = typeof React.memo === "function" ? React.memo(TrackRowImpl) : TrackRowImpl;
    return _MemoTrackRow;
  }

  // ---------------------------------------------------------------------------
  // Main App
  // ---------------------------------------------------------------------------
  function LocalVaultApp() {
    const React = getReact();
    const h = React.createElement;

    const [online, setOnline] = React.useState(() => readCachedLibrary().tracks.length > 0);
    const [config, setConfig] = React.useState(null);
    const [library, setLibrary] = React.useState(() => readCachedLibrary());
    const [spotifyItems, setSpotifyItems] = React.useState([]);
    const [lucJobs, setLucJobs] = React.useState([]);
    const lucRefreshTimerRef = React.useRef(null);
    const [nowPlaying, setNowPlaying] = React.useState(() => ({
      uri: Spicetify.Player?.data?.item?.uri || "",
      isPlaying: Boolean(Spicetify.Player?.isPlaying?.()),
    }));
    const [jobs, setJobs] = React.useState([]);

    const initialRoute = React.useMemo(
      () => parseLocalVaultRoute(Spicetify.Platform?.History?.location) || {
        tab: "tracks",
        albumView: "albums",
        selectedAlbumId: null,
        selectedArtistId: null,
        trackFilter: "all",
      },
      []
    );
    const [tab, setTab] = React.useState(initialRoute.tab);
    const [search, setSearch] = React.useState("");
    const [searchOpen, setSearchOpen] = React.useState(false);
    const searchInputRef = React.useRef(null);
    const [trackFilter, setTrackFilter] = React.useState(initialRoute.trackFilter);
    const [sortBy, setSortBy] = React.useState("recent");
    const [sortDir, setSortDir] = React.useState("desc");
    const [albumSort, setAlbumSort] = React.useState("name");
    const [albumSortDir, setAlbumSortDir] = React.useState("asc");
    const [albumView, setAlbumView] = React.useState(initialRoute.albumView); // "albums" | "singles"
    const [artistSort, setArtistSort] = React.useState("tracks");
    const [artistSortDir, setArtistSortDir] = React.useState("desc");

    const [selectedAlbumId, setSelectedAlbumId] = React.useState(initialRoute.selectedAlbumId);
    const [selectedArtistId, setSelectedArtistId] = React.useState(initialRoute.selectedArtistId);

    const navigateVault = React.useCallback((nextState, { replace = false } = {}) => {
      const resolved = {
        tab: nextState.tab ?? "tracks",
        albumView: nextState.albumView ?? "albums",
        selectedAlbumId: nextState.selectedAlbumId ?? null,
        selectedArtistId: nextState.selectedArtistId ?? null,
        trackFilter: nextState.trackFilter ?? "all",
      };
      setTab(resolved.tab);
      setAlbumView(resolved.albumView);
      setSelectedAlbumId(resolved.selectedAlbumId);
      setSelectedArtistId(resolved.selectedArtistId);
      if (nextState.trackFilter !== undefined) {
        setTrackFilter(resolved.trackFilter);
      }

      const history = Spicetify.Platform?.History;
      if (!history) return;
      const targetUrl = buildLocalVaultUrl(resolved);
      const curLoc = history.location || {};
      const curUrl = `${(curLoc.pathname || "").replace(/\/+$/, "") || "/local-vault"}${curLoc.search || ""}`;
      if (targetUrl !== curUrl) {
        if (replace && typeof history.replace === "function") {
          history.replace(targetUrl);
        } else if (typeof history.push === "function") {
          history.push(targetUrl);
        }
      }
    }, []);

    // Sync Local Vault view state whenever Spotify's Back (<) or Forward (>) history buttons fire
    React.useEffect(() => {
      const history = Spicetify.Platform?.History;
      if (!history?.listen) return;
      const unlisten = history.listen((loc) => {
        const parsed = parseLocalVaultRoute(loc);
        if (!parsed) return;
        setTab(parsed.tab);
        setAlbumView(parsed.albumView);
        setSelectedAlbumId(parsed.selectedAlbumId);
        setSelectedArtistId(parsed.selectedArtistId);
        setTrackFilter(parsed.trackFilter);
      });
      return () => {
        try { unlisten?.(); } catch {}
      };
    }, []);
    const [selectMode, setSelectMode] = React.useState(false);
    const [selectedTrackIds, setSelectedTrackIds] = React.useState([]);
    const [lastClickedId, setLastClickedId] = React.useState(null);
    const [contextMenu, setContextMenu] = React.useState(null); // { tracks, x, y, contextTracks }

    // Drop & Probe state
    const [urlInput, setUrlInput] = React.useState("");
    const [isDragOver, setIsDragOver] = React.useState(false);
    const [dragKind, setDragKind] = React.useState(null); // null | "file" | "url"
    const dropDepthRef = React.useRef(0);
    const fileInputRef = React.useRef(null);
    const [probing, setProbing] = React.useState(false);
    const [probeResult, setProbeResult] = React.useState(null);
    const [selectedFormat, setSelectedFormat] = React.useState("best_spotify");
    const [metaDraft, setMetaDraft] = React.useState({ title: "", artist: "", album: "", album_artist: "", year: "", genre: "" });
    const [selectedEntries, setSelectedEntries] = React.useState({});
    const EMPTY_PROBE_AI = {
      status: "idle",
      provider: "",
      reason: "",
      candidates: [],
      selectedCand: 0,
      artCandidates: [],
      chosenArtUrl: "",
      chosenArtThumb: "",
      userHint: "",
      showHint: false,
      entryMap: {},
    };
    const [probeAi, setProbeAi] = React.useState(EMPTY_PROBE_AI);
    const probeDirtyRef = React.useRef(new Set());
    const probeReqIdRef = React.useRef(0);

    // Local audio file drop / import state
    const [importBatch, setImportBatch] = React.useState(null);
    const [importSelected, setImportSelected] = React.useState({});
    const [importMeta, setImportMeta] = React.useState({
      title: "",
      artist: "",
      album: "",
      album_artist: "",
      year: "",
      genre: "",
      artworkUrl: "",
      fallbackArtworkUrl: "",
      artworkBase64: "",
    });
    const [importArtQuery, setImportArtQuery] = React.useState("");
    const [importArtResults, setImportArtResults] = React.useState([]);
    const [importSearchingArt, setImportSearchingArt] = React.useState(false);
    const [importShowArtTools, setImportShowArtTools] = React.useState(false);
    const EMPTY_IMPORT_AI = {
      status: "idle",
      provider: "",
      reason: "",
      candidates: [],
      selectedCand: 0,
      artCandidates: [],
      itemTags: {},
      userHint: "",
      showHint: false,
    };
    const [importAi, setImportAi] = React.useState(EMPTY_IMPORT_AI);
    const importDirtyRef = React.useRef(new Set());
    const importReqIdRef = React.useRef(0);

    const [editingTracks, setEditingTracks] = React.useState(null);
    const [aiModalState, setAiModalState] = React.useState(null); // { tracks, mode }
    const [mergeModalState, setMergeModalState] = React.useState(null); // { prefillSource }
    const [artistPhotoModal, setArtistPhotoModal] = React.useState(null); // artistName string
    const [showSettings, setShowSettings] = React.useState(false);
    const [previewTrack, setPreviewTrack] = React.useState(null);
    const previewContextRef = React.useRef([]);
    const [scanning, setScanning] = React.useState(false);
    const prevDoneRef = React.useRef(0);
    const activeTracksListRef = React.useRef([]);

    // Sync live Spotify player state WITHOUT re-rendering on progress/seek ticks
    React.useEffect(() => {
      const syncPlayer = () => {
        const cur = getCurrentSpotifyPlayback();
        const nextUri = cur.uri || "";
        const nextPlaying = Boolean(nextUri && !cur.isPaused);
        setNowPlaying((prev) =>
          prev.uri === nextUri && prev.isPlaying === nextPlaying
            ? prev
            : { uri: nextUri, isPlaying: nextPlaying }
        );
      };
      syncPlayer();
      const playerEvents = Spicetify.Platform?.PlayerAPI?.getEvents?.();
      try {
        Spicetify.Player?.addEventListener?.("songchange", syncPlayer);
        Spicetify.Player?.addEventListener?.("onplaypause", syncPlayer);
        playerEvents?.addListener?.("update", syncPlayer);
      } catch {}
      return () => {
        try {
          Spicetify.Player?.removeEventListener?.("songchange", syncPlayer);
          Spicetify.Player?.removeEventListener?.("onplaypause", syncPlayer);
          playerEvents?.removeListener?.("update", syncPlayer);
        } catch {}
      };
    }, []);

    // Bind MediaSession next/prev handlers when HTML5 preview dock is active so F7/F9 work there too
    React.useEffect(() => {
      if (!previewTrack || !navigator?.mediaSession) return;
      const stepPreview = (delta) => {
        const list = previewContextRef.current || [];
        if (!list.length) return;
        const idx = list.findIndex((x) => x.id === previewTrack.id);
        if (idx === -1) return;
        const nextIdx = (idx + delta + list.length) % list.length;
        if (list[nextIdx]) setPreviewTrack(list[nextIdx]);
      };
      try {
        navigator.mediaSession.setActionHandler("nexttrack", () => stepPreview(1));
        navigator.mediaSession.setActionHandler("previoustrack", () => stepPreview(-1));
      } catch {}
      return () => {
        try {
          navigator.mediaSession.setActionHandler("nexttrack", null);
          navigator.mediaSession.setActionHandler("previoustrack", null);
        } catch {}
      };
    }, [previewTrack]);

    // Live-update Spotify LocalFilesAPI + Imported Library (LibraryUserCustomization) whenever changes happen
    React.useEffect(() => {
      const cleanups = [];
      let reloadTimer = null;
      let reloadInFlight = false;
      let reloadQueued = false;
      let disposed = false;

      const runReload = () => {
        if (disposed) return;
        if (reloadInFlight) {
          reloadQueued = true;
          return;
        }
        reloadInFlight = true;
        loadSpotifyLocalIndex()
          .then((items) => {
            if (!disposed) setSpotifyItems(items);
          })
          .catch(() => {})
          .finally(() => {
            reloadInFlight = false;
            if (reloadQueued && !disposed) {
              reloadQueued = false;
              reloadTimer = setTimeout(runReload, 250);
            }
          });
      };

      const reloadSpotify = () => {
        if (disposed) return;
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(runReload, 300);
      };

      const lfEvents = Spicetify.Platform?.LocalFilesAPI?.getEvents?.();
      if (lfEvents?.addListener) {
        try {
          lfEvents.addListener("update", reloadSpotify);
          cleanups.push(() => lfEvents.removeListener?.("update", reloadSpotify));
        } catch {}
      }

      const plEvents = Spicetify.Platform?.PlaylistAPI?.getEvents?.();
      if (plEvents?.addListener) {
        const onPlUpdate = (ev) => {
          const uri = ev?.data?.uri || ev?.uri || "";
          if (!uri || uri === SPOTIFY_IMPORTED_URI || uri === "spotify:local-files") {
            reloadSpotify();
          }
        };
        try {
          plEvents.addListener("update", onPlUpdate);
          cleanups.push(() => plEvents.removeListener?.("update", onPlUpdate));
        } catch {}
      }

      // Subscribe to Spotify's LibraryUserCustomization upload queue if registered
      let unsubLuc = null;
      const attachLucQueue = () => {
        if (unsubLuc) return true;
        const lucApi = getSpotifyLucApi();
        if (!lucApi?.queue?.subscribe) return false;
        const syncJobs = () => {
          try {
            const active = lucApi.queue.getJobsSnapshot?.() || [];
            const failed = lucApi.queue.getFailedJobsSnapshot?.() || [];
            const merged = [...active];
            const seen = new Set(active.map((j) => j.id));
            for (const fj of failed) {
              if (!seen.has(fj.id)) merged.push(fj);
            }
            setLucJobs(merged);
            reloadSpotify();
          } catch {}
        };
        syncJobs();
        unsubLuc = lucApi.queue.subscribe(syncJobs);
        return true;
      };
      attachLucQueue();

      return () => {
        disposed = true;
        clearTimeout(reloadTimer);
        for (const fn of cleanups) {
          try { fn(); } catch {}
        }
        try { unsubLuc?.(); } catch {}
        if (lucRefreshTimerRef.current) {
          clearInterval(lucRefreshTimerRef.current);
          lucRefreshTimerRef.current = null;
        }
      };
    }, []);

    const lastLibVerRef = React.useRef(null);
    const lastFocusCheckRef = React.useRef(0);

    const refreshLibrary = React.useCallback(async (forceScan = false) => {
      try {
        const [libRes, spItems] = await Promise.all([
          forceScan
            ? api("/api/library/scan", { method: "POST", body: JSON.stringify({ force: false }) })
            : api("/api/library"),
          loadSpotifyLocalIndex(),
        ]);
        if (typeof libRes.library_version === "number") lastLibVerRef.current = libRes.library_version;
        setLibrary(libRes);
        writeCachedLibrary(libRes);
        setSpotifyItems(spItems);
      } catch (err) {
        console.warn("[LocalVault] Library load error:", err);
      }
    }, []);

    // Parallel initial boot: config + downloads + library + Spotify index all fetched together
    const checkConnection = React.useCallback(async () => {
      try {
        const [cRes, dRes, libRes, spItems] = await Promise.all([
          api("/api/config"),
          api("/api/downloads"),
          api("/api/library"),
          loadSpotifyLocalIndex(),
        ]);
        const nextJobs = dRes.jobs || [];
        prevDoneRef.current = nextJobs.filter((j) => j.status === "completed").length;
        if (typeof libRes.library_version === "number") lastLibVerRef.current = libRes.library_version;
        setOnline(true);
        setConfig(cRes.config);
        setSelectedFormat(cRes.config?.default_format || "best_spotify");
        setJobs(nextJobs);
        setLibrary(libRes);
        writeCachedLibrary(libRes);
        setSpotifyItems(spItems);
      } catch {
        setOnline(false);
      }
    }, []);

    React.useEffect(() => {
      checkConnection();
    }, [checkConnection]);

    // Sync automatically when returning to Spotify after background folder watcher indexes new files (zero idle polling)
    React.useEffect(() => {
      if (!online) return;
      const checkForWatcherUpdates = async () => {
        if (document.visibilityState === "hidden") return;
        const now = Date.now();
        if (now - lastFocusCheckRef.current < 2500) return;
        lastFocusCheckRef.current = now;
        try {
          const hRes = await api("/api/health");
          if (typeof hRes.library_version === "number" && lastLibVerRef.current !== null && hRes.library_version !== lastLibVerRef.current) {
            refreshLibrary(false);
          }
        } catch {}
      };
      const onVis = () => {
        if (document.visibilityState === "visible") checkForWatcherUpdates();
      };
      window.addEventListener("focus", checkForWatcherUpdates);
      document.addEventListener("visibilitychange", onVis);
      return () => {
        window.removeEventListener("focus", checkForWatcherUpdates);
        document.removeEventListener("visibilitychange", onVis);
      };
    }, [online, refreshLibrary]);

    React.useEffect(() => {
      if (online && window.__LOCAL_VAULT_PENDING_URL__) {
        const pending = window.__LOCAL_VAULT_PENDING_URL__;
        window.__LOCAL_VAULT_PENDING_URL__ = null;
        navigateVault({ tab: "download" }, { replace: true });
        setUrlInput(pending);
        handleProbe(pending);
      }
    }, [online, navigateVault]);

    // Zero idle polling: ONLY poll /api/downloads while a download job is actively running
    const hasActiveDownloads = jobs.some((j) =>
      j.status === "queued" || j.status === "downloading" || j.status === "processing" || j.status === "tagging"
    );
    React.useEffect(() => {
      if (!online || !hasActiveDownloads) return;
      let cancelled = false;
      const timer = setInterval(async () => {
        if (cancelled) return;
        try {
          const dRes = await api("/api/downloads");
          if (cancelled) return;
          const nextJobs = dRes.jobs || [];
          const nextDone = nextJobs.filter((j) => j.status === "completed").length;
          setJobs(nextJobs);
          if (nextDone > prevDoneRef.current) {
            prevDoneRef.current = nextDone;
            refreshLibrary(false);
          } else {
            prevDoneRef.current = nextDone;
          }
        } catch {
          if (!cancelled) setOnline(false);
        }
      }, 800);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }, [online, hasActiveDownloads, refreshLibrary]);

    function normalizeAiAlbum(val) {
      const s = String(val || "").trim();
      if (!s || s.toLowerCase() === "unknown album") return "";
      if (["single", "singles"].includes(s.toLowerCase())) return "Single";
      return s;
    }

    async function runProbeAiTag(probeObj, hintText = "", forceAllFields = false) {
      if (!probeObj) return;
      const reqId = ++probeReqIdRef.current;
      setProbeAi((prev) => ({ ...prev, status: "running", userHint: hintText }));
      try {
        const isPl = probeObj.kind === "playlist" && Array.isArray(probeObj.entries) && probeObj.entries.length > 0;
        const drafts = isPl
          ? probeObj.entries.slice(0, 20).map((e) => ({
              id: `entry-${e.index}`,
              filename: `${e.title || "Untitled"}.m4a`,
              folder: probeObj.title || "",
              title: e.title || "",
              artist: e.artist || probeObj.artist || "",
              album: probeObj.title || "",
              album_artist: probeObj.artist || e.artist || "",
              year: "",
              genre: "",
              duration: e.duration || 0,
              has_artwork: false,
            }))
          : [
              {
                id: "probe-0",
                filename: `${probeObj.raw_title || probeObj.title || "Untitled"}.m4a`,
                folder: "",
                title: probeObj.raw_title || probeObj.title || "",
                artist: probeObj.artist || "",
                album: ["single", "singles", "unknown album"].includes((probeObj.album || "").trim().toLowerCase())
                  ? ""
                  : probeObj.album || "",
                album_artist: probeObj.album_artist || probeObj.artist || "",
                year: probeObj.year || "",
                genre: probeObj.genre || "",
                duration: probeObj.duration || 0,
                has_artwork: false,
              },
            ];

        const res = await api("/api/metadata/analyze-drafts", {
          method: "POST",
          body: JSON.stringify({
            drafts,
            user_hint: (hintText || "").trim(),
            use_ai: true,
            use_music_db: true,
            fetch_artwork: config?.auto_fetch_artwork !== false,
            always_fetch_artwork: true,
            treat_single_as_unknown: true,
          }),
        });
        if (reqId !== probeReqIdRef.current) return;

        const results = res.results || [];
        const dirty = forceAllFields ? new Set() : probeDirtyRef.current;
        if (forceAllFields) probeDirtyRef.current = new Set();

        if (isPl) {
          const entryMap = {};
          for (const r of results) {
            const m = String(r.id || "").match(/^entry-(\d+)$/);
            if (!m) continue;
            const idx = Number(m[1]);
            const artCands = r.artwork_candidates || [];
            const topArt = artCands[0] && artCands[0].score >= 65 ? artCands[0] : null;
            entryMap[idx] = {
              ...(r.suggested || {}),
              album: normalizeAiAlbum(r.suggested?.album) || probeObj.title || "",
              artwork_url: topArt?.url || "",
              fallback_artwork_url: topArt?.thumb || "",
            };
          }
          const firstRes = results[0];
          const firstArtCands = firstRes?.artwork_candidates || [];
          const bestArt = firstArtCands[0] && firstArtCands[0].score >= 65 ? firstArtCands[0] : null;
          setMetaDraft((prev) => ({
            ...prev,
            artist: !dirty.has("artist") && firstRes?.suggested?.album_artist ? firstRes.suggested.album_artist : prev.artist,
            album: !dirty.has("album") && firstRes?.suggested?.album ? normalizeAiAlbum(firstRes.suggested.album) || prev.album : prev.album,
            album_artist: !dirty.has("artist") && firstRes?.suggested?.album_artist ? firstRes.suggested.album_artist : prev.album_artist,
            year: !dirty.has("year") && firstRes?.suggested?.year ? firstRes.suggested.year : prev.year,
            genre: !dirty.has("genre") && firstRes?.suggested?.genre ? firstRes.suggested.genre : prev.genre,
          }));
          setProbeAi((prev) => ({
            ...prev,
            status: "done",
            provider: res.ai_used ? res.ai_provider : "music-db",
            reason: firstRes?.reason || "",
            candidates: [],
            selectedCand: 0,
            artCandidates: firstArtCands,
            chosenArtUrl: !dirty.has("artwork") && bestArt ? bestArt.url : prev.chosenArtUrl,
            chosenArtThumb: !dirty.has("artwork") && bestArt ? bestArt.thumb || "" : prev.chosenArtThumb,
            entryMap,
          }));
        } else {
          const item = results[0];
          if (!item) {
            setProbeAi((prev) => ({ ...prev, status: "done" }));
            return;
          }
          const sug = item.suggested || {};
          const artCands = item.artwork_candidates || [];
          const bestArt = artCands[0] && artCands[0].score >= 65 ? artCands[0] : null;
          setMetaDraft((prev) => {
            const nextArtist = !dirty.has("artist") && sug.artist && sug.artist !== "Unknown Artist" ? sug.artist : prev.artist;
            return {
              ...prev,
              title: !dirty.has("title") && sug.title ? sug.title : prev.title,
              artist: nextArtist,
              album: !dirty.has("album") ? normalizeAiAlbum(sug.album) || prev.album || "Single" : prev.album,
              album_artist: !dirty.has("artist") ? sug.album_artist || splitArtistString(nextArtist)[0] || nextArtist : prev.album_artist,
              year: !dirty.has("year") && sug.year ? sug.year : prev.year,
              genre: !dirty.has("genre") && sug.genre ? sug.genre : prev.genre,
            };
          });
          setProbeAi((prev) => ({
            ...prev,
            status: "done",
            provider: res.ai_used ? res.ai_provider : "music-db",
            reason: item.reason || "",
            candidates: item.candidates || [],
            selectedCand: 0,
            artCandidates: artCands,
            chosenArtUrl: !dirty.has("artwork") && bestArt ? bestArt.url : prev.chosenArtUrl,
            chosenArtThumb: !dirty.has("artwork") && bestArt ? bestArt.thumb || "" : prev.chosenArtThumb,
            entryMap: {},
          }));
        }
      } catch (err) {
        if (reqId !== probeReqIdRef.current) return;
        setProbeAi((prev) => ({ ...prev, status: "error", reason: err.message }));
      }
    }

    function applyProbeCandidate(candIdx) {
      const cand = (probeAi.candidates || [])[candIdx];
      if (!cand) return;
      const nextArtist = cand.artist || metaDraft.artist;
      setProbeAi((prev) => ({ ...prev, selectedCand: candIdx }));
      setMetaDraft((prev) => ({
        ...prev,
        title: cand.title || prev.title,
        artist: nextArtist,
        album: normalizeAiAlbum(cand.album) || "Single",
        album_artist: cand.album_artist || splitArtistString(nextArtist)[0] || nextArtist,
        year: cand.year || "",
        genre: cand.genre || "",
      }));
    }

    async function handleProbe(rawUrl) {
      const target = (rawUrl ?? urlInput).trim();
      if (!target) return;
      cancelLocalImport();
      probeReqIdRef.current += 1;
      probeDirtyRef.current = new Set();
      setProbeAi(EMPTY_PROBE_AI);
      setProbing(true);
      setProbeResult(null);
      try {
        const res = await api("/api/probe", { method: "POST", body: JSON.stringify({ url: target }) });
        const p = res.probe;
        setProbeResult(p);
        setSelectedFormat(config?.default_format || "best_spotify");
        setMetaDraft({
          title: p.title || "",
          artist: p.artist || "",
          album: normalizeAiAlbum(p.album) || "Single",
          album_artist: p.album_artist || p.artist || "",
          year: p.year || "",
          genre: p.genre || "",
        });
        if (p.kind === "playlist" && p.entries) {
          const map = {};
          for (const e of p.entries) map[e.index] = true;
          setSelectedEntries(map);
        }
        if (p.catalog_verified) {
          // Streaming catalog links (Qobuz, Tidal, Apple Music, Deezer, Spotify) already carry clean metadata & art
          setProbeAi({
            ...EMPTY_PROBE_AI,
            status: "done",
            provider: p.matched_from || "Catalog",
            reason: `Metadata & artwork from ${p.matched_from || "catalog"} · audio matched via ${p.matched_via || "YouTube"}`,
            chosenArtUrl: p.thumbnail || "",
            chosenArtThumb: p.fallback_artwork_url || p.thumbnail || "",
          });
        } else {
          // Automatically AI-tag the inspected link in the background
          runProbeAiTag(p, "", false);
        }
      } catch (err) {
        notify(`Could not inspect link: ${err.message}`, true);
      } finally {
        setProbing(false);
      }
    }

    async function handleQueueDownload() {
      if (!probeResult) return;
      const needsBackendAi = !probeResult.catalog_verified && probeAi.status !== "done" && probeDirtyRef.current.size === 0;
      try {
        if (probeResult.kind === "playlist") {
          const picked = (probeResult.entries || []).filter((e) => selectedEntries[e.index]);
          if (!picked.length) return notify("Select at least one track", true);
          const items = picked.map((e, idx) => {
            const aiE = probeAi.entryMap?.[e.index];
            return {
              url: e.url,
              format_choice: selectedFormat,
              raw_title: e.title,
              title: aiE?.title || e.title,
              artist: aiE?.artist || e.artist || metaDraft.artist,
              album: metaDraft.album || aiE?.album || probeResult.title,
              album_artist: metaDraft.album_artist || aiE?.album_artist || metaDraft.artist || probeResult.artist,
              year: metaDraft.year || aiE?.year || "",
              genre: metaDraft.genre || aiE?.genre || "",
              track_number: idx + 1,
              thumbnail: probeAi.chosenArtUrl || aiE?.artwork_url || e.thumbnail || probeResult.thumbnail,
              fallback_artwork_url: probeAi.chosenArtThumb || aiE?.fallback_artwork_url || e.fallback_artwork_url || e.thumbnail || probeResult.fallback_artwork_url || probeResult.thumbnail || "",
              auto_ai_tag: !aiE && needsBackendAi,
            };
          });
          const res = await api("/api/download", { method: "POST", body: JSON.stringify({ items }) });
          setJobs((prev) => [...(res.jobs || []).reverse(), ...prev]);
          notify(`Queued ${plural(items.length, "track")}`);
        } else {
          const res = await api("/api/download", {
            method: "POST",
            body: JSON.stringify({
              url: probeResult.url,
              format_choice: selectedFormat,
              raw_title: probeResult.raw_title || probeResult.title,
              title: metaDraft.title || probeResult.title,
              artist: metaDraft.artist || probeResult.artist,
              album: metaDraft.album || probeResult.album,
              album_artist: metaDraft.album_artist || metaDraft.artist || probeResult.artist,
              year: metaDraft.year,
              genre: metaDraft.genre,
              track_number: probeResult.track_number || 0,
              thumbnail: probeAi.chosenArtUrl || probeResult.thumbnail,
              fallback_artwork_url: probeAi.chosenArtThumb || probeResult.fallback_artwork_url || probeResult.thumbnail || "",
              auto_ai_tag: needsBackendAi,
            }),
          });
          if (res.job) setJobs((prev) => [res.job, ...prev]);
          notify(`Downloading "${metaDraft.title || probeResult.title}"`);
        }
        probeReqIdRef.current += 1;
        setProbeResult(null);
        setProbeAi(EMPTY_PROBE_AI);
        setUrlInput("");
      } catch (err) {
        notify(err.message, true);
      }
    }

    const AUDIO_FILE_EXT_RE = /\.(mp3|m4a|mp4|wav|flac|ogg|opus|aac|aiff|aif|wma)$/i;

    async function collectDroppedAudioFiles(dataTransfer) {
      const out = [];
      const seen = new Set();
      const pushFile = (file, relPath = "") => {
        if (!file || !AUDIO_FILE_EXT_RE.test(file.name || "")) return;
        const key = `${relPath || file.name}:${file.size}:${file.lastModified}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ file, relPath: relPath || file.webkitRelativePath || file.name });
      };

      const items = Array.from(dataTransfer?.items || []);
      const entries = items
        .map((it) => (typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null))
        .filter(Boolean);

      if (entries.length) {
        const walk = async (entry, prefix = "") => {
          if (entry.isFile) {
            await new Promise((resolve) => {
              entry.file(
                (f) => {
                  pushFile(f, prefix ? `${prefix}/${f.name}` : f.name);
                  resolve();
                },
                () => resolve()
              );
            });
          } else if (entry.isDirectory) {
            if (entry.name.startsWith(".") || entry.name === "__MACOSX") return;
            const reader = entry.createReader();
            const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
            let batch = [];
            do {
              batch = await new Promise((resolve) => {
                reader.readEntries(
                  (list) => resolve(list || []),
                  () => resolve([])
                );
              });
              for (const child of batch) {
                await walk(child, nextPrefix);
              }
            } while (batch.length > 0);
          }
        };
        for (const en of entries) await walk(en, "");
      }

      for (const f of Array.from(dataTransfer?.files || [])) {
        pushFile(f, f.webkitRelativePath || f.name);
      }
      return out;
    }

    function hydrateImportDraft(items) {
      if (!items.length) return;
      const single = items.length === 1;
      const first = items[0];
      const cleanVal = (v, bad) => {
        const s = String(v || "").trim();
        return !s || s.toLowerCase() === bad ? "" : s;
      };
      if (single) {
        const art = cleanVal(first.artist, "unknown artist");
        const aa = cleanVal(first.album_artist, "unknown artist") || splitArtistString(art)[0] || art;
        setImportMeta({
          title: first.title || "",
          artist: art,
          album: cleanVal(first.album, "unknown album"),
          album_artist: aa,
          year: first.year || "",
          genre: first.genre || "",
          artworkUrl: "",
          fallbackArtworkUrl: "",
          artworkBase64: "",
        });
      } else {
        const commonOrEmpty = (getter, bad = "") => {
          const vals = items.map((x) => cleanVal(getter(x), bad)).filter(Boolean);
          if (!vals.length) return "";
          const firstLow = vals[0].toLowerCase();
          return vals.every((v) => v.toLowerCase() === firstLow) ? vals[0] : "";
        };
        const commonArt = commonOrEmpty((x) => x.artist, "unknown artist");
        const commonAlb = commonOrEmpty((x) => x.album, "unknown album");
        const commonAA = commonOrEmpty((x) => x.album_artist, "unknown artist") || splitArtistString(commonArt)[0] || commonArt;
        const commonYear = commonOrEmpty((x) => x.year);
        const commonGenre = commonOrEmpty((x) => x.genre);
        setImportMeta({
          title: "",
          artist: commonArt,
          album: commonAlb,
          album_artist: commonAA,
          year: commonYear,
          genre: commonGenre,
          artworkUrl: "",
          fallbackArtworkUrl: "",
          artworkBase64: "",
        });
      }
      setImportArtQuery("");
      setImportArtResults([]);
    }

    function cancelLocalImport() {
      const bid = importBatch?.batchId;
      importReqIdRef.current += 1;
      importDirtyRef.current = new Set();
      setImportBatch(null);
      setImportSelected({});
      setImportArtResults([]);
      setImportArtQuery("");
      setImportShowArtTools(false);
      setImportAi(EMPTY_IMPORT_AI);
      if (bid) {
        api(`/api/import/stage/${encodeURIComponent(bid)}`, { method: "DELETE" }).catch(() => {});
      }
    }

    async function runImportAiTag(items, hintText = "", forceAllFields = false) {
      if (!items?.length) return;
      const reqId = ++importReqIdRef.current;
      setImportAi((prev) => ({ ...prev, status: "running", userHint: hintText }));
      try {
        const drafts = items.slice(0, 25).map((it) => {
          const rel = String(it.rel_path || "");
          const parts = rel.split("/").filter(Boolean);
          const folder = parts.length >= 2 ? parts[parts.length - 2] : "";
          return {
            id: it.stage_id,
            filename: it.original_filename || it.filename || "",
            folder,
            title: it.title || "",
            artist: it.artist || "",
            album: it.album || "",
            album_artist: it.album_artist || it.artist || "",
            year: it.year || "",
            genre: it.genre || "",
            duration: it.duration || 0,
            has_artwork: Boolean(it.has_artwork),
          };
        });
        const res = await api("/api/metadata/analyze-drafts", {
          method: "POST",
          body: JSON.stringify({
            drafts,
            user_hint: (hintText || "").trim(),
            use_ai: true,
            use_music_db: true,
            fetch_artwork: config?.auto_fetch_artwork !== false,
            always_fetch_artwork: true,
            treat_single_as_unknown: true,
          }),
        });
        if (reqId !== importReqIdRef.current) return;

        const results = res.results || [];
        const dirty = forceAllFields ? new Set() : importDirtyRef.current;
        if (forceAllFields) importDirtyRef.current = new Set();

        const itemTags = {};
        for (const r of results) {
          const sug = r.suggested || {};
          const artCands = r.artwork_candidates || [];
          const bestArt = artCands[0] && artCands[0].score >= 65 ? artCands[0] : null;
          itemTags[r.id] = {
            title: sug.title || "",
            artist: sug.artist && sug.artist !== "Unknown Artist" ? sug.artist : "",
            album: normalizeAiAlbum(sug.album),
            album_artist: sug.album_artist && sug.album_artist !== "Unknown Artist" ? sug.album_artist : "",
            year: sug.year || "",
            genre: sug.genre || "",
            artwork_url: bestArt?.url || "",
            fallback_artwork_url: bestArt?.thumb || "",
          };
        }

        const isSingle = items.length === 1;
        const firstRes = results[0];
        const firstArtCands = firstRes?.artwork_candidates || [];
        const bestArt = firstArtCands[0] && firstArtCands[0].score >= 65 ? firstArtCands[0] : null;

        if (isSingle && firstRes) {
          const t0 = itemTags[items[0].stage_id] || {};
          const shouldAutoPickArt = !dirty.has("artwork") && bestArt && (!items[0].has_artwork || Boolean((hintText || "").trim()));
          setImportMeta((prev) => {
            const nextArt = !dirty.has("artist") && t0.artist ? t0.artist : prev.artist;
            return {
              ...prev,
              title: !dirty.has("title") && t0.title ? t0.title : prev.title,
              artist: nextArt,
              album: !dirty.has("album") && t0.album ? t0.album : prev.album,
              album_artist: !dirty.has("artist") ? t0.album_artist || splitArtistString(nextArt)[0] || nextArt : prev.album_artist,
              year: !dirty.has("year") && t0.year ? t0.year : prev.year,
              genre: !dirty.has("genre") && t0.genre ? t0.genre : prev.genre,
              artworkUrl: shouldAutoPickArt ? bestArt.url : prev.artworkUrl,
              fallbackArtworkUrl: shouldAutoPickArt ? bestArt.thumb || "" : prev.fallbackArtworkUrl,
              artworkBase64: shouldAutoPickArt ? "" : prev.artworkBase64,
            };
          });
        } else if (results.length > 0) {
          // Fill shared fields if every AI-tagged track agrees
          const common = (getter) => {
            const vals = Object.values(itemTags).map(getter).filter(Boolean);
            if (!vals.length) return "";
            const low = vals[0].toLowerCase();
            return vals.every((v) => v.toLowerCase() === low) ? vals[0] : "";
          };
          const commonArtist = common((x) => x.album_artist || x.artist);
          const commonAlbum = common((x) => x.album);
          const commonYear = common((x) => x.year);
          const anyMissingArt = items.some((it) => !it.has_artwork);
          const shouldAutoPickArt = !dirty.has("artwork") && bestArt && (anyMissingArt || Boolean((hintText || "").trim()));
          setImportMeta((prev) => ({
            ...prev,
            artist: !dirty.has("artist") && commonArtist ? commonArtist : prev.artist,
            album: !dirty.has("album") && commonAlbum ? commonAlbum : prev.album,
            album_artist: !dirty.has("artist") && commonArtist ? commonArtist : prev.album_artist,
            year: !dirty.has("year") && commonYear ? commonYear : prev.year,
            artworkUrl: shouldAutoPickArt ? bestArt.url : prev.artworkUrl,
            fallbackArtworkUrl: shouldAutoPickArt ? bestArt.thumb || "" : prev.fallbackArtworkUrl,
          }));
        }

        setImportAi((prev) => ({
          ...prev,
          status: "done",
          provider: res.ai_used ? res.ai_provider : "music-db",
          reason: firstRes?.reason || "",
          candidates: isSingle ? firstRes?.candidates || [] : [],
          selectedCand: 0,
          artCandidates: firstArtCands,
          itemTags,
        }));
      } catch (err) {
        if (reqId !== importReqIdRef.current) return;
        setImportAi((prev) => ({ ...prev, status: "error", reason: err.message }));
      }
    }

    function applyImportCandidate(candIdx) {
      const cand = (importAi.candidates || [])[candIdx];
      if (!cand) return;
      const nextArtist = cand.artist || importMeta.artist;
      setImportAi((prev) => ({ ...prev, selectedCand: candIdx }));
      setImportMeta((prev) => ({
        ...prev,
        title: cand.title || prev.title,
        artist: nextArtist,
        album: normalizeAiAlbum(cand.album) || "Single",
        album_artist: cand.album_artist || splitArtistString(nextArtist)[0] || nextArtist,
        year: cand.year || "",
        genre: cand.genre || "",
      }));
    }

    async function handleStageLocalFiles(entries, { append = false } = {}) {
      const valid = (entries || []).filter((e) => e?.file && AUDIO_FILE_EXT_RE.test(e.file.name || ""));
      if (!valid.length) {
        notify("Drop an audio file (MP3, M4A, WAV, FLAC, AIFF, OGG, OPUS) or a music link", true);
        return;
      }
      if (!online) {
        notify("Companion server is offline — start it before importing files", true);
        return;
      }

      setProbeResult(null);
      let activeBatchId = append && importBatch?.batchId ? importBatch.batchId : null;
      const existingItems = append && importBatch?.items?.length ? [...importBatch.items] : [];
      if (!append && importBatch?.batchId) {
        api(`/api/import/stage/${encodeURIComponent(importBatch.batchId)}`, { method: "DELETE" }).catch(() => {});
      }

      setImportBatch({
        batchId: activeBatchId,
        items: existingItems,
        uploading: true,
        uploadDone: 0,
        uploadTotal: valid.length,
        formatChoice: importBatch?.formatChoice || "keep_original",
        committing: false,
      });

      const newlyStaged = [];
      let failed = 0;

      for (let i = 0; i < valid.length; i++) {
        const { file, relPath } = valid[i];
        try {
          const qs = new URLSearchParams({ filename: file.name });
          if (activeBatchId) qs.set("batch_id", activeBatchId);
          if (relPath) qs.set("rel_path", relPath);
          const resp = await fetch(`${API_BASE}/api/import/stage?${qs.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: file,
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || data.ok === false) {
            throw new Error(data.error || `Failed to read ${file.name}`);
          }
          if (!activeBatchId && data.batch_id) activeBatchId = data.batch_id;
          if (data.item) newlyStaged.push(data.item);
        } catch (err) {
          failed++;
          console.warn("[LocalVault] Stage file error:", file.name, err);
        }
        setImportBatch((prev) =>
          prev ? { ...prev, batchId: activeBatchId, uploadDone: i + 1, items: [...existingItems, ...newlyStaged] } : prev
        );
      }

      const allItems = [...existingItems, ...newlyStaged];
      if (!allItems.length) {
        setImportBatch(null);
        notify("Could not read dropped audio files", true);
        return;
      }

      const needsSpotifyConvert = allItems.some((it) => !it.spotify_compatible && it.ext !== "wav");
      const defaultFmt = append && importBatch?.formatChoice ? importBatch.formatChoice : needsSpotifyConvert ? "m4a" : "keep_original";

      setImportBatch({
        batchId: activeBatchId,
        items: allItems,
        uploading: false,
        uploadDone: valid.length,
        uploadTotal: valid.length,
        formatChoice: defaultFmt,
        committing: false,
      });
      setImportSelected((prev) => {
        const next = append ? { ...prev } : {};
        for (const it of allItems) next[it.stage_id] = true;
        return next;
      });
      hydrateImportDraft(allItems);
      importDirtyRef.current = new Set();
      setImportAi(EMPTY_IMPORT_AI);
      runImportAiTag(allItems, "", false);
      if (failed > 0) {
        notify(`Loaded ${plural(newlyStaged.length, "file")} (${failed} skipped)`, true);
      }
    }

    async function handleImportArtSearch() {
      const q = (importArtQuery || `${importMeta.artist} ${importMeta.album || importMeta.title}`).trim();
      if (!q) return;
      setImportSearchingArt(true);
      try {
        const qs = new URLSearchParams({
          q,
          title: importMeta.title || "",
          artist: importMeta.artist || "",
          album: importMeta.album || "",
          manual: "1",
          limit: "6",
        });
        const res = await api(`/api/artwork/search?${qs.toString()}`);
        setImportArtResults(res.results || []);
        if (!(res.results || []).length) notify("No matching cover art found");
      } catch (err) {
        notify(err.message, true);
      } finally {
        setImportSearchingArt(false);
      }
    }

    function handleImportArtFile(e) {
      const f = e.target.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        setImportMeta((m) => ({ ...m, artworkBase64: String(reader.result || ""), artworkUrl: "", fallbackArtworkUrl: "" }));
      };
      reader.readAsDataURL(f);
      e.target.value = "";
    }

    async function handleCommitLocalImport() {
      if (!importBatch?.batchId || importBatch.committing) return;
      const picked = (importBatch.items || []).filter((it) => importSelected[it.stage_id]);
      if (!picked.length) return notify("Select at least one track to import", true);

      const isSingle = importBatch.items.length === 1;
      const needsBackendAi = importAi.status !== "done" && importDirtyRef.current.size === 0;
      setImportBatch((prev) => (prev ? { ...prev, committing: true } : prev));
      try {
        const payloadItems = picked.map((it) => {
          const aiT = importAi.itemTags?.[it.stage_id] || {};
          const tags = {};
          if (isSingle) {
            if (importMeta.title.trim()) tags.title = importMeta.title.trim();
            if (importMeta.artist.trim()) tags.artist = importMeta.artist.trim();
            if (importMeta.album.trim()) tags.album = importMeta.album.trim();
            const aa = (importMeta.album_artist || splitArtistString(importMeta.artist)[0] || importMeta.artist || "").trim();
            if (aa) tags.album_artist = aa;
            if (importMeta.year.trim()) tags.year = importMeta.year.trim();
            if (importMeta.genre.trim()) tags.genre = importMeta.genre.trim();
          } else {
            // Multi-file import: apply per-track AI tags first, then any explicit shared user overrides
            if (aiT.title) tags.title = aiT.title;
            if (importMeta.artist.trim()) tags.artist = importMeta.artist.trim();
            else if (aiT.artist) tags.artist = aiT.artist;
            if (importMeta.album.trim()) tags.album = importMeta.album.trim();
            else if (aiT.album) tags.album = aiT.album;
            if (importMeta.album_artist.trim()) tags.album_artist = importMeta.album_artist.trim();
            else if (aiT.album_artist) tags.album_artist = aiT.album_artist;
            if (importMeta.year.trim()) tags.year = importMeta.year.trim();
            else if (aiT.year) tags.year = aiT.year;
            if (importMeta.genre.trim()) tags.genre = importMeta.genre.trim();
            else if (aiT.genre) tags.genre = aiT.genre;
          }
          const entry = { stage_id: it.stage_id, tags };
          if (importMeta.artworkBase64) entry.artwork_base64 = importMeta.artworkBase64;
          else if (importMeta.artworkUrl.trim()) {
            entry.artwork_url = importMeta.artworkUrl.trim();
            if (importMeta.fallbackArtworkUrl) entry.fallback_artwork_url = importMeta.fallbackArtworkUrl;
          } else if (!isSingle && !it.has_artwork && aiT.artwork_url) {
            entry.artwork_url = aiT.artwork_url;
            if (aiT.fallback_artwork_url) entry.fallback_artwork_url = aiT.fallback_artwork_url;
          }
          return entry;
        });

        const res = await api("/api/import/commit", {
          method: "POST",
          body: JSON.stringify({
            batch_id: importBatch.batchId,
            format_choice: importBatch.formatChoice || "keep_original",
            auto_ai_tag: needsBackendAi,
            items: payloadItems,
          }),
        });
        importReqIdRef.current += 1;
        setImportBatch(null);
        setImportSelected({});
        setImportArtResults([]);
        setImportArtQuery("");
        setImportShowArtTools(false);
        setImportAi(EMPTY_IMPORT_AI);
        const count = res.imported_count || payloadItems.length;
        const firstTitle = isSingle ? importMeta.title || picked[0]?.title : null;
        notify(firstTitle ? `Imported "${firstTitle}" into Local Vault` : `Imported ${plural(count, "track")} into Local Vault`);
        if ((res.errors || []).length) {
          notify(`${res.errors.length} file(s) had import errors`, true);
        }
        refreshLibrary(false);
      } catch (err) {
        notify(`Import failed: ${err.message}`, true);
        setImportBatch((prev) => (prev ? { ...prev, committing: false } : prev));
      }
    }

    function detectDragKind(e) {
      const types = Array.from(e.dataTransfer?.types || []);
      if (types.includes("Files")) return "file";
      if (types.includes("text/uri-list") || types.includes("text/plain")) return "url";
      return null;
    }

    function handleZoneDragEnter(e) {
      e.preventDefault();
      e.stopPropagation();
      dropDepthRef.current += 1;
      setIsDragOver(true);
      setDragKind(detectDragKind(e) || "file");
    }

    function handleZoneDragOver(e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      if (!isDragOver) setIsDragOver(true);
      if (!dragKind) setDragKind(detectDragKind(e) || "file");
    }

    function handleZoneDragLeave(e) {
      e.preventDefault();
      e.stopPropagation();
      dropDepthRef.current = Math.max(0, dropDepthRef.current - 1);
      if (dropDepthRef.current === 0) {
        setIsDragOver(false);
        setDragKind(null);
      }
    }

    async function handleDrop(e) {
      e.preventDefault();
      e.stopPropagation();
      dropDepthRef.current = 0;
      setIsDragOver(false);
      setDragKind(null);

      // 1. Check for dropped local music file(s) or folder(s) first
      const hasFiles =
        (e.dataTransfer?.files && e.dataTransfer.files.length > 0) ||
        Array.from(e.dataTransfer?.types || []).includes("Files");
      if (hasFiles) {
        const audioEntries = await collectDroppedAudioFiles(e.dataTransfer);
        if (audioEntries.length > 0) {
          await handleStageLocalFiles(audioEntries, { append: false });
          return;
        }
      }

      // 2. Otherwise inspect dropped music link (YouTube, SoundCloud, Bandcamp, etc.)
      const dropped = e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "";
      const match = dropped.match(/https?:\/\/[^\s]+/i);
      if (match) {
        cancelLocalImport();
        setUrlInput(match[0]);
        handleProbe(match[0]);
      } else {
        notify("Drop an audio file (MP3, M4A, WAV, FLAC, AIFF, OGG, OPUS) or a music link", true);
      }
    }

    async function handlePlayTrack(track, contextTracks = [], opts = {}) {
      let activeIndex = spotifyIndex;
      let spItem = resolvedByTrackId.get(track.id) || resolveSpotifyItem(track, activeIndex);
      // If Spotify hadn't finished indexing Local Files when Local Vault first mounted, refresh once on demand
      if (!spItem) {
        try {
          const fresh = await loadSpotifyLocalIndex();
          if (fresh.length) {
            setSpotifyItems(fresh);
            activeIndex = buildSpotifyIndex(fresh);
            spItem = resolveSpotifyItem(track, activeIndex);
          }
        } catch {}
      }
      if (spItem) {
        // Toggle Play/Pause if this exact track is already active in Spotify (unless starting a collection)
        const live = getCurrentSpotifyPlayback();
        if (
          !opts.forceStart &&
          live.uri &&
          (live.uri === spItem.uri ||
            live.uri === spItem.altSynced?.uri ||
            live.uri === spItem.importedItem?.uri ||
            live.uri === spItem.importedItem?.episodeUri)
        ) {
          try {
            Spicetify.Player.togglePlay();
            return;
          } catch {}
        }
        try {
          await playInSpotifyContext(spItem, activeIndex, contextTracks, opts);
          setPreviewTrack(null);
          return;
        } catch (err) {
          console.warn("[LocalVault] Spotify native play failed:", err);
          notify("Spotify couldn't play this local track directly — playing local preview", true);
        }
      } else {
        reportPlaybackDiag({
          strategy: "unmatched",
          ok: false,
          title: track.title,
          ext: track.ext,
          spotifyIndexCount: activeIndex.items.length,
        });
        notify(
          activeIndex.items.length === 0
            ? "Enable Local Files in Spotify Settings for native playback — playing local preview"
            : "Not indexed in Spotify Local Files yet — playing local preview"
        );
      }
      previewContextRef.current = contextTracks?.length ? contextTracks : [track];
      setPreviewTrack(track);
    }

    function isCollectionPlaying(tracksList, collectionKey = null) {
      if (!nowPlaying.uri || !tracksList?.length) return false;
      if (collectionKey && window.__LV_ACTIVE_QUEUE__?.key !== collectionKey) return false;
      return tracksList.some((t) => {
        const sp = resolvedByTrackId.get(t.id);
        return (
          sp &&
          (nowPlaying.uri === sp.uri ||
            (sp.altSynced && nowPlaying.uri === sp.altSynced.uri) ||
            (sp.importedItem &&
              (nowPlaying.uri === sp.importedItem.uri || nowPlaying.uri === sp.importedItem.episodeUri)))
        );
      });
    }

    async function handlePlayCollection(tracksList, { disableShuffle = false, collectionKey = null } = {}) {
      if (!tracksList?.length) return;
      // Only toggle Play/Pause if THIS exact album/artist queue is already active in Spotify
      if (isCollectionPlaying(tracksList, collectionKey)) {
        try {
          Spicetify.Player.togglePlay();
          return;
        } catch {}
      }
      // Pick the first Spotify-indexed track in this album/artist (skipping unindexed lossless files if needed)
      let firstPlayable = tracksList.find((t) => resolvedByTrackId.has(t.id));
      if (!firstPlayable) {
        try {
          const fresh = await loadSpotifyLocalIndex();
          if (fresh.length) {
            setSpotifyItems(fresh);
            const idx = buildSpotifyIndex(fresh);
            firstPlayable = tracksList.find((t) => resolveSpotifyItem(t, idx));
          }
        } catch {}
      }
      await handlePlayTrack(firstPlayable || tracksList[0], tracksList, {
        strictContext: tracksList.length >= 2,
        disableShuffle,
        forceStart: true,
        collectionKey,
      });
    }

    async function handleQueueTracks(tracksList) {
      const uris = (tracksList || [])
        .map((t) => (resolvedByTrackId.get(t.id) || resolveSpotifyItem(t, spotifyIndex))?.uri)
        .filter(Boolean);
      if (!uris.length) return notify("Not indexed in Spotify Local Files yet", true);
      try {
        await Spicetify.addToQueue(uris.map((uri) => ({ uri })));
        notify(`Added ${plural(uris.length, "track")} to queue`);
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleConvertToSpotify(track) {
      try {
        notify(`Converting "${track.title}" to M4A…`);
        await api(`/api/tracks/${encodeURIComponent(track.id)}/convert`, {
          method: "POST",
          body: JSON.stringify({ format: "m4a", keep_original: true }),
        });
        notify(`Saved Spotify-ready M4A for "${track.title}"`);
        refreshLibrary(false);
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleDeleteTracks(tracksList) {
      const list = Array.isArray(tracksList) ? tracksList : [tracksList];
      if (!list.length) return;
      const msg =
        list.length === 1
          ? `Move "${list[0].title}" to Trash?`
          : `Move ${plural(list.length, "track")} to Trash?`;
      if (!confirm(msg)) return;
      try {
        for (const t of list) {
          await api(`/api/tracks/${encodeURIComponent(t.id)}`, { method: "DELETE" });
        }
        notify(`Moved ${plural(list.length, "track")} to Trash`);
        const delSet = new Set(list.map((t) => t.id));
        setSelectedTrackIds((ids) => ids.filter((id) => !delSet.has(id)));
        refreshLibrary(false);
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleTrashRedundantDuplicates() {
      const groups = library.duplicates?.groups || [];
      const toTrash = [];
      for (const g of groups) {
        for (const tid of g.track_ids) {
          if (tid !== g.recommended_keep_id) {
            const tr = tracksById.get(tid);
            if (tr) toTrash.push(tr);
          }
        }
      }
      if (!toTrash.length) return notify("No redundant duplicates to remove");
      await handleDeleteTracks(toTrash);
    }

    async function handleReveal(track) {
      try {
        await api(`/api/tracks/${encodeURIComponent(track.id)}/reveal`, { method: "POST" });
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleMarkAsSingle(tracksList) {
      const list = Array.isArray(tracksList) ? tracksList : [tracksList];
      if (!list.length) return;
      try {
        if (list.length === 1) {
          await api(`/api/tracks/${encodeURIComponent(list[0].id)}`, {
            method: "PATCH",
            body: JSON.stringify({ tags: { album: "Single" } }),
          });
          notify(`Marked "${list[0].title}" as a Single`);
        } else {
          await api("/api/tracks/batch-edit", {
            method: "POST",
            body: JSON.stringify({
              track_ids: list.map((t) => t.id),
              tags: { album: "Single" },
            }),
          });
          notify(`Marked ${plural(list.length, "track")} as Singles`);
        }
        refreshLibrary(false);
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleMergeAlbumSuggestion(sug) {
      try {
        const res = await api("/api/albums/merge", {
          method: "POST",
          body: JSON.stringify({
            track_ids: sug.track_ids,
            target_album: sug.target_album_name,
            target_artist: sug.target_artist,
          }),
        });
        notify(`Merged "${sug.source_album_name}" into "${sug.target_album_name}" (${plural(res.updated_count || 0, "track")})`);
        refreshLibrary(false);
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleManualScan() {
      setScanning(true);
      try {
        await refreshLibrary(true);
        notify("Library rescanned");
      } finally {
        setScanning(false);
      }
    }

    function navigateToArtist(artistName, fallbackNotify = false, { replace = false } = {}) {
      const raw = (artistName || "").trim();
      if (!raw) return false;
      const low = raw.toLowerCase();
      const nk = normKey(raw);
      const artists = library.artists || [];
      const match =
        artists.find((a) => a.name.toLowerCase() === low) ||
        artists.find((a) => normKey(a.name) === nk) ||
        artists.find((a) => (a.raw_variants || []).some((rv) => rv.toLowerCase() === low || normKey(rv) === nk)) ||
        (nk.length >= 3 && artists.find((a) => normKey(a.name).startsWith(nk) || nk.startsWith(normKey(a.name))));
      if (match) {
        navigateVault({ tab: "artists", selectedArtistId: match.id }, { replace });
        return true;
      }
      if (fallbackNotify) {
        navigateVault({ tab: "tracks", trackFilter: "all" }, { replace });
        setSearch(raw);
        notify(`Showing Local Vault tracks matching "${raw}"`);
      }
      return false;
    }

    function navigateToAlbum(albumName, artistName, fallbackNotify = false, { replace = false } = {}) {
      const raw = (albumName || "").trim();
      if (!raw) return false;
      const low = raw.toLowerCase();
      const nk = normKey(raw);
      const albums = library.albums || [];
      const match =
        albums.find(
          (a) =>
            (a.name.toLowerCase() === low || normKey(a.name) === nk) &&
            (!artistName || a.artist.toLowerCase() === artistName.toLowerCase())
        ) || albums.find((a) => a.name.toLowerCase() === low || normKey(a.name) === nk);
      if (match) {
        navigateVault({ tab: "albums", selectedAlbumId: match.id }, { replace });
        return true;
      }
      if (fallbackNotify) {
        navigateVault({ tab: "tracks", trackFilter: "all" }, { replace });
        setSearch(raw);
      }
      return false;
    }

    // Handle deep-link navigation from anywhere in Spotify (e.g. clicking a local artist in Now Playing or a playlist!)
    const navHandlersRef = React.useRef(null);
    navHandlersRef.current = {
      applyNav: (req, opts = {}) => {
        if (!req || !req.name) return false;
        if (req.type === "artist") return navigateToArtist(req.name, true, opts);
        if (req.type === "album") return navigateToAlbum(req.name, req.artist || "", true, opts);
        return false;
      },
    };

    React.useEffect(() => {
      if (window.__LOCAL_VAULT_PENDING_NAV__ && (library.artists?.length || library.tracks?.length)) {
        const pending = window.__LOCAL_VAULT_PENDING_NAV__;
        window.__LOCAL_VAULT_PENDING_NAV__ = null;
        navHandlersRef.current.applyNav(pending, { replace: true });
      }
    }, [library.artists, library.tracks]);

    React.useEffect(() => {
      const onNav = (e) => {
        const req = e?.detail || window.__LOCAL_VAULT_PENDING_NAV__;
        if (!req) return;
        window.__LOCAL_VAULT_PENDING_NAV__ = null;
        navHandlersRef.current?.applyNav(req);
      };
      window.addEventListener("lv:navigate", onNav);
      return () => window.removeEventListener("lv:navigate", onNav);
    }, []);

    function watchPostImportUpdates() {
      // Poll live LUC upload queue & Imported list only while modal is open or uploads are active
      let ticks = 0;
      let idleAfterClose = 0;
      if (lucRefreshTimerRef.current) clearInterval(lucRefreshTimerRef.current);
      lucRefreshTimerRef.current = setInterval(() => {
        ticks++;
        let activeCount = 0;
        const lucApi = getSpotifyLucApi();
        if (lucApi?.queue?.getJobsSnapshot) {
          try {
            const active = lucApi.queue.getJobsSnapshot() || [];
            const failed = lucApi.queue.getFailedJobsSnapshot?.() || [];
            activeCount = active.length;
            const seen = new Set(active.map((j) => j.id));
            const merged = [...active, ...failed.filter((fj) => !seen.has(fj.id))];
            setLucJobs(merged);
          } catch {}
        }
        loadSpotifyLocalIndex().then(setSpotifyItems).catch(() => {});

        const store = getSpotifyReduxStore();
        const st = store?.getState?.();
        const modalOpen = Boolean(st?.ui?.libraryUserCustomizationModal?.isOpen || st?.libraryUserCustomizationModal?.isOpen);
        if (!modalOpen && activeCount === 0 && ticks >= 2) {
          idleAfterClose++;
        } else {
          idleAfterClose = 0;
        }
        if (idleAfterClose >= 2 || ticks >= 20) {
          clearInterval(lucRefreshTimerRef.current);
          lucRefreshTimerRef.current = null;
        }
      }, 2500);
    }

    async function handleUploadToSpotify(tracksList = []) {
      const list = Array.isArray(tracksList) ? tracksList.filter(Boolean) : [tracksList].filter(Boolean);
      const lucApi = getSpotifyLucApi();

      // Detect early when Spotify's Import to Library beta isn't rolled out to this account/region
      const flagState = getSpotifyCloudImportFlagState();
      if (flagState === false) {
        reportPlaybackDiag({ strategy: "luc-flag", ok: false, reason: "flag-disabled" });
        return notify(CLOUD_IMPORT_UNAVAILABLE_MSG, true);
      }

      if (!list.length) {
        if (openSpotifyImportModal([])) {
          watchPostImportUpdates();
          return;
        }
        return notify(CLOUD_IMPORT_UNAVAILABLE_MSG, true);
      }

      // Refresh Spotify index once on demand if any track lacks a local URI
      let activeIndex = spotifyIndex;
      if (list.some((t) => !(resolvedByTrackId.get(t.id) || resolveSpotifyItem(t, activeIndex)))) {
        try {
          const fresh = await loadSpotifyLocalIndex();
          if (fresh.length) {
            setSpotifyItems(fresh);
            activeIndex = buildSpotifyIndex(fresh);
          }
        } catch {}
      }

      const pending = list.filter((t) => !resolveSpotifyItem(t, activeIndex)?.isImported);
      if (!pending.length) {
        return notify(list.length === 1 ? `"${list[0].title}" is already imported to Spotify` : "Selected tracks are already imported to Spotify");
      }

      const localUris = [];
      const unindexed = [];
      for (const t of pending) {
        const sp = resolveSpotifyItem(t, activeIndex);
        const lUri =
          (sp?.uri?.startsWith("spotify:local:") ? sp.uri : "") ||
          (sp?.localFileUri?.startsWith("spotify:local:") ? sp.localFileUri : "");
        if (lUri) localUris.push(lUri);
        else unindexed.push(t);
      }

      // Path 1: Open Spotify's official Import modal pre-loaded with exact track(s) (handles quota, disclosure, native upload)
      if (localUris.length > 0 && openSpotifyImportModal(localUris)) {
        if (localUris.length > 10) {
          notify(`Opened Spotify Import for the first 10 of ${localUris.length} tracks (Spotify batch limit)`);
        }
        watchPostImportUpdates();
        return;
      }

      // Path 2: Direct upload via Spotify's LibraryUserCustomizationAPI for tracks not yet in LocalFilesAPI
      const uploadable = unindexed.filter((t) => t.spotify_compatible || t.ext === "wav");
      if (lucApi?.queue?.submit && uploadable.length > 0) {
        if (typeof lucApi.getLibraryUserCustomizationQuota === "function") {
          try {
            const quota = await lucApi.getLibraryUserCustomizationQuota();
            if (!quota) {
              reportPlaybackDiag({ strategy: "luc-quota", ok: false, reason: "null-quota" });
              return notify(CLOUD_IMPORT_UNAVAILABLE_MSG, true);
            }
            const firstDurMs = Math.round((Number(uploadable[0].duration) || 0) * 1000);
            if (firstDurMs > 0 && typeof quota.remainingDurationMs === "number" && quota.remainingDurationMs < firstDurMs) {
              return notify("Spotify Import to Library duration quota is full — remove an older imported track first.", true);
            }
          } catch (quotaErr) {
            const status = quotaErr?.status || quotaErr?.code || "";
            reportPlaybackDiag({ strategy: "luc-quota", ok: false, status, message: String(quotaErr?.message || quotaErr) });
            if (status === 403 || status === 404) {
              return notify(CLOUD_IMPORT_UNAVAILABLE_MSG, true);
            }
          }
        }
        let started = 0;
        for (const t of uploadable.slice(0, 10)) {
          try {
            await uploadTrackDirectlyToSpotify(lucApi, t);
            started++;
          } catch (err) {
            notify(`Could not upload "${t.title}": ${err.message}`, true);
          }
        }
        if (started > 0) {
          notify(started === 1 ? `Uploading "${uploadable[0].title}" to Spotify…` : `Uploading ${plural(started, "track")} to Spotify…`);
          watchPostImportUpdates();
        }
        return;
      }

      // Path 3: Warn if non-Spotify lossless format needs conversion, or open Spotify's Import dialog directly
      if (unindexed.length > 0 && uploadable.length === 0) {
        return notify("Convert FLAC/lossless tracks to M4A first before uploading to Spotify", true);
      }
      if (openSpotifyImportModal([])) {
        notify("Opened Spotify Import — select the audio file(s) to upload");
        watchPostImportUpdates();
        return;
      }
      notify(CLOUD_IMPORT_UNAVAILABLE_MSG, true);
    }

    function getDefaultSortDir(field) {
      return field === "recent" || field === "bitrate" || field === "duration" || field === "spotify" ? "desc" : "asc";
    }

    function handleColumnSort(field) {
      const defDir = getDefaultSortDir(field);
      if (sortBy === field) {
        if (field === "recent") {
          setSortDir((d) => (d === "desc" ? "asc" : "desc"));
        } else if (sortDir === defDir) {
          // 2nd click: reverse direction
          setSortDir(defDir === "asc" ? "desc" : "asc");
        } else {
          // 3rd click: clear sort back to default (Recently Added), matching Spotify
          setSortBy("recent");
          setSortDir("desc");
        }
      } else {
        setSortBy(field);
        setSortDir(defDir);
      }
    }

    function toggleTrackFilter(nextFilter) {
      const next = trackFilter === nextFilter ? "all" : nextFilter;
      navigateVault({ tab: "tracks", trackFilter: next }, { replace: true });
    }

    function toggleSelectTrack(id, shiftKey = false, visibleList = []) {
      setSelectedTrackIds((prev) => {
        if (shiftKey && lastClickedId && visibleList.length) {
          const i1 = visibleList.findIndex((t) => t.id === lastClickedId);
          const i2 = visibleList.findIndex((t) => t.id === id);
          if (i1 !== -1 && i2 !== -1) {
            const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
            const range = visibleList.slice(lo, hi + 1).map((t) => t.id);
            return Array.from(new Set([...prev, ...range]));
          }
        }
        return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      });
      setLastClickedId(id);
    }

    const deferredSearch = typeof React.useDeferredValue === "function" ? React.useDeferredValue(search) : search;
    const queryLower = deferredSearch.trim().toLowerCase();

    const spotifyIndex = React.useMemo(() => buildSpotifyIndex(spotifyItems), [spotifyItems]);
    const resolvedByTrackId = React.useMemo(() => {
      const m = new Map();
      if (!spotifyIndex.items.length) return m;
      for (const t of library.tracks || []) {
        const sp = resolveSpotifyItem(t, spotifyIndex);
        if (sp) m.set(t.id, sp);
      }
      return m;
    }, [library.tracks, spotifyIndex]);

    const importedCounts = React.useMemo(() => {
      let imported = 0;
      const total = (library.tracks || []).length;
      for (const t of library.tracks || []) {
        if (resolvedByTrackId.get(t.id)?.isImported) imported++;
      }
      return { imported, notImported: Math.max(0, total - imported) };
    }, [library.tracks, resolvedByTrackId]);

    const uploadJobByTrackId = React.useMemo(() => {
      const m = new Map();
      if (!lucJobs.length) return m;
      const byUri = new Map();
      const byTitle = new Map();
      for (const j of lucJobs) {
        if (j?.localFileUri) byUri.set(j.localFileUri, j);
        const nt = normKey(j?.displayTitle || "");
        if (nt) byTitle.set(nt, j);
      }
      for (const t of library.tracks || []) {
        const sp = resolvedByTrackId.get(t.id);
        const hit =
          (sp?.uri && byUri.get(sp.uri)) ||
          (sp?.localFileUri && byUri.get(sp.localFileUri)) ||
          byTitle.get(normKey(t.title)) ||
          null;
        if (hit) m.set(t.id, hit);
      }
      return m;
    }, [lucJobs, library.tracks, resolvedByTrackId]);

    const selectedIdSet = React.useMemo(() => new Set(selectedTrackIds), [selectedTrackIds]);
    const contextMenuTrackIdSet = React.useMemo(
      () => new Set((contextMenu?.tracks || []).map((x) => x.id)),
      [contextMenu]
    );

    const tracksById = React.useMemo(() => {
      const m = new Map();
      for (const t of library.tracks || []) m.set(t.id, t);
      return m;
    }, [library.tracks]);

    const rowActionsRef = React.useRef(null);
    rowActionsRef.current = {
      play: handlePlayTrack,
      toggleSelect: toggleSelectTrack,
      goArtist: navigateToArtist,
      goAlbum: navigateToAlbum,
      uploadSpotify: handleUploadToSpotify,
      openMenu: (t, isSelected, x, y, ctxTracks) => {
        const useMulti = isSelected && selectedTrackIds.length > 1;
        const menuTracks = useMulti
          ? selectedTrackIds.map((id) => tracksById.get(id)).filter(Boolean)
          : [t];
        setContextMenu({ tracks: menuTracks, x, y, contextTracks: ctxTracks });
      },
    };

    const artistOptionsForProbe = React.useMemo(
      () =>
        (library.artists || [])
          .filter((a) => a.name && a.name !== "Unknown Artist")
          .map((a) => ({ value: a.name, artworkUrl: a.portrait_url || a.artwork_url, meta: plural(a.track_count, "track") })),
      [library.artists]
    );

    const albumOptionsForProbe = React.useMemo(
      () => [
        { value: "Single", sub: "Standalone track (not shown as an album)", artworkUrl: null, meta: "Single" },
        ...(library.albums || [])
          .filter((a) => a.name && !["unknown album", "singles", "single"].includes(a.name.trim().toLowerCase()))
          .map((a) => ({ value: a.name, sub: a.artist, artworkUrl: a.artwork_url, meta: plural(a.track_count, "track") })),
      ],
      [library.albums]
    );

    const filteredTracks = React.useMemo(() => {
      let list = [...(library.tracks || [])];
      if (trackFilter === "imported") {
        list = list.filter((t) => Boolean(resolvedByTrackId.get(t.id)?.isImported));
      } else if (trackFilter === "not_imported") {
        list = list.filter((t) => !resolvedByTrackId.get(t.id)?.isImported);
      } else if (trackFilter === "needs_meta") {
        list = list.filter((t) => !t.has_artwork || t.artist === "Unknown Artist" || t.album === "Unknown Album");
      } else if (trackFilter === "duplicates") {
        list = list.filter((t) => t.is_duplicate);
      } else if (trackFilter === "incompatible") {
        list = list.filter((t) => !t.spotify_compatible);
      } else if (trackFilter === "lossless") {
        list = list.filter((t) => ["flac", "wav", "aiff", "aif"].includes(t.ext));
      } else if (trackFilter.startsWith("folder:")) {
        const f = trackFilter.slice(7);
        list = list.filter((t) => t.folder === f);
      }

      if (queryLower) {
        list = list.filter(
          (t) =>
            (t.title || "").toLowerCase().includes(queryLower) ||
            (t.artist || "").toLowerCase().includes(queryLower) ||
            (t.primary_artist || "").toLowerCase().includes(queryLower) ||
            (t.album || "").toLowerCase().includes(queryLower) ||
            (t.ext || "").toLowerCase().includes(queryLower)
        );
      }

      const dir = sortDir === "asc" ? 1 : -1;
      list.sort((a, b) => {
        if (trackFilter === "duplicates" && sortBy === "recent") {
          // Group duplicate pairs together cleanly
          const cmp = (a.title || "").localeCompare(b.title || "");
          if (cmp !== 0) return cmp;
          return (b.is_recommended_keep ? 1 : 0) - (a.is_recommended_keep ? 1 : 0);
        }
        if (sortBy === "spotify") {
          const ai = resolvedByTrackId.get(a.id)?.isImported ? 1 : 0;
          const bi = resolvedByTrackId.get(b.id)?.isImported ? 1 : 0;
          if (ai !== bi) return dir * (ai - bi);
          return (b.added_at || 0) - (a.added_at || 0);
        }
        if (sortBy === "title") return dir * (a.title || "").localeCompare(b.title || "");
        if (sortBy === "artist") return dir * (a.primary_artist || a.artist || "").localeCompare(b.primary_artist || b.artist || "");
        if (sortBy === "album") return dir * (a.album || "").localeCompare(b.album || "");
        if (sortBy === "bitrate") return dir * ((a.bitrate || 0) - (b.bitrate || 0));
        if (sortBy === "duration") return dir * ((a.duration || 0) - (b.duration || 0));
        return dir * ((a.added_at || 0) - (b.added_at || 0));
      });
      return list;
    }, [library.tracks, trackFilter, queryLower, sortBy, sortDir, resolvedByTrackId]);

    const filteredAlbums = React.useMemo(() => {
      let list = [...(library.albums || [])].filter(
        (a) => a.name && !["unknown album", "singles", "single"].includes(a.name.trim().toLowerCase())
      );
      if (queryLower) {
        list = list.filter(
          (a) => a.name.toLowerCase().includes(queryLower) || a.artist.toLowerCase().includes(queryLower)
        );
      }
      const dir = albumSortDir === "asc" ? 1 : -1;
      list.sort((a, b) => {
        if (albumSort === "artist") return dir * (a.artist || "").localeCompare(b.artist || "");
        if (albumSort === "year") return dir * (a.year || "").localeCompare(b.year || "");
        if (albumSort === "recent") return dir * ((a.added_at || 0) - (b.added_at || 0));
        if (albumSort === "tracks") return dir * ((a.track_count || 0) - (b.track_count || 0));
        return dir * (a.name || "").localeCompare(b.name || "");
      });
      return list;
    }, [library.albums, queryLower, albumSort, albumSortDir]);

    const filteredSingles = React.useMemo(() => {
      const idSet = Array.isArray(library.single_track_ids) ? new Set(library.single_track_ids) : null;
      let list = (library.tracks || []).filter((t) =>
        idSet
          ? idSet.has(t.id)
          : ["", "unknown album", "singles", "single"].includes((t.album || "").trim().toLowerCase())
      );
      if (queryLower) {
        list = list.filter(
          (t) =>
            (t.title || "").toLowerCase().includes(queryLower) ||
            (t.artist || "").toLowerCase().includes(queryLower) ||
            (t.primary_artist || "").toLowerCase().includes(queryLower)
        );
      }
      return list;
    }, [library.tracks, library.single_track_ids, queryLower]);

    const filteredArtists = React.useMemo(() => {
      let list = [...(library.artists || [])];
      if (queryLower) {
        list = list.filter((a) => a.name.toLowerCase().includes(queryLower));
      }
      const dir = artistSortDir === "asc" ? 1 : -1;
      list.sort((a, b) => {
        if (artistSort === "name") return dir * (a.name || "").localeCompare(b.name || "");
        if (artistSort === "albums") return dir * ((a.album_count || 0) - (b.album_count || 0));
        if (artistSort === "recent") return dir * ((a.added_at || 0) - (b.added_at || 0));
        return dir * ((a.track_count || 0) - (b.track_count || 0));
      });
      return list;
    }, [library.artists, queryLower, artistSort, artistSortDir]);

    // Native Spotify-Style Track Table (# Play-on-hover, clickable columns, right-click & ... menus)
    function renderTrackTable(tracksList, { sortable = true } = {}) {
      if (!tracksList.length) {
        return h("div", { className: "lv-empty" }, "No local tracks match this view.");
      }

      const showCheck = selectMode || selectedTrackIds.length > 0;
      const sortArrow = (field) =>
        sortable && sortBy === field
          ? h(Icon, { name: sortDir === "asc" ? "chevronUp" : "chevronDown", size: 12 })
          : null;
      activeTracksListRef.current = tracksList;
      const TrackRow = getTrackRowComponent();
      const showDupBadge = trackFilter === "duplicates";

      return h(
        "div",
        { className: "lv-track-table" },
        h(
          "div",
          { className: "lv-track-row lv-track-head" },
          h(
            "div",
            { className: "lv-idx-cell" },
            showCheck
              ? h("input", {
                  type: "checkbox",
                  checked: tracksList.length > 0 && tracksList.every((t) => selectedIdSet.has(t.id)),
                  onChange: (e) => {
                    if (e.target.checked) {
                      setSelectedTrackIds(Array.from(new Set([...selectedTrackIds, ...tracksList.map((t) => t.id)])));
                    } else {
                      const rem = new Set(tracksList.map((t) => t.id));
                      setSelectedTrackIds(selectedTrackIds.filter((id) => !rem.has(id)));
                    }
                  },
                })
              : "#"
          ),
          sortable
            ? h(
                "button",
                { className: `lv-col-sort ${sortBy === "title" ? "active" : ""}`, onClick: () => handleColumnSort("title") },
                "Title",
                sortArrow("title")
              )
            : h("span", null, "Title"),
          sortable
            ? h(
                "button",
                { className: `lv-col-sort lv-col-album ${sortBy === "album" ? "active" : ""}`, onClick: () => handleColumnSort("album") },
                "Album",
                sortArrow("album")
              )
            : h("span", { className: "lv-col-album" }, "Album"),
          sortable
            ? h(
                "button",
                { className: `lv-col-sort ${sortBy === "spotify" ? "active" : ""}`, onClick: () => handleColumnSort("spotify") },
                "Spotify",
                sortArrow("spotify")
              )
            : h("span", null, "Spotify"),
          sortable
            ? h(
                "button",
                { className: `lv-col-sort ${sortBy === "bitrate" ? "active" : ""}`, onClick: () => handleColumnSort("bitrate") },
                "Quality",
                sortArrow("bitrate")
              )
            : h("span", null, "Quality"),
          sortable
            ? h(
                "button",
                {
                  className: `lv-col-sort ${sortBy === "duration" ? "active" : ""}`,
                  style: { justifyContent: "flex-end", width: "100%" },
                  title: "Duration",
                  onClick: () => handleColumnSort("duration"),
                },
                sortArrow("duration"),
                h(Icon, { name: "clock", size: 13 })
              )
            : h("span", { className: "lv-col-dur" }, h(Icon, { name: "clock", size: 13 })),
          h("span", null, "")
        ),
        tracksList.map((t, index) => {
          const spItem = resolvedByTrackId.get(t.id) || null;
          const isCurrent = Boolean(
            spItem &&
              (nowPlaying.uri === spItem.uri ||
                (spItem.altSynced && nowPlaying.uri === spItem.altSynced.uri) ||
                (spItem.importedItem &&
                  (nowPlaying.uri === spItem.importedItem.uri || nowPlaying.uri === spItem.importedItem.episodeUri)))
          );
          return h(TrackRow, {
            key: t.id,
            t,
            index,
            spReady: Boolean(spItem),
            isImported: Boolean(spItem?.isImported),
            uploadJob: uploadJobByTrackId.get(t.id) || null,
            isCurrent,
            isPlayingThis: Boolean(isCurrent && nowPlaying.isPlaying),
            isSelected: selectedIdSet.has(t.id),
            menuOpen: contextMenuTrackIdSet.has(t.id),
            showCheck,
            showDupBadge,
            selectMode,
            actionsRef: rowActionsRef,
            tracksListRef: activeTracksListRef,
          });
        })
      );
    }

    function renderImportCard() {
      if (!importBatch) return null;
      const items = importBatch.items || [];
      const isSingle = items.length === 1;
      const first = items[0] || {};
      const selectedCount = items.filter((it) => importSelected[it.stage_id]).length;
      const totalDuration = items.reduce((acc, it) => acc + (it.duration || 0), 0);
      const allNative = items.length > 0 && items.every((it) => it.spotify_compatible);
      const anyNonNative = items.some((it) => !it.spotify_compatible);
      const extSet = Array.from(new Set(items.map((it) => (it.ext || "").toUpperCase()).filter(Boolean)));
      const extLabel = extSet.join(" / ") || "AUDIO";
      const embeddedArtUrl = items.find((it) => it.artwork_url)?.artwork_url
        ? `${API_BASE}${items.find((it) => it.artwork_url).artwork_url}`
        : null;
      const previewArt = importMeta.artworkBase64 || importMeta.artworkUrl || embeddedArtUrl;

      const formatOptions = [
        {
          value: "keep_original",
          label: isSingle
            ? `Keep Original (${(first.ext || "").toUpperCase()}${first.bitrate ? ` · ${first.bitrate}k` : ""})`
            : `Keep Original (${extLabel})`,
          sub: allNative
            ? "Zero re-encoding — copies directly into Spotify Local Files"
            : "Untouched source audio (WAV plays on Desktop; FLAC/OGG/OPUS need M4A)",
        },
        {
          value: "m4a",
          label: "Best for Spotify (M4A · AAC 256k)",
          sub: "Universal Spotify compatibility with embedded square cover art",
        },
        {
          value: "mp3",
          label: "MP3 (320 kbps)",
          sub: "Maximum compatibility across every player and device",
        },
        ...(anyNonNative
          ? [
              {
                value: "keep_and_m4a",
                label: "Keep Original + Spotify M4A",
                sub: "Archives original lossless file alongside a Spotify-ready M4A copy",
              },
            ]
          : []),
      ];

      const artChoices = importArtResults.length > 0 ? importArtResults : importAi.artCandidates || [];

      return h(
        "div",
        { className: "lv-probe-card" },
        importBatch.uploading &&
          h(
            "div",
            { style: { padding: "6px 0" } },
            h("div", { style: { fontSize: 14, fontWeight: 600 } }, `Inspecting audio (${importBatch.uploadDone} / ${importBatch.uploadTotal})…`),
            h(
              "div",
              { className: "lv-progress-bar", style: { marginTop: 8 } },
              h("div", {
                className: "lv-progress-fill",
                style: { width: `${Math.round((importBatch.uploadDone / Math.max(1, importBatch.uploadTotal)) * 100)}%` },
              })
            )
          ),

        !importBatch.uploading &&
          items.length > 0 &&
          h(
            React.Fragment,
            null,
            h(
              "div",
              { className: "lv-probe-top" },
              h(
                "div",
                { className: "lv-probe-art", style: { overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center" } },
                h(SafeArt, { src: previewArt, iconName: "music", iconSize: 34 })
              ),
              h(
                "div",
                { style: { minWidth: 0 } },
                h(
                  "div",
                  { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 } },
                  h(
                    "span",
                    { style: { fontSize: 12, color: "var(--lv-subtext)" } },
                    isSingle
                      ? `${(first.ext || "").toUpperCase()}${first.bitrate ? ` · ${first.bitrate} kbps` : ""} · ${formatDuration(first.duration)} · ${formatSize(first.size)}`
                      : `${plural(items.length, "file")} · ${extLabel} · ${formatDuration(totalDuration)}`
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "lv-btn lv-btn-sm lv-btn-ghost",
                      onClick: () => {
                        if (fileInputRef.current) {
                          fileInputRef.current.dataset.mode = "append";
                          fileInputRef.current.click();
                        }
                      },
                    },
                    h(Icon, { name: "plus", size: 13 }),
                    "Add Files"
                  )
                ),
                h(
                  "h3",
                  { className: "lv-truncate", style: { margin: "0 0 3px", fontSize: 20, fontWeight: 700 } },
                  isSingle ? importMeta.title || first.title || first.original_filename : importMeta.album || `${plural(items.length, "Track")} Ready to Import`
                ),
                h(
                  "div",
                  { className: "lv-truncate", style: { fontSize: 13, color: "var(--lv-subtext)" } },
                  isSingle ? importMeta.artist || first.artist || "Unknown Artist" : importMeta.artist || "Per-track tags & AI cleanup ready"
                ),
                h(
                  "div",
                  { className: "lv-add-meta-row" },
                  h(
                    "div",
                    { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flex: 1, minWidth: 200 } },
                    h("span", { style: { fontSize: 12, color: "var(--lv-subtext)" } }, "Format"),
                    h(GlassSelect, {
                      value: importBatch.formatChoice || "keep_original",
                      options: formatOptions,
                      onChange: (val) => setImportBatch((prev) => (prev ? { ...prev, formatChoice: val } : prev)),
                      style: { width: "auto", minWidth: 210, height: 32, fontSize: 12.5 },
                    })
                  ),
                  h(
                    "span",
                    { style: { fontSize: 12, fontWeight: 500, color: allNative ? "var(--lv-success)" : "var(--lv-subtext)" } },
                    allNative ? "Spotify Native" : "M4A conversion ready"
                  )
                )
              )
            ),

            // Compact inline AI auto-tagging status & optional hint refinement
            h(
              "div",
              { className: "lv-ai-status-bar" },
              h(
                "div",
                { className: `lv-ai-status-pill ${importAi.status === "done" ? "ready" : ""}` },
                h(Icon, { name: "sparkles", size: 13 }),
                importAi.status === "running"
                  ? "AI tagging metadata & artwork…"
                  : importAi.status === "done"
                  ? `AI tagged${importAi.provider && importAi.provider !== "music-db" ? ` · ${importAi.provider}` : ""}${importAi.reason ? ` — ${importAi.reason}` : ""}`
                  : importAi.status === "error"
                  ? "AI tag unavailable — using file tags"
                  : "Metadata"
              ),
              h(
                "div",
                { style: { display: "flex", alignItems: "center", gap: 4 } },
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-btn lv-btn-sm lv-btn-ghost",
                    onClick: () => setImportShowArtTools((v) => !v),
                  },
                  h(Icon, { name: "image", size: 12 }),
                  importShowArtTools ? "Hide Art" : "Artwork"
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-btn lv-btn-sm lv-btn-ghost",
                    disabled: importAi.status === "running",
                    onClick: () => setImportAi((prev) => ({ ...prev, showHint: !prev.showHint })),
                  },
                  h(Icon, { name: "sparkles", size: 12 }),
                  importAi.showHint ? "Hide Hint" : "Refine AI"
                )
              )
            ),

            importAi.showHint &&
              h(
                "div",
                { className: "lv-hint-box" },
                h("input", {
                  className: "lv-input",
                  style: { flex: 1, height: 32, fontSize: 12.5 },
                  placeholder: 'Hint for AI — e.g. "Kanye West Yandhi leak (2018)"…',
                  value: importAi.userHint,
                  onChange: (e) => setImportAi((prev) => ({ ...prev, userHint: e.target.value })),
                  onKeyDown: (e) => e.key === "Enter" && importAi.status !== "running" && runImportAiTag(items, importAi.userHint, true),
                }),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-btn lv-btn-sm lv-btn-primary",
                    disabled: importAi.status === "running",
                    onClick: () => runImportAiTag(items, importAi.userHint, true),
                  },
                  importAi.status === "running" ? "Tagging…" : "Re-tag"
                )
              ),

            isSingle &&
              (importAi.candidates || []).length > 1 &&
              h(
                "div",
                { className: "lv-rank-pills", style: { marginTop: 0, marginBottom: 10 } },
                importAi.candidates.map((cand, cIdx) =>
                  h(
                    "button",
                    {
                      key: `imp-c-${cIdx}`,
                      type: "button",
                      className: `lv-rank-pill ${importAi.selectedCand === cIdx ? "active" : ""}`,
                      title: cand.reason || cand.label,
                      onClick: () => applyImportCandidate(cIdx),
                    },
                    h("span", { className: "lv-rank-num" }, `#${cand.rank || cIdx + 1}`),
                    h("span", null, cand.label || `${cand.artist} · ${cand.album}`)
                  )
                )
              ),

            // Compact Cover Art Strip (shown when AI found art or user opened Artwork tools)
            (artChoices.length > 0 || importShowArtTools) &&
              h(
                "div",
                { style: { marginBottom: 12 } },
                importShowArtTools &&
                  h(
                    "div",
                    { style: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 8 } },
                    h("input", {
                      className: "lv-input",
                      style: { flex: 1, minWidth: 170, height: 32, fontSize: 12.5 },
                      placeholder: "Search cover art…",
                      value: importArtQuery,
                      onChange: (e) => setImportArtQuery(e.target.value),
                      onKeyDown: (e) => e.key === "Enter" && handleImportArtSearch(),
                    }),
                    h(
                      "button",
                      { type: "button", className: "lv-btn lv-btn-sm", disabled: importSearchingArt, onClick: handleImportArtSearch },
                      importSearchingArt ? "Searching…" : "Search"
                    ),
                    h(
                      "label",
                      { className: "lv-btn lv-btn-sm", style: { cursor: "pointer" } },
                      importMeta.artworkBase64 ? "Uploaded ✓" : "Upload",
                      h("input", { type: "file", accept: "image/*", style: { display: "none" }, onChange: handleImportArtFile })
                    )
                  ),
                (embeddedArtUrl || artChoices.length > 0) &&
                  h(
                    "div",
                    { className: "lv-art-strip-compact" },
                    embeddedArtUrl &&
                      h(
                        "button",
                        {
                          type: "button",
                          className: `lv-art-thumb-btn ${!importMeta.artworkUrl && !importMeta.artworkBase64 ? "selected" : ""}`,
                          title: "Keep file's embedded artwork",
                          onClick: () => {
                            importDirtyRef.current.add("artwork");
                            setImportMeta((m) => ({ ...m, artworkUrl: "", fallbackArtworkUrl: "", artworkBase64: "" }));
                          },
                        },
                        h("img", { src: embeddedArtUrl, alt: "Embedded" }),
                        h("span", { className: "lv-art-thumb-tag" }, "File")
                      ),
                    artChoices.slice(0, 6).map((a, idx) =>
                      h(
                        "button",
                        {
                          key: a.url,
                          type: "button",
                          className: `lv-art-thumb-btn ${importMeta.artworkUrl === a.url ? "selected" : ""}`,
                          title: `${a.album || a.title || a.label} (${a.source || "Web"})`,
                          onClick: () => {
                            importDirtyRef.current.add("artwork");
                            setImportMeta((m) => ({
                              ...m,
                              artworkUrl: a.url,
                              fallbackArtworkUrl: a.thumb || "",
                              artworkBase64: "",
                            }));
                          },
                        },
                        h("img", { src: a.thumb || a.url, alt: a.album || a.title || `Art ${idx + 1}` }),
                        h("span", { className: "lv-art-thumb-tag" }, `#${a.rank || idx + 1}`)
                      )
                    )
                  )
              ),

            h(
              "div",
              { className: "lv-form-grid" },
              isSingle &&
                h(
                  "div",
                  { className: "lv-field" },
                  h("label", null, "Title"),
                  h("input", {
                    className: "lv-input",
                    value: importMeta.title,
                    onChange: (e) => {
                      importDirtyRef.current.add("title");
                      setImportMeta({ ...importMeta, title: e.target.value });
                    },
                  })
                ),
              h(
                "div",
                { className: "lv-field" },
                h("label", null, "Artists"),
                h(MultiArtistCombobox, {
                  value: importMeta.artist,
                  onChange: (val) => {
                    importDirtyRef.current.add("artist");
                    const firstArt = splitArtistString(val)[0] || val;
                    setImportMeta({ ...importMeta, artist: val, album_artist: isSingle ? firstArt : importMeta.album_artist || firstArt });
                  },
                  options: artistOptionsForProbe,
                  placeholder: isSingle ? "Pick or type artists…" : "Override artists (optional)…",
                })
              ),
              h(
                "div",
                { className: "lv-field" },
                h(
                  "div",
                  { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 } },
                  h("label", { style: { marginBottom: 0 } }, "Album"),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `lv-pill ${["single", "singles"].includes((importMeta.album || "").trim().toLowerCase()) ? "active" : ""}`,
                      style: { height: 21, padding: "0 8px", fontSize: 10.5 },
                      onClick: () => {
                        importDirtyRef.current.add("album");
                        setImportMeta({
                          ...importMeta,
                          album: ["single", "singles"].includes((importMeta.album || "").trim().toLowerCase()) ? "" : "Single",
                        });
                      },
                    },
                    ["single", "singles"].includes((importMeta.album || "").trim().toLowerCase()) ? "Single ✓" : "Single"
                  )
                ),
                h(SearchableCombobox, {
                  value: importMeta.album,
                  onChange: (val) => {
                    importDirtyRef.current.add("album");
                    setImportMeta({ ...importMeta, album: val });
                  },
                  options: albumOptionsForProbe,
                  placeholder: isSingle ? "Pick album or mark Single…" : "Shared album (optional)…",
                  iconName: "album",
                })
              ),
              h(
                "div",
                { className: "lv-field" },
                h("label", null, "Year"),
                h("input", {
                  className: "lv-input",
                  placeholder: isSingle ? "2026" : "Keep existing",
                  value: importMeta.year,
                  onChange: (e) => {
                    importDirtyRef.current.add("year");
                    setImportMeta({ ...importMeta, year: e.target.value });
                  },
                })
              )
            ),

            !isSingle &&
              h(
                "div",
                { style: { marginBottom: 14 } },
                h(
                  "div",
                  { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 } },
                  h("span", { style: { fontSize: 12, color: "var(--lv-subtext)" } }, `${selectedCount} of ${items.length} selected`),
                  h(
                    "div",
                    { style: { display: "flex", gap: 6 } },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lv-btn lv-btn-sm lv-btn-ghost",
                        onClick: () => {
                          const all = {};
                          for (const it of items) all[it.stage_id] = true;
                          setImportSelected(all);
                        },
                      },
                      "Select All"
                    ),
                    h("button", { type: "button", className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => setImportSelected({}) }, "Clear")
                  )
                ),
                h(
                  "div",
                  { className: "lv-playlist-entries" },
                  items.map((it, idx) => {
                    const aiT = importAi.itemTags?.[it.stage_id];
                    return h(
                      "label",
                      { key: it.stage_id, className: "lv-playlist-row", style: { cursor: "pointer" } },
                      h("input", {
                        type: "checkbox",
                        checked: Boolean(importSelected[it.stage_id]),
                        onChange: (e) => setImportSelected({ ...importSelected, [it.stage_id]: e.target.checked }),
                      }),
                      h("span", { style: { width: 22, color: "var(--lv-subtext)", fontSize: 12 } }, idx + 1),
                      h("span", { className: "lv-truncate", style: { flex: 1, fontWeight: 500 } }, aiT?.title || it.title || it.original_filename),
                      h("span", { className: "lv-truncate", style: { color: "var(--lv-subtext)", maxWidth: 180 } }, aiT?.artist || it.artist || "Unknown Artist"),
                      h("span", { style: { color: "var(--lv-subtext)", fontSize: 11, fontVariantNumeric: "tabular-nums" } }, `${(it.ext || "").toUpperCase()}${it.bitrate ? ` · ${it.bitrate}k` : ""}`),
                      h("span", { style: { color: "var(--lv-subtext)", fontSize: 12, fontVariantNumeric: "tabular-nums" } }, formatDuration(it.duration))
                    );
                  })
                )
              ),

            h(
              "div",
              { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
              h("button", { type: "button", className: "lv-btn lv-btn-ghost", disabled: importBatch.committing, onClick: cancelLocalImport }, "Cancel"),
              h(
                "button",
                {
                  type: "button",
                  className: "lv-btn lv-btn-primary",
                  disabled: importBatch.committing || selectedCount === 0,
                  onClick: handleCommitLocalImport,
                },
                h(Icon, { name: "upload", size: 14 }),
                importBatch.committing
                  ? "Importing…"
                  : isSingle
                  ? "Import to Library"
                  : `Import ${plural(selectedCount, "Track")}`
              )
            )
          )
      );
    }

    function renderDownloadTab() {
      const probeFormatOptions = (probeResult?.format_options || []).map((opt) => ({
        value: opt.id,
        label: opt.label,
        sub: opt.description,
      }));
      const probePreviewArt = probeAi.chosenArtUrl || probeResult?.thumbnail || null;

      return h(
        "div",
        {
          onDragOver: (e) => {
            if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
              e.preventDefault();
            }
          },
          onDrop: (e) => {
            if (e.target?.closest?.(".lv-dropzone")) return;
            if (e.dataTransfer?.files?.length) handleDrop(e);
          },
        },
        h("input", {
          ref: fileInputRef,
          type: "file",
          multiple: true,
          accept: "audio/*,.mp3,.m4a,.mp4,.wav,.flac,.ogg,.opus,.aac,.aiff,.aif,.wma",
          style: { display: "none" },
          onChange: async (e) => {
            const list = Array.from(e.target.files || []).map((f) => ({ file: f, relPath: f.webkitRelativePath || f.name }));
            const append = e.target.dataset.mode === "append";
            e.target.dataset.mode = "";
            e.target.value = "";
            if (list.length) await handleStageLocalFiles(list, { append });
          },
        }),
        h(
          "button",
          {
            type: "button",
            className: "lv-btn lv-btn-sm lv-btn-ghost",
            style: { marginBottom: 14 },
            onClick: () => navigateVault({ tab: "tracks" }),
          },
          h(Icon, { name: "back", size: 14 }),
          "Library"
        ),
        h(
          "div",
          {
            className: `lv-dropzone ${isDragOver ? "dragover" : ""}`,
            onDragEnter: handleZoneDragEnter,
            onDragOver: handleZoneDragOver,
            onDragLeave: handleZoneDragLeave,
            onDrop: handleDrop,
          },
          h(
            "h2",
            { className: "lv-drop-title" },
            isDragOver ? (dragKind === "file" ? "Drop Audio Files to Import" : "Drop Link to Inspect") : "Add Music"
          ),
          h(
            "p",
            { className: "lv-drop-sub" },
            "Paste a link or drop audio files and folders — tags and cover art are automatically cleaned with AI."
          ),
          h(
            "div",
            { className: "lv-url-bar" },
            h("input", {
              className: "lv-input",
              placeholder: "Paste YouTube, Qobuz, Tidal, Apple Music, Deezer, SoundCloud, or Bandcamp URL…",
              value: urlInput,
              onChange: (e) => setUrlInput(e.target.value),
              onKeyDown: (e) => e.key === "Enter" && handleProbe(),
            }),
            h(
              "button",
              { className: "lv-btn lv-btn-primary", disabled: !online || probing || !urlInput.trim(), onClick: () => handleProbe() },
              probing ? "Inspecting…" : "Inspect"
            )
          ),
          h(
            "div",
            { className: "lv-drop-footer" },
            h(
              "button",
              {
                type: "button",
                className: "lv-btn lv-btn-sm lv-btn-ghost",
                disabled: !online || Boolean(importBatch?.uploading),
                onClick: () => {
                  if (fileInputRef.current) {
                    fileInputRef.current.dataset.mode = "";
                    fileInputRef.current.click();
                  }
                },
              },
              h(Icon, { name: "upload", size: 13 }),
              "Choose Audio Files…"
            )
          )
        ),

        renderImportCard(),

        probeResult &&
          h(
            "div",
            { className: "lv-probe-card" },
            h(
              "div",
              { className: "lv-probe-top" },
              h(
                "div",
                { className: "lv-probe-art", style: { overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center" } },
                h(SafeArt, { src: probePreviewArt, iconSize: 34 })
              ),
              h(
                "div",
                { style: { minWidth: 0 } },
                h(
                  "div",
                  { style: { fontSize: 12, color: "var(--lv-subtext)", marginBottom: 4 } },
                  `${probeResult.extractor || "Web"} · ${probeResult.kind === "playlist" ? plural(probeResult.track_count, "track") : formatDuration(probeResult.duration)}${probeResult.best_source?.label ? ` · ${probeResult.best_source.label}` : ""}`
                ),
                h("h3", { className: "lv-truncate", style: { margin: "0 0 3px", fontSize: 20, fontWeight: 700 } }, metaDraft.title || probeResult.title),
                h("div", { className: "lv-truncate", style: { fontSize: 13, color: "var(--lv-subtext)" } }, metaDraft.artist || probeResult.artist),
                h(
                  "div",
                  { className: "lv-add-meta-row" },
                  h(
                    "div",
                    { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flex: 1, minWidth: 200 } },
                    h("span", { style: { fontSize: 12, color: "var(--lv-subtext)" } }, "Format"),
                    h(GlassSelect, {
                      value: selectedFormat,
                      options: probeFormatOptions,
                      onChange: setSelectedFormat,
                      style: { width: "auto", minWidth: 220, height: 32, fontSize: 12.5 },
                    })
                  ),
                  h(
                    "span",
                    { style: { fontSize: 12, fontWeight: 500, color: probeResult.best_source?.spotify_native ? "var(--lv-success)" : "var(--lv-subtext)" } },
                    probeResult.best_source?.spotify_native ? "Spotify Native" : "Auto-packaged for Spotify"
                  )
                )
              )
            ),

            // Inline AI Auto-Tag status & optional hint
            h(
              "div",
              { className: "lv-ai-status-bar" },
              h(
                "div",
                { className: `lv-ai-status-pill ${probeAi.status === "done" ? "ready" : ""}` },
                h(Icon, { name: "sparkles", size: 13 }),
                probeAi.status === "running"
                  ? "AI tagging metadata & cover art…"
                  : probeAi.status === "done"
                  ? `AI tagged${probeAi.provider && probeAi.provider !== "music-db" ? ` · ${probeAi.provider}` : ""}${probeAi.reason ? ` — ${probeAi.reason}` : ""}`
                  : probeAi.status === "error"
                  ? "AI tag unavailable — using source tags"
                  : "Tags"
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "lv-btn lv-btn-sm lv-btn-ghost",
                  disabled: probeAi.status === "running",
                  onClick: () => setProbeAi((prev) => ({ ...prev, showHint: !prev.showHint })),
                },
                h(Icon, { name: "sparkles", size: 12 }),
                probeAi.showHint ? "Hide Hint" : "Refine AI"
              )
            ),

            probeAi.showHint &&
              h(
                "div",
                { className: "lv-hint-box" },
                h("input", {
                  className: "lv-input",
                  style: { flex: 1, height: 32, fontSize: 12.5 },
                  placeholder: 'Hint for AI — e.g. "Kanye West Bully (2025)" or "Playboi Carti WLR V1"…',
                  value: probeAi.userHint,
                  onChange: (e) => setProbeAi((prev) => ({ ...prev, userHint: e.target.value })),
                  onKeyDown: (e) => e.key === "Enter" && probeAi.status !== "running" && runProbeAiTag(probeResult, probeAi.userHint, true),
                }),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-btn lv-btn-sm lv-btn-primary",
                    disabled: probeAi.status === "running",
                    onClick: () => runProbeAiTag(probeResult, probeAi.userHint, true),
                  },
                  probeAi.status === "running" ? "Tagging…" : "Re-tag"
                )
              ),

            probeResult.kind !== "playlist" &&
              (probeAi.candidates || []).length > 1 &&
              h(
                "div",
                { className: "lv-rank-pills", style: { marginTop: 0, marginBottom: 10 } },
                probeAi.candidates.map((cand, cIdx) =>
                  h(
                    "button",
                    {
                      key: `probe-c-${cIdx}`,
                      type: "button",
                      className: `lv-rank-pill ${probeAi.selectedCand === cIdx ? "active" : ""}`,
                      title: cand.reason || cand.label,
                      onClick: () => applyProbeCandidate(cIdx),
                    },
                    h("span", { className: "lv-rank-num" }, `#${cand.rank || cIdx + 1}`),
                    h("span", null, cand.label || `${cand.artist} · ${cand.album}`)
                  )
                )
              ),

            // Compact cover art picker strip (Source thumbnail + AI ranked covers)
            (probeAi.artCandidates || []).length > 0 &&
              h(
                "div",
                { className: "lv-art-strip-compact" },
                probeResult.thumbnail &&
                  h(
                    "button",
                    {
                      type: "button",
                      className: `lv-art-thumb-btn ${!probeAi.chosenArtUrl ? "selected" : ""}`,
                      title: "Use source thumbnail",
                      onClick: () => {
                        probeDirtyRef.current.add("artwork");
                        setProbeAi((prev) => ({ ...prev, chosenArtUrl: "", chosenArtThumb: "" }));
                      },
                    },
                    h("img", { src: probeResult.thumbnail, alt: "Source" }),
                    h("span", { className: "lv-art-thumb-tag" }, "Source")
                  ),
                probeAi.artCandidates.slice(0, 6).map((a, idx) =>
                  h(
                    "button",
                    {
                      key: a.url,
                      type: "button",
                      className: `lv-art-thumb-btn ${probeAi.chosenArtUrl === a.url ? "selected" : ""}`,
                      title: `${a.album || a.title || a.label} (${a.source || "Web"})`,
                      onClick: () => {
                        probeDirtyRef.current.add("artwork");
                        setProbeAi((prev) => ({ ...prev, chosenArtUrl: a.url, chosenArtThumb: a.thumb || "" }));
                      },
                    },
                    h("img", { src: a.thumb || a.url, alt: a.album || a.title || `Cover ${idx + 1}` }),
                    h("span", { className: "lv-art-thumb-tag" }, `#${a.rank || idx + 1}`)
                  )
                )
              ),

            h(
              "div",
              { className: "lv-form-grid" },
              probeResult.kind !== "playlist" &&
                h(
                  "div",
                  { className: "lv-field" },
                  h("label", null, "Title"),
                  h("input", {
                    className: "lv-input",
                    value: metaDraft.title,
                    onChange: (e) => {
                      probeDirtyRef.current.add("title");
                      setMetaDraft({ ...metaDraft, title: e.target.value });
                    },
                  })
                ),
              h(
                "div",
                { className: "lv-field" },
                h("label", null, "Artists"),
                h(MultiArtistCombobox, {
                  value: metaDraft.artist,
                  onChange: (val) => {
                    probeDirtyRef.current.add("artist");
                    const firstArt = splitArtistString(val)[0] || val;
                    setMetaDraft({ ...metaDraft, artist: val, album_artist: firstArt });
                  },
                  options: artistOptionsForProbe,
                  placeholder: "Pick or type artists…",
                })
              ),
              h(
                "div",
                { className: "lv-field" },
                h(
                  "div",
                  { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 } },
                  h("label", { style: { marginBottom: 0 } }, "Album"),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `lv-pill ${["single", "singles"].includes((metaDraft.album || "").trim().toLowerCase()) ? "active" : ""}`,
                      style: { height: 21, padding: "0 8px", fontSize: 10.5 },
                      onClick: () => {
                        probeDirtyRef.current.add("album");
                        setMetaDraft({
                          ...metaDraft,
                          album: ["single", "singles"].includes((metaDraft.album || "").trim().toLowerCase()) ? "" : "Single",
                        });
                      },
                    },
                    ["single", "singles"].includes((metaDraft.album || "").trim().toLowerCase()) ? "Single ✓" : "Single"
                  )
                ),
                h(SearchableCombobox, {
                  value: metaDraft.album,
                  onChange: (val) => {
                    probeDirtyRef.current.add("album");
                    setMetaDraft({ ...metaDraft, album: val });
                  },
                  options: albumOptionsForProbe,
                  placeholder: "Pick album or mark Single…",
                  iconName: "album",
                })
              ),
              h(
                "div",
                { className: "lv-field" },
                h("label", null, "Year"),
                h("input", {
                  className: "lv-input",
                  placeholder: "2026",
                  value: metaDraft.year,
                  onChange: (e) => {
                    probeDirtyRef.current.add("year");
                    setMetaDraft({ ...metaDraft, year: e.target.value });
                  },
                })
              )
            ),

            probeResult.kind === "playlist" &&
              h(
                "div",
                null,
                h(
                  "div",
                  { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 } },
                  h("span", { style: { fontSize: 12, color: "var(--lv-subtext)" } }, `${Object.values(selectedEntries).filter(Boolean).length} of ${probeResult.entries.length} selected`),
                  h(
                    "div",
                    { style: { display: "flex", gap: 6 } },
                    h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => { const all = {}; for (const e of probeResult.entries) all[e.index] = true; setSelectedEntries(all); } }, "Select All"),
                    h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => setSelectedEntries({}) }, "Clear")
                  )
                ),
                h(
                  "div",
                  { className: "lv-playlist-entries" },
                  probeResult.entries.map((entry) => {
                    const aiE = probeAi.entryMap?.[entry.index];
                    return h(
                      "label",
                      { key: entry.index, className: "lv-playlist-row", style: { cursor: "pointer" } },
                      h("input", { type: "checkbox", checked: Boolean(selectedEntries[entry.index]), onChange: (e) => setSelectedEntries({ ...selectedEntries, [entry.index]: e.target.checked }) }),
                      h("span", { style: { width: 22, color: "var(--lv-subtext)", fontSize: 12 } }, entry.index),
                      h("span", { className: "lv-truncate", style: { flex: 1, fontWeight: 500 } }, aiE?.title || entry.title),
                      h("span", { className: "lv-truncate", style: { color: "var(--lv-subtext)", maxWidth: 180 } }, aiE?.artist || entry.artist),
                      h("span", { style: { color: "var(--lv-subtext)", fontSize: 12 } }, formatDuration(entry.duration))
                    );
                  })
                )
              ),

            h(
              "div",
              { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
              h(
                "button",
                {
                  className: "lv-btn lv-btn-ghost",
                  onClick: () => {
                    probeReqIdRef.current += 1;
                    setProbeResult(null);
                    setProbeAi(EMPTY_PROBE_AI);
                  },
                },
                "Cancel"
              ),
              h("button", { className: "lv-btn lv-btn-primary", onClick: handleQueueDownload }, h(Icon, { name: "download", size: 14 }), probeResult.kind === "playlist" ? "Download Selected" : "Download")
            )
          ),

        jobs.length > 0 &&
          h(
            "div",
            null,
            h(
              "div",
              { className: "lv-section-title" },
              h("span", null, `Downloads (${jobs.length})`),
              jobs.some((j) => ["completed", "error", "cancelled"].includes(j.status)) &&
                h(
                  "button",
                  {
                    className: "lv-btn lv-btn-sm lv-btn-ghost",
                    onClick: async () => {
                      for (const j of jobs) {
                        if (["completed", "error", "cancelled"].includes(j.status)) {
                          await api(`/api/downloads/${j.id}`, { method: "DELETE" }).catch(() => {});
                        }
                      }
                      const dRes = await api("/api/downloads").catch(() => ({ jobs: [] }));
                      setJobs(dRes.jobs || []);
                    },
                  },
                  "Clear Finished"
                )
            ),
            h(
              "div",
              { className: "lv-queue-list" },
              jobs.map((job) =>
                h(
                  "div",
                  { key: job.id, className: "lv-job-card" },
                  h("div", { className: "lv-job-art", style: { overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center" } }, h(SafeArt, { src: job.thumbnail, iconSize: 18 })),
                  h(
                    "div",
                    { className: "lv-job-body" },
                    h(
                      "div",
                      { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 } },
                      h("div", { className: "lv-truncate", style: { fontWeight: 600, fontSize: 13.5 } }, `${job.title} — ${job.artist}`),
                      h("span", { style: { fontSize: 11.5, color: "var(--lv-subtext)" } }, job.detected_format || job.format_choice.toUpperCase())
                    ),
                    h("div", { style: { fontSize: 12, color: "var(--lv-subtext)", marginTop: 2 } }, job.error || `${job.message}${job.eta ? ` · ETA ${job.eta}` : ""}`),
                    h("div", { className: "lv-progress-bar" }, h("div", { className: `lv-progress-fill ${job.status === "completed" ? "done" : ""}`, style: { width: `${job.progress || 0}%` } }))
                  ),
                  ["queued", "downloading", "processing", "tagging"].includes(job.status)
                    ? h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost lv-btn-danger", onClick: () => api(`/api/downloads/${job.id}/cancel`, { method: "POST" }) }, "Cancel")
                    : h(
                        "div",
                        { style: { display: "flex", alignItems: "center", gap: 6 } },
                        (job.status === "error" || job.status === "cancelled") &&
                          h(
                            "button",
                            {
                              className: "lv-btn lv-btn-sm lv-btn-soft",
                              onClick: async () => {
                                try {
                                  const res = await api(`/api/downloads/${job.id}/retry`, { method: "POST" });
                                  setJobs((prev) => [res.job, ...prev.filter((x) => x.id !== job.id)]);
                                } catch (err) {
                                  notify(err.message, true);
                                }
                              },
                            },
                            "Retry"
                          ),
                        h("button", { className: "lv-btn lv-btn-icon", onClick: async () => { await api(`/api/downloads/${job.id}`, { method: "DELETE" }); setJobs((prev) => prev.filter((x) => x.id !== job.id)); } }, h(Icon, { name: "close", size: 13 }))
                      )
                )
              )
            )
          )
      );
    }

    function renderAlbumsTab() {
      if (selectedAlbumId) {
        const album = (library.albums || []).find((a) => a.id === selectedAlbumId);
        if (!album) {
          return (library.tracks || []).length === 0
            ? h("div", { className: "lv-empty" }, "Loading album…")
            : h(
                "div",
                { className: "lv-empty" },
                h("div", { style: { marginBottom: 12 } }, "Album not found."),
                h("button", { className: "lv-btn lv-btn-sm", onClick: () => navigateVault({ tab: "albums" }) }, "Back to Albums")
              );
        }
        const albumTracks = album.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
        return h(
          "div",
          null,
          h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", style: { marginBottom: 12 }, onClick: () => navigateVault({ tab: "albums" }) }, h(Icon, { name: "back", size: 14 }), "Albums"),
          h(
            "div",
            { className: "lv-detail-hero" },
            h("div", { className: "lv-detail-cover" }, h(SafeArt, { src: album.artwork_url ? `${API_BASE}${album.artwork_url}` : null, iconSize: 48 })),
            h(
              "div",
              { style: { flex: 1, minWidth: 220 } },
              h("div", { style: { fontSize: 12, fontWeight: 600, color: "var(--lv-subtext)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 4 } }, "Album"),
              h("h2", { style: { margin: "0 0 8px", fontSize: 32, fontWeight: 700, letterSpacing: "-0.03em" } }, album.name),
              h(
                "div",
                { style: { fontSize: 14, color: "var(--lv-subtext)", marginBottom: 18, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                h("button", { type: "button", className: "lv-link-btn", style: { fontWeight: 600, color: "var(--lv-text)" }, onClick: () => navigateToArtist(album.artist) }, album.artist),
                album.year ? `· ${album.year}` : null,
                `· ${plural(album.track_count, "track")} · ${formatDuration(album.total_duration)}`
              ),
              h(
                "div",
                { style: { display: "flex", gap: 10, alignItems: "center" } },
                h(
                  "button",
                  {
                    className: "lv-hero-play-btn",
                    title: isCollectionPlaying(albumTracks, `album:${album.id}`) && nowPlaying.isPlaying ? "Pause Album" : "Play Album",
                    onClick: () => handlePlayCollection(albumTracks, { disableShuffle: true, collectionKey: `album:${album.id}` }),
                  },
                  h(Icon, { name: isCollectionPlaying(albumTracks, `album:${album.id}`) && nowPlaying.isPlaying ? "pause" : "play", size: 20 })
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-glass-icon-btn",
                    title: "Album options",
                    onClick: (e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setContextMenu({ tracks: albumTracks, x: r.left, y: r.bottom + 6, contextTracks: albumTracks });
                    },
                  },
                  h(Icon, { name: "more", size: 16 })
                )
              )
            )
          ),
          renderTrackTable(albumTracks, { sortable: false })
        );
      }

      const effectiveAlbumView = albumView === "singles" || (!filteredAlbums.length && filteredSingles.length > 0) ? "singles" : "albums";
      if (!filteredAlbums.length && !filteredSingles.length) {
        return h("div", { className: "lv-empty" }, "No local albums or singles found yet.");
      }

      const albumMergeSuggestions = library.album_merge_suggestions || [];

      return h(
        "div",
        null,
        effectiveAlbumView === "albums" &&
          albumMergeSuggestions.length > 0 &&
          albumMergeSuggestions.slice(0, 2).map((sug) =>
            h(
              "div",
              { key: `${sug.source_album_id}-${sug.target_album_id}`, className: "lv-banner lv-banner-accent" },
              h(
                "div",
                { style: { fontSize: 13 } },
                h("strong", null, "Similar album names detected: "),
                `"${sug.source_album_name}" & "${sug.target_album_name}" (${sug.target_artist})`
              ),
              h(
                "button",
                { className: "lv-btn lv-btn-primary lv-btn-sm", onClick: () => handleMergeAlbumSuggestion(sug) },
                h(Icon, { name: "merge", size: 13 }),
                `Merge into "${sug.target_album_name}"`
              )
            )
          ),
        effectiveAlbumView === "singles"
          ? renderTrackTable(filteredSingles, { sortable: false })
          : !filteredAlbums.length
          ? h("div", { className: "lv-empty" }, "No full albums yet — switch to Singles to view standalone tracks.")
          : h(
              "div",
              { className: "lv-card-grid" },
              filteredAlbums.map((alb) =>
                h(
                  "div",
                  { key: alb.id, className: "lv-media-card", onClick: () => navigateVault({ tab: "albums", selectedAlbumId: alb.id }) },
                  h(CoverArt, {
                    artworkUrl: alb.artwork_url,
                    onPlay: () => {
                      const albTracks = alb.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
                      handlePlayCollection(albTracks, { disableShuffle: true, collectionKey: `album:${alb.id}` });
                    },
                  }),
                  h("div", { className: "lv-card-title" }, alb.name),
                  h("div", { className: "lv-card-sub" }, `${alb.artist}${alb.year ? ` · ${alb.year}` : ""}`)
                )
              )
            )
      );
    }

    function renderArtistsTab() {
      if (selectedArtistId) {
        const artist = (library.artists || []).find((a) => a.id === selectedArtistId);
        if (!artist) {
          return (library.tracks || []).length === 0
            ? h("div", { className: "lv-empty" }, "Loading artist…")
            : h(
                "div",
                { className: "lv-empty" },
                h("div", { style: { marginBottom: 12 } }, "Artist not found."),
                h("button", { className: "lv-btn lv-btn-sm", onClick: () => navigateVault({ tab: "artists" }) }, "Back to Artists")
              );
        }
        const artistTracks = artist.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
        const artistAlbIdSet = new Set(artist.album_ids || []);
        const artistTrackIdSet = new Set(artist.track_ids || []);
        const artistAlbums = (library.albums || []).filter(
          (alb) =>
            artistAlbIdSet.has(alb.id) ||
            alb.artist.toLowerCase() === artist.name.toLowerCase() ||
            (alb.track_ids || []).some((tid) => artistTrackIdSet.has(tid))
        );
        const artistAlbumMergeSuggestions = (library.album_merge_suggestions || []).filter(
          (s) =>
            (s.artist_keys || []).includes(artist.name.toLowerCase()) ||
            (s.target_artist || "").toLowerCase() === artist.name.toLowerCase()
        );
        return h(
          "div",
          null,
          h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", style: { marginBottom: 12 }, onClick: () => navigateVault({ tab: "artists" }) }, h(Icon, { name: "back", size: 14 }), "Artists"),
          h(
            "div",
            { className: "lv-detail-hero" },
            h(
              "div",
              {
                className: "lv-detail-cover round lv-artist-avatar-edit",
                title: "Click to change artist photo",
                onClick: () => artist.name !== "Unknown Artist" && setArtistPhotoModal(artist.name),
              },
              h(SafeArt, {
                src: artist.portrait_url ? `${API_BASE}${artist.portrait_url}` : artist.artwork_url ? `${API_BASE}${artist.artwork_url}` : null,
                fallbackSrc: artist.artwork_url ? `${API_BASE}${artist.artwork_url}` : null,
                iconName: "artist",
                iconSize: 48,
              }),
              artist.name !== "Unknown Artist" && h("span", { className: "lv-avatar-edit-badge" }, "Change Photo")
            ),
            h(
              "div",
              { style: { flex: 1, minWidth: 220 } },
              h("div", { style: { fontSize: 12, fontWeight: 600, color: "var(--lv-subtext)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 4 } }, "Artist"),
              h("h2", { style: { margin: "0 0 8px", fontSize: 34, fontWeight: 700, letterSpacing: "-0.03em" } }, artist.name),
              h(
                "div",
                { style: { fontSize: 14, color: "var(--lv-subtext)", marginBottom: 18 } },
                `${artistAlbums.length > 0 ? `${plural(artistAlbums.length, "album")} · ` : ""}${plural(artist.track_count, "track")} · ${formatDuration(artist.total_duration)}`
              ),
              h(
                "div",
                { style: { display: "flex", gap: 10, alignItems: "center" } },
                h(
                  "button",
                  {
                    className: "lv-hero-play-btn",
                    title: isCollectionPlaying(artistTracks, `artist:${artist.id}`) && nowPlaying.isPlaying ? "Pause Artist" : "Play Artist",
                    onClick: () => handlePlayCollection(artistTracks, { collectionKey: `artist:${artist.id}` }),
                  },
                  h(Icon, { name: isCollectionPlaying(artistTracks, `artist:${artist.id}`) && nowPlaying.isPlaying ? "pause" : "play", size: 20 })
                ),
                h(OverflowMenu, {
                  align: "left",
                  triggerTitle: "Artist options",
                  items: [
                    { key: "queue", label: "Add to Queue", icon: "queue", onClick: () => handleQueueTracks(artistTracks) },
                    { key: "edit", label: "Edit All Tracks", icon: "edit", onClick: () => setEditingTracks({ mode: "batch", tracks: artistTracks }) },
                    { key: "ai", label: "AI Clean Tracks", icon: "sparkles", onClick: () => setAiModalState({ tracks: artistTracks, mode: "selected" }) },
                    artist.name !== "Unknown Artist" && { key: "photo", label: "Change Artist Photo", icon: "image", onClick: () => setArtistPhotoModal(artist.name) },
                    { key: "merge", label: "Merge Into…", icon: "merge", onClick: () => setMergeModalState({ prefillSource: artist.name }) },
                    { type: "sep" },
                    { key: "trash", label: "Move All to Trash", icon: "trash", danger: true, onClick: () => handleDeleteTracks(artistTracks) },
                  ],
                })
              )
            )
          ),
          artistAlbumMergeSuggestions.length > 0 &&
            artistAlbumMergeSuggestions.map((sug) =>
              h(
                "div",
                { key: `${sug.source_album_id}-${sug.target_album_id}`, className: "lv-banner lv-banner-accent" },
                h(
                  "div",
                  { style: { fontSize: 13 } },
                  h("strong", null, "Split album spelling detected: "),
                  `"${sug.source_album_name}" & "${sug.target_album_name}"`
                ),
                h(
                  "button",
                  { className: "lv-btn lv-btn-primary lv-btn-sm", onClick: () => handleMergeAlbumSuggestion(sug) },
                  h(Icon, { name: "merge", size: 13 }),
                  `Merge into "${sug.target_album_name}"`
                )
              )
            ),
          artistAlbums.length > 0 &&
            h(
              "div",
              { style: { marginBottom: 28 } },
              h("h3", { className: "lv-section-title" }, "Albums"),
              h(
                "div",
                { className: "lv-card-grid" },
                artistAlbums.map((alb) =>
                  h(
                    "div",
                    { key: alb.id, className: "lv-media-card", onClick: () => navigateVault({ tab: "albums", selectedAlbumId: alb.id }) },
                    h(CoverArt, {
                      artworkUrl: alb.artwork_url,
                      onPlay: () => {
                        const albTracks = alb.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
                        handlePlayCollection(albTracks, { disableShuffle: true, collectionKey: `album:${alb.id}` });
                      },
                    }),
                    h("div", { className: "lv-card-title" }, alb.name),
                    h("div", { className: "lv-card-sub" }, `${plural(alb.track_count, "track")}${alb.year ? ` · ${alb.year}` : ""}`)
                  )
                )
              )
            ),
          h("h3", { className: "lv-section-title" }, "Tracks"),
          renderTrackTable(artistTracks, { sortable: false })
        );
      }

      if (!filteredArtists.length) return h("div", { className: "lv-empty" }, "No local artists indexed yet.");

      const mergeSuggestions = library.artist_merge_suggestions || [];

      return h(
        "div",
        null,
        mergeSuggestions.length > 0 &&
          h(
            "div",
            { className: "lv-banner lv-banner-accent" },
            h(
              "div",
              { style: { fontSize: 13 } },
              h("strong", null, `${plural(mergeSuggestions.length, "artist alias or spelling mismatch")} detected`),
              ` (e.g. ${mergeSuggestions[0].source} → ${mergeSuggestions[0].target})`
            ),
            h("button", { className: "lv-btn lv-btn-primary lv-btn-sm", onClick: () => setMergeModalState({}) }, h(Icon, { name: "merge", size: 13 }), "Review & Merge")
          ),
        h(
          "div",
          { className: "lv-card-grid" },
          filteredArtists.map((art) =>
            h(
              "div",
              { key: art.id, className: "lv-media-card", style: { textAlign: "center" }, onClick: () => navigateVault({ tab: "artists", selectedArtistId: art.id }) },
              h(CoverArt, {
                artworkUrl: art.portrait_url || art.artwork_url,
                fallbackArtworkUrl: art.artwork_url,
                round: true,
                onPlay: () => {
                  const artTracks = art.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
                  handlePlayCollection(artTracks, { collectionKey: `artist:${art.id}` });
                },
              }),
              h("div", { className: "lv-card-title" }, art.name),
              h(
                "div",
                { className: "lv-card-sub" },
                art.album_count > 0
                  ? `${plural(art.album_count, "album")} · ${plural(art.track_count, "track")}`
                  : plural(art.track_count, "track")
              )
            )
          )
        )
      );
    }

    function renderTracksTab() {
      const selectedObjects = selectedTrackIds.map((id) => tracksById.get(id)).filter(Boolean);

      return h(
        "div",
        null,
        selectedObjects.length > 0 &&
          h(
            "div",
            { className: "lv-bulk-bar" },
            h("span", { style: { fontSize: 13, fontWeight: 600 } }, `${plural(selectedObjects.length, "track")} selected`),
            h(
              "div",
              { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
              h(
                "button",
                {
                  className: "lv-btn lv-btn-sm",
                  onClick: (e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setContextMenu({ tracks: selectedObjects, x: r.left, y: r.bottom + 6, contextTracks: filteredTracks });
                  },
                },
                h(Icon, { name: "playlistAdd", size: 13 }),
                "Playlist / Actions…"
              ),
              selectedObjects.some((tr) => !resolvedByTrackId.get(tr.id)?.isImported) &&
                h(
                  "button",
                  { className: "lv-btn lv-btn-sm", onClick: () => handleUploadToSpotify(selectedObjects) },
                  h(Icon, { name: "cloudUpload", size: 13 }),
                  "Upload to Spotify"
                ),
              h("button", { className: "lv-btn lv-btn-sm", onClick: () => setEditingTracks({ mode: "batch", tracks: selectedObjects }) }, h(Icon, { name: "edit", size: 13 }), "Edit Tags"),
              h("button", { className: "lv-btn lv-btn-sm lv-btn-primary", onClick: () => setAiModalState({ tracks: selectedObjects, mode: "selected" }) }, h(Icon, { name: "sparkles", size: 13 }), "AI Clean"),
              h("button", { className: "lv-btn lv-btn-sm lv-btn-danger", onClick: () => handleDeleteTracks(selectedObjects) }, h(Icon, { name: "trash", size: 13 }), "Trash"),
              h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => { setSelectedTrackIds([]); setSelectMode(false); } }, "Done")
            )
          ),

        renderTrackTable(filteredTracks, { sortable: true })
      );
    }

    function renderFoldersTab() {
      const stats = library.stats || {};
      return h(
        "div",
        null,
        h(
          "div",
          { className: "lv-stats-grid" },
          h("div", { className: "lv-stat-card" }, h("div", { className: "lv-stat-val" }, stats.track_count || 0), h("div", { className: "lv-stat-label" }, "Tracks")),
          h("div", { className: "lv-stat-card" }, h("div", { className: "lv-stat-val" }, stats.album_count || 0), h("div", { className: "lv-stat-label" }, "Albums")),
          h("div", { className: "lv-stat-card" }, h("div", { className: "lv-stat-val" }, stats.artist_count || 0), h("div", { className: "lv-stat-label" }, "Artists")),
          h("div", { className: "lv-stat-card" }, h("div", { className: "lv-stat-val" }, formatSize(stats.total_size)), h("div", { className: "lv-stat-label" }, "Total Size"))
        ),
        (library.folders || []).length === 0
          ? h("div", { className: "lv-empty" }, "No local folders indexed yet.")
          : h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 2 } },
              (library.folders || []).map((f) =>
                h(
                  "div",
                  {
                    key: f.path,
                    className: "lv-track-row",
                    style: { gridTemplateColumns: "28px 1fr auto", cursor: "pointer" },
                    onClick: () => navigateVault({ tab: "tracks", trackFilter: `folder:${f.path}` }),
                  },
                  h(Icon, { name: "folder", size: 17 }),
                  h(
                    "div",
                    { style: { minWidth: 0 } },
                    h("div", { className: "lv-truncate", style: { fontWeight: 500, fontSize: 13.5 } }, f.name),
                    h("div", { className: "lv-truncate", style: { fontSize: 12, color: "var(--lv-subtext)" } }, f.path)
                  ),
                  h("span", { style: { fontSize: 12.5, color: "var(--lv-subtext)" } }, plural(f.track_count, "track"))
                )
              )
            )
      );
    }

    const stats = library.stats || {};
    const activeDownloads = jobs.filter((j) => ["queued", "downloading", "processing", "tagging"].includes(j.status)).length;
    const isDetailView =
      (tab === "albums" && Boolean(selectedAlbumId)) ||
      (tab === "artists" && Boolean(selectedArtistId));
    const showActionBar = tab !== "download" && !isDetailView;

    const filterLabelMap = {
      imported: `Imported (${importedCounts.imported})`,
      not_imported: `Not Imported (${importedCounts.notImported})`,
      needs_meta: `Needs Tags (${stats.needs_metadata || 0})`,
      duplicates: `Duplicates (${stats.duplicate_count || 0})`,
      incompatible: `Non-Spotify (${stats.incompatible_count || 0})`,
      lossless: `Lossless (${stats.lossless_count || 0})`,
    };
    const activeFilterLabel = trackFilter.startsWith("folder:")
      ? trackFilter.slice(7).split("/").pop()
      : filterLabelMap[trackFilter] || "";

    const tracksPlaying = isCollectionPlaying(filteredTracks, "tracks-view") && nowPlaying.isPlaying;
    const effectiveAlbumView = albumView === "singles" || (!filteredAlbums.length && filteredSingles.length > 0) ? "singles" : "albums";

    return h(
      "div",
      { className: "lv-root" },
      // Clean Spotify + Apple Music Liquid Glass Header (Title + 2 calm floating controls)
      h(
        "div",
        { className: "lv-header" },
        h(
          "div",
          null,
          h("h1", { className: "lv-title" }, "Local Vault"),
          h(
            "p",
            { className: "lv-subtitle" },
            !online && h("span", { className: "lv-dot" }),
            online
              ? `${plural(stats.track_count || 0, "track")} · ${plural(stats.album_count || 0, "album")} · ${plural(stats.artist_count || 0, "artist")}`
              : "Companion offline"
          )
        ),
        h(
          "div",
          { className: "lv-header-actions" },
          h(
            "button",
            {
              type: "button",
              className: `lv-glass-pill ${tab === "download" ? "active" : ""}`,
              disabled: !online,
              onClick: () => {
                navigateVault({ tab: tab === "download" ? "tracks" : "download" });
              },
            },
            h(Icon, { name: activeDownloads > 0 ? "download" : "plus", size: 14 }),
            activeDownloads > 0 ? `Adding (${activeDownloads})` : "Add"
          ),
          h(OverflowMenu, {
            disabled: !online,
            triggerTitle: "Library options",
            items: [
              {
                key: "ai",
                label: "AI Clean Tags",
                icon: "sparkles",
                badge: stats.needs_metadata > 0 ? stats.needs_metadata : null,
                onClick: () => setAiModalState({ mode: stats.needs_metadata > 0 ? "needs_meta" : "all" }),
              },
              {
                key: "upload-spotify",
                label: "Upload to Spotify…",
                icon: "cloudUpload",
                onClick: () => handleUploadToSpotify([]),
              },
              tab === "tracks" && {
                key: "select",
                label: selectMode ? "Exit Selection" : "Select Tracks",
                icon: "checklist",
                active: selectMode,
                onClick: () => {
                  if (selectMode) {
                    setSelectMode(false);
                    setSelectedTrackIds([]);
                  } else {
                    setSelectMode(true);
                  }
                },
              },
              {
                key: "folders",
                label: "Browse Folders",
                icon: "folder",
                active: tab === "folders",
                onClick: () => {
                  navigateVault({ tab: "folders" });
                },
              },
              {
                key: "aliases",
                label: "Merge Artists & Aliases",
                icon: "merge",
                badge: (library.artist_merge_suggestions || []).length > 0 ? library.artist_merge_suggestions.length : null,
                onClick: () => setMergeModalState({}),
              },
              {
                key: "rescan",
                label: scanning ? "Scanning…" : "Rescan Library",
                icon: "refresh",
                disabled: scanning,
                onClick: handleManualScan,
              },
              { type: "sep" },
              {
                key: "settings",
                label: "Settings",
                icon: "settings",
                onClick: () => setShowSettings(true),
              },
            ],
          })
        )
      ),

      !online &&
        h(
          "div",
          { className: "lv-offline-card" },
          h(
            "div",
            null,
            h("div", { style: { fontWeight: 600, fontSize: 14 } }, "Companion service is offline"),
            h("code", { className: "lv-code" }, 'bash "/Users/mujtabaabbas/Claude Code/Spicetify/local-vault-companion/run.sh"')
          ),
          h("button", { className: "lv-btn lv-btn-primary lv-btn-sm", onClick: checkConnection }, "Retry")
        ),

      // Single Unified Spotify Action & View Row
      showActionBar &&
        h(
          "div",
          { className: "lv-action-bar" },
          h(
            "div",
            { className: "lv-action-left" },
            tab === "tracks" &&
              filteredTracks.length > 0 &&
              h(
                "button",
                {
                  type: "button",
                  className: "lv-bar-play-btn",
                  title: tracksPlaying ? "Pause" : "Play Local Tracks",
                  onClick: () => handlePlayCollection(filteredTracks, { collectionKey: "tracks-view" }),
                },
                h(Icon, { name: tracksPlaying ? "pause" : "play", size: 17 })
              ),
            h(
              "div",
              { className: "lv-chip-nav" },
              [
                { id: "tracks", label: "Tracks" },
                { id: "albums", label: "Albums" },
                { id: "artists", label: "Artists" },
              ].map((item) =>
                h(
                  "button",
                  {
                    key: item.id,
                    type: "button",
                    className: `lv-nav-chip ${tab === item.id ? "active" : ""}`,
                    onClick: () => {
                      navigateVault({ tab: item.id });
                    },
                  },
                  item.label
                )
              ),
              tab === "folders" &&
                h(
                  "button",
                  {
                    type: "button",
                    className: "lv-nav-chip active",
                    onClick: () => navigateVault({ tab: "tracks" }),
                  },
                  "Folders",
                  h(Icon, { name: "close", size: 12 })
                )
            )
          ),

          h(
            "div",
            { className: "lv-action-right" },
            // Expandable Spotify-style Search
            tab !== "folders" &&
              (searchOpen || search
                ? h(
                    "div",
                    { className: "lv-search-expand open" },
                    h("span", { className: "lv-search-icon" }, h(Icon, { name: "search", size: 13 })),
                    h("input", {
                      ref: searchInputRef,
                      className: "lv-input",
                      placeholder: "Search…",
                      value: search,
                      onChange: (e) => setSearch(e.target.value),
                      onBlur: () => {
                        if (!search) setSearchOpen(false);
                      },
                      onKeyDown: (e) => {
                        if (e.key === "Escape") {
                          setSearch("");
                          setSearchOpen(false);
                        }
                      },
                    }),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lv-search-clear",
                        onMouseDown: (e) => e.preventDefault(),
                        onClick: () => {
                          setSearch("");
                          setSearchOpen(false);
                        },
                      },
                      h(Icon, { name: "close", size: 11 })
                    )
                  )
                : h(
                    "button",
                    {
                      type: "button",
                      className: "lv-btn lv-btn-icon",
                      title: "Search library",
                      onClick: () => {
                        setSearchOpen(true);
                        setTimeout(() => searchInputRef.current?.focus(), 0);
                      },
                    },
                    h(Icon, { name: "search", size: 15 })
                  )),

            // Tracks contextual controls: compact Filter dropdown (or active dismissible pill) + ghost Sort
            tab === "tracks" &&
              trackFilter !== "all" &&
              h(
                "button",
                {
                  type: "button",
                  className: "lv-filter-active-chip",
                  title: "Clear filter",
                  onClick: () => navigateVault({ tab: "tracks", trackFilter: "all" }, { replace: true }),
                },
                activeFilterLabel,
                h(Icon, { name: "close", size: 11 })
              ),

            tab === "tracks" &&
              trackFilter === "duplicates" &&
              (stats.redundant_duplicate_count || 0) > 0 &&
              h(
                "button",
                { className: "lv-btn lv-btn-sm lv-btn-danger", onClick: handleTrashRedundantDuplicates },
                h(Icon, { name: "trash", size: 13 }),
                `Trash ${stats.redundant_duplicate_count}`
              ),

            tab === "tracks" &&
              h(OverflowMenu, {
                triggerClassName: "lv-select-btn ghost",
                triggerTitle: "Filter tracks",
                triggerContent: h(
                  React.Fragment,
                  null,
                  h(Icon, { name: "filter", size: 13 }),
                  h("span", null, "Filter")
                ),
                items: [
                  { key: "all", label: "All Tracks", active: trackFilter === "all", onClick: () => navigateVault({ tab: "tracks", trackFilter: "all" }, { replace: true }) },
                  {
                    key: "imported",
                    label: "Imported to Spotify",
                    icon: "cloudCheck",
                    badge: importedCounts.imported || null,
                    active: trackFilter === "imported",
                    onClick: () => toggleTrackFilter("imported"),
                  },
                  {
                    key: "not_imported",
                    label: "Not Imported",
                    icon: "cloudUpload",
                    badge: importedCounts.notImported || null,
                    active: trackFilter === "not_imported",
                    onClick: () => toggleTrackFilter("not_imported"),
                  },
                  { type: "sep" },
                  {
                    key: "needs_meta",
                    label: "Needs Tags",
                    badge: stats.needs_metadata || null,
                    active: trackFilter === "needs_meta",
                    onClick: () => toggleTrackFilter("needs_meta"),
                  },
                  stats.duplicate_count > 0 && {
                    key: "duplicates",
                    label: "Duplicates",
                    badge: stats.duplicate_count,
                    active: trackFilter === "duplicates",
                    onClick: () => toggleTrackFilter("duplicates"),
                  },
                  stats.incompatible_count > 0 && {
                    key: "incompatible",
                    label: "Non-Spotify",
                    badge: stats.incompatible_count,
                    active: trackFilter === "incompatible",
                    onClick: () => toggleTrackFilter("incompatible"),
                  },
                  stats.lossless_count > 0 && {
                    key: "lossless",
                    label: "Lossless",
                    badge: stats.lossless_count,
                    active: trackFilter === "lossless",
                    onClick: () => toggleTrackFilter("lossless"),
                  },
                  (library.folders || []).length > 0 && { type: "sep" },
                  (library.folders || []).length > 0 && {
                    key: "folders",
                    label: "By Folder…",
                    icon: "folder",
                    onClick: () => navigateVault({ tab: "folders" }),
                  },
                ],
              }),

            tab === "tracks" &&
              selectMode &&
              h(
                "button",
                {
                  type: "button",
                  className: "lv-btn lv-btn-sm lv-btn-soft",
                  onClick: () => {
                    setSelectMode(false);
                    setSelectedTrackIds([]);
                  },
                },
                "Done"
              ),

            tab === "tracks" &&
              h(GlassSelect, {
                ghost: true,
                value: sortBy,
                sortDir,
                onToggleDir: () => handleColumnSort(sortBy),
                onChange: (v) => handleColumnSort(v),
                options: [
                  { value: "recent", label: "Recently Added" },
                  { value: "spotify", label: "Spotify Imported" },
                  { value: "title", label: "Title" },
                  { value: "artist", label: "Artist" },
                  { value: "album", label: "Album" },
                  { value: "bitrate", label: "Quality" },
                  { value: "duration", label: "Duration" },
                ],
              }),

            // Albums right controls: Singles switch (only when singles exist) + ghost Sort
            tab === "albums" &&
              filteredSingles.length > 0 &&
              h(
                "button",
                {
                  type: "button",
                  className: `lv-btn lv-btn-sm ${effectiveAlbumView === "singles" ? "lv-btn-soft" : "lv-btn-ghost"}`,
                  onClick: () => navigateVault({ tab: "albums", albumView: effectiveAlbumView === "singles" ? "albums" : "singles" }),
                },
                effectiveAlbumView === "singles" ? "Showing Singles" : `Singles (${filteredSingles.length})`
              ),

            tab === "albums" &&
              effectiveAlbumView === "albums" &&
              h(GlassSelect, {
                ghost: true,
                value: albumSort,
                sortDir: albumSortDir,
                onToggleDir: () => {
                  const defDir = albumSort === "recent" || albumSort === "tracks" || albumSort === "year" ? "desc" : "asc";
                  if (albumSort !== "name" && albumSortDir !== defDir) {
                    setAlbumSort("name");
                    setAlbumSortDir("asc");
                  } else {
                    setAlbumSortDir((d) => (d === "asc" ? "desc" : "asc"));
                  }
                },
                onChange: (v) => {
                  setAlbumSort(v);
                  setAlbumSortDir(v === "recent" || v === "tracks" || v === "year" ? "desc" : "asc");
                },
                options: [
                  { value: "name", label: "Album Name" },
                  { value: "artist", label: "Artist" },
                  { value: "year", label: "Year" },
                  { value: "recent", label: "Recently Added" },
                  { value: "tracks", label: "Track Count" },
                ],
              }),

            // Artists right control: ghost Sort only
            tab === "artists" &&
              h(GlassSelect, {
                ghost: true,
                value: artistSort,
                sortDir: artistSortDir,
                onToggleDir: () => {
                  const defDir = artistSort === "name" ? "asc" : "desc";
                  if (artistSort !== "tracks" && artistSortDir !== defDir) {
                    setArtistSort("tracks");
                    setArtistSortDir("desc");
                  } else {
                    setArtistSortDir((d) => (d === "asc" ? "desc" : "asc"));
                  }
                },
                onChange: (v) => {
                  setArtistSort(v);
                  setArtistSortDir(v === "name" ? "asc" : "desc");
                },
                options: [
                  { value: "tracks", label: "Most Tracks" },
                  { value: "name", label: "Name" },
                  { value: "albums", label: "Most Albums" },
                  { value: "recent", label: "Recently Added" },
                ],
              })
          )
        ),

      tab === "download" && renderDownloadTab(),
      tab === "albums" && renderAlbumsTab(),
      tab === "artists" && renderArtistsTab(),
      tab === "tracks" && renderTracksTab(),
      tab === "folders" && renderFoldersTab(),

      // Fallback Local Audio Preview Dock (only for unindexed / non-Spotify formats)
      previewTrack &&
        h(
          Portal,
          null,
          h(
            "div",
            { className: "lv-sheet lv-preview-dock" },
            h(
              "div",
              { className: "lv-preview-top" },
              h("div", { className: "lv-track-thumb", style: { flexShrink: 0 } }, h(SafeArt, { src: previewTrack.artwork_url ? `${API_BASE}${previewTrack.artwork_url}` : null, iconSize: 16 })),
              h(
                "div",
                { style: { flex: 1, minWidth: 0 } },
                h("div", { className: "lv-truncate", style: { fontWeight: 600, fontSize: 13 } }, previewTrack.title),
                h("div", { className: "lv-truncate", style: { fontSize: 11.5, color: "var(--lv-subtext)" } }, `${previewTrack.artist} · Local Preview`)
              ),
              h("button", { className: "lv-btn lv-btn-icon", onClick: () => setPreviewTrack(null) }, h(Icon, { name: "close", size: 13 }))
            ),
            h("audio", {
              key: previewTrack.id,
              controls: true,
              autoPlay: true,
              src: `${API_BASE}/api/stream/${encodeURIComponent(previewTrack.id)}?preview=1`,
              onEnded: () => {
                const list = previewContextRef.current || [];
                const idx = list.findIndex((x) => x.id === previewTrack.id);
                if (idx !== -1 && idx + 1 < list.length) {
                  setPreviewTrack(list[idx + 1]);
                }
              },
            })
          )
        ),

      // Portaled Native-Style Context Menu
      h(TrackContextMenu, {
        state: contextMenu,
        spotifyIndex,
        nowPlaying,
        onClose: () => setContextMenu(null),
        onPlay: handlePlayTrack,
        onQueue: handleQueueTracks,
        onUploadSpotify: handleUploadToSpotify,
        onGoArtist: navigateToArtist,
        onGoAlbum: navigateToAlbum,
        onMarkSingle: handleMarkAsSingle,
        onAiTag: (tracksList) => setAiModalState({ tracks: tracksList, mode: "selected" }),
        onConvert: handleConvertToSpotify,
        onEdit: (tracksList) => setEditingTracks({ mode: tracksList.length > 1 ? "batch" : "single", tracks: tracksList }),
        onReveal: handleReveal,
        onDelete: handleDeleteTracks,
      }),

      // Tag Editor Modal
      editingTracks &&
        h(TagEditorModal, {
          mode: editingTracks.mode,
          tracks: editingTracks.tracks,
          library,
          onClose: () => setEditingTracks(null),
          onSaved: () => refreshLibrary(false),
        }),

      // AI Auto-Tag Review Modal
      aiModalState &&
        h(AiCleanupModal, {
          initialTracks: aiModalState.tracks,
          initialMode: aiModalState.mode,
          library,
          onOpenSettings: () => setShowSettings(true),
          onClose: () => setAiModalState(null),
          onApplied: () => refreshLibrary(false),
        }),

      // Artist Photo Picker Modal
      artistPhotoModal &&
        h(ArtistPhotoModal, {
          artistName: artistPhotoModal,
          onClose: () => setArtistPhotoModal(null),
          onSaved: () => refreshLibrary(false),
        }),

      // Artist Merge & Alias Manager Modal
      mergeModalState &&
        h(ArtistMergeModal, {
          library,
          config,
          prefillSource: mergeModalState.prefillSource || "",
          onClose: () => setMergeModalState(null),
          onMerged: () => {
            checkConnection();
          },
        }),

      // Settings Modal
      showSettings &&
        h(SettingsModal, {
          config,
          onClose: () => setShowSettings(false),
          onSaved: (nextCfg) => {
            setConfig(nextCfg);
            refreshLibrary(false);
          },
        })
    );
  }

  function render() {
    return Spicetify.React.createElement(LocalVaultApp);
  }

  window.render = render;
})();
