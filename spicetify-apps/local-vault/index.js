/* Local Vault — Ultra-Minimal Spicetify Custom App
 * Drop YouTube / SoundCloud / Bandcamp / web links -> inspect best available quality & choose format ->
 * save tagged audio into Spotify Local Files -> manage library by Albums, Artists, Tracks & Folders.
 */

(function () {
  const API_BASE = "http://127.0.0.1:48721";

  function getReact() {
    return Spicetify.React;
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
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    }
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

  async function loadSpotifyLocalMap() {
    const mapByTitleArtist = new Map();
    const mapByTitle = new Map();
    try {
      const lfa = Spicetify.Platform?.LocalFilesAPI;
      if (!lfa || typeof lfa.getTracks !== "function") return { mapByTitleArtist, mapByTitle };
      const res = await lfa.getTracks();
      const items = Array.isArray(res) ? res : res?.items || [];
      for (const item of items) {
        const uri = item?.uri;
        if (!uri) continue;
        const name = item?.name || "";
        const artist = (item?.artists && item.artists[0]?.name) || "";
        const k1 = `${normKey(name)}::${normKey(artist)}`;
        const k2 = normKey(name);
        if (k1) mapByTitleArtist.set(k1, uri);
        if (k2 && !mapByTitle.has(k2)) mapByTitle.set(k2, uri);
      }
    } catch (err) {
      console.warn("[LocalVault] LocalFilesAPI unavailable:", err);
    }
    return { mapByTitleArtist, mapByTitle };
  }

  function resolveSpotifyUri(track, spotifyMap) {
    if (!track || !spotifyMap) return null;
    const k1 = `${normKey(track.title)}::${normKey(track.artist)}`;
    if (spotifyMap.mapByTitleArtist.has(k1)) return spotifyMap.mapByTitleArtist.get(k1);
    const k2 = normKey(track.title);
    if (spotifyMap.mapByTitle.has(k2)) return spotifyMap.mapByTitle.get(k2);
    return null;
  }

  function Icon({ name, size = 15 }) {
    const h = getReact().createElement;
    const paths = {
      download: [
        h("path", { key: 1, d: "M12 3v12" }),
        h("path", { key: 2, d: "m7 10 5 5 5-5" }),
        h("path", { key: 3, d: "M5 20h14" }),
      ],
      play: [h("polygon", { key: 1, points: "6,4 20,12 6,20", fill: "currentColor", stroke: "none" })],
      queue: [
        h("path", { key: 1, d: "M4 6h16M4 12h10M4 18h10" }),
        h("path", { key: 2, d: "M18 14v6M15 17h6" }),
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
      back: [h("path", { key: 1, d: "m15 18-6-6 6-6" })],
      close: [h("path", { key: 1, d: "M18 6 6 18M6 6l12 12" })],
      convert: [
        h("path", { key: 1, d: "M17 2l4 4-4 4" }),
        h("path", { key: 2, d: "M3 11V9a4 4 0 0 1 4-4h14" }),
        h("path", { key: 3, d: "M7 22l-4-4 4-4" }),
        h("path", { key: 4, d: "M21 13v2a4 4 0 0 1-4 4H3" }),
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

  // Resilient cover image — never shows broken browser icon if embedded art fails to extract
  function SafeArt({ src, iconSize = 28, className = "lv-cover-img" }) {
    const React = getReact();
    const h = React.createElement;
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
      setFailed(false);
    }, [src]);

    if (!src || failed) {
      return h(Icon, { name: "music", size: iconSize });
    }
    return h("img", {
      className,
      src,
      alt: "",
      loading: "lazy",
      onError: () => setFailed(true),
    });
  }

  function CoverArt({ artworkUrl, round = false, fallbackIconSize = 32, onPlay }) {
    const h = getReact().createElement;
    const src = artworkUrl ? `${API_BASE}${artworkUrl}` : null;
    return h(
      "div",
      { className: `lv-cover-wrap ${round ? "round" : ""}` },
      h(SafeArt, { src, iconSize: fallbackIconSize }),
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
          h(Icon, { name: "play", size: 15 })
        )
    );
  }

  // ---------------------------------------------------------------------------
  // Floating Liquid Glass Row Action Menu (replaces 6 cluttered buttons)
  // ---------------------------------------------------------------------------
  function TrackActionMenu({ state, spotifyMap, onClose, onPlay, onQueue, onConvert, onEdit, onReveal, onDelete }) {
    const React = getReact();
    const h = React.createElement;

    React.useEffect(() => {
      if (!state) return;
      const onKey = (e) => {
        if (e.key === "Escape") onClose();
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [state, onClose]);

    if (!state) return null;
    const { track, x, y } = state;
    const spUri = resolveSpotifyUri(track, spotifyMap);

    const left = Math.max(12, Math.min(window.innerWidth - 230, x - 190));
    const top = Math.max(12, Math.min(window.innerHeight - 260, y + 8));

    return h(
      "div",
      null,
      h("div", { className: "lv-menu-backdrop", onClick: onClose }),
      h(
        "div",
        { className: "lv-sheet lv-menu", style: { left, top } },
        h(
          "button",
          { className: "lv-menu-item", onClick: () => { onClose(); onPlay(track); } },
          h(Icon, { name: "play", size: 14 }),
          spUri ? "Play in Spotify" : "Play Preview"
        ),
        spUri &&
          h(
            "button",
            { className: "lv-menu-item", onClick: () => { onClose(); onQueue(track); } },
            h(Icon, { name: "queue", size: 14 }),
            "Add to Spotify Queue"
          ),
        !track.spotify_compatible &&
          h(
            "button",
            { className: "lv-menu-item", onClick: () => { onClose(); onConvert(track); } },
            h(Icon, { name: "convert", size: 14 }),
            "Create Spotify M4A Copy"
          ),
        h("div", { className: "lv-menu-sep" }),
        h(
          "button",
          { className: "lv-menu-item", onClick: () => { onClose(); onEdit(track); } },
          h(Icon, { name: "edit", size: 14 }),
          "Edit Tags & Artwork"
        ),
        h(
          "button",
          { className: "lv-menu-item", onClick: () => { onClose(); onReveal(track); } },
          h(Icon, { name: "folder", size: 14 }),
          "Reveal in Finder"
        ),
        h("div", { className: "lv-menu-sep" }),
        h(
          "button",
          { className: "lv-menu-item danger", onClick: () => { onClose(); onDelete(track); } },
          h(Icon, { name: "trash", size: 14 }),
          "Move to Trash"
        )
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Tag / Metadata Editor Modal
  // ---------------------------------------------------------------------------
  function TagEditorModal({ mode, tracks, onClose, onSaved }) {
    const React = getReact();
    const h = React.createElement;
    const isBatch = mode === "batch";
    const first = tracks[0] || {};

    const [title, setTitle] = React.useState(isBatch ? "" : first.title || "");
    const [artist, setArtist] = React.useState(isBatch ? "" : first.artist || "");
    const [album, setAlbum] = React.useState(isBatch ? "" : first.album || "");
    const [albumArtist, setAlbumArtist] = React.useState(isBatch ? "" : first.album_artist || "");
    const [year, setYear] = React.useState(isBatch ? "" : first.year || "");
    const [genre, setGenre] = React.useState(isBatch ? "" : first.genre || "");
    const [trackNumber, setTrackNumber] = React.useState(isBatch ? "" : String(first.track_number || ""));
    const [discNumber, setDiscNumber] = React.useState(isBatch ? "" : String(first.disc_number || ""));
    const [autoTrackNumbers, setAutoTrackNumbers] = React.useState(false);
    const [artworkUrl, setArtworkUrl] = React.useState("");
    const [artworkBase64, setArtworkBase64] = React.useState("");
    const [saving, setSaving] = React.useState(false);

    function handleArtFile(e) {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        setArtworkBase64(String(reader.result || ""));
        setArtworkUrl("");
      };
      reader.readAsDataURL(file);
    }

    async function handleSave() {
      setSaving(true);
      try {
        if (isBatch) {
          const tags = {};
          if (artist.trim()) tags.artist = artist.trim();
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
                artist,
                album,
                album_artist: albumArtist || artist,
                year,
                genre,
                track_number: Number(trackNumber) || 0,
                disc_number: Number(discNumber) || 0,
              },
              artwork_url: artworkUrl.trim() || null,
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
            { className: "lv-field" },
            h("label", null, "Artist"),
            h("input", { className: "lv-input", placeholder: isBatch ? "Keep existing" : "", value: artist, onChange: (e) => setArtist(e.target.value) })
          ),
          h(
            "div",
            { className: "lv-field" },
            h("label", null, "Album"),
            h("input", { className: "lv-input", placeholder: isBatch ? "Keep existing" : "", value: album, onChange: (e) => setAlbum(e.target.value) })
          ),
          h(
            "div",
            { className: "lv-field" },
            h("label", null, "Album Artist"),
            h("input", { className: "lv-input", placeholder: isBatch ? "Keep existing" : "", value: albumArtist, onChange: (e) => setAlbumArtist(e.target.value) })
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
            h("input", { className: "lv-input", placeholder: "Optional", value: genre, onChange: (e) => setGenre(e.target.value) })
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
          h("div", { style: { fontSize: 11.5, fontWeight: 600, color: "var(--lv-subtext)", marginBottom: 6 } }, "Cover Artwork (auto square-cropped, lossless)"),
          h(
            "div",
            { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } },
            h("input", {
              className: "lv-input",
              style: { flex: 1, minWidth: 200 },
              placeholder: "Paste image URL…",
              value: artworkUrl,
              onChange: (e) => {
                setArtworkUrl(e.target.value);
                setArtworkBase64("");
              },
            }),
            h(
              "label",
              { className: "lv-btn lv-btn-sm", style: { cursor: "pointer" } },
              artworkBase64 ? "Image Selected ✓" : "Upload Image",
              h("input", { type: "file", accept: "image/*", style: { display: "none" }, onChange: handleArtFile })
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
    );
  }

  // ---------------------------------------------------------------------------
  // Settings Modal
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
    const [busy, setBusy] = React.useState(false);

    async function pickPrimaryFolder() {
      try {
        const res = await api("/api/pick-folder", {
          method: "POST",
          body: JSON.stringify({ prompt: "Choose primary Spotify Local Files folder" }),
        });
        if (res.path) {
          setDownloadDir(res.path);
          if (!watchedDirs.includes(res.path)) setWatchedDirs([res.path, ...watchedDirs]);
        }
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function addWatchedFolder() {
      try {
        const res = await api("/api/pick-folder", {
          method: "POST",
          body: JSON.stringify({ prompt: "Add a local music folder to watch" }),
        });
        if (res.path && !watchedDirs.includes(res.path)) setWatchedDirs([...watchedDirs, res.path]);
      } catch (err) {
        notify(err.message, true);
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

    return h(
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
          { className: "lv-field", style: { marginBottom: 16 } },
          h("label", null, "Download & Spotify Local Files Folder"),
          h(
            "div",
            { style: { display: "flex", gap: 8 } },
            h("input", { className: "lv-input", value: downloadDir, onChange: (e) => setDownloadDir(e.target.value) }),
            h("button", { className: "lv-btn", onClick: pickPrimaryFolder }, "Choose…")
          )
        ),
        h(
          "div",
          { className: "lv-field", style: { marginBottom: 16 } },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 } },
            h("label", { style: { margin: 0 } }, "Watched Folders"),
            h("button", { className: "lv-btn lv-btn-sm", onClick: addWatchedFolder }, "+ Add")
          ),
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 6 } },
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
                  h(
                    "button",
                    { className: "lv-btn lv-btn-sm lv-btn-ghost lv-btn-danger", onClick: () => setWatchedDirs(watchedDirs.filter((d) => d !== dir)) },
                    "Remove"
                  )
              )
            )
          )
        ),
        h(
          "div",
          { className: "lv-field", style: { marginBottom: 16 } },
          h("label", null, "Default Format"),
          h(
            "select",
            { className: "lv-select", value: defaultFormat, onChange: (e) => setDefaultFormat(e.target.value) },
            h("option", { value: "best_spotify" }, "Best for Spotify (Auto M4A/MP3)"),
            h("option", { value: "best_raw" }, "Best Original Source (No Re-encode)"),
            h("option", { value: "m4a" }, "M4A (AAC)"),
            h("option", { value: "mp3" }, "MP3 (320 kbps)"),
            h("option", { value: "wav" }, "WAV (Lossless)"),
            h("option", { value: "flac" }, "FLAC (Lossless)")
          )
        ),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 10, marginBottom: 18, fontSize: 13 } },
          h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: organize, onChange: (e) => setOrganize(e.target.checked) }), "Organize downloads into Artist / Album folders"),
          h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: embedArt, onChange: (e) => setEmbedArt(e.target.checked) }), "Square-crop & embed cover artwork"),
          h("label", { style: { display: "flex", alignItems: "center", gap: 9, cursor: "pointer" } }, h("input", { type: "checkbox", checked: cleanTitles, onChange: (e) => setCleanTitles(e.target.checked) }), "Clean YouTube title tags like (Official Video)")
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
    );
  }

  // ---------------------------------------------------------------------------
  // Main App
  // ---------------------------------------------------------------------------
  function LocalVaultApp() {
    const React = getReact();
    const h = React.createElement;

    const [online, setOnline] = React.useState(false);
    const [config, setConfig] = React.useState(null);
    const [library, setLibrary] = React.useState({ tracks: [], albums: [], artists: [], folders: [], stats: {} });
    const [spotifyMap, setSpotifyMap] = React.useState({ mapByTitleArtist: new Map(), mapByTitle: new Map() });
    const [jobs, setJobs] = React.useState([]);

    const [tab, setTab] = React.useState("download");
    const [search, setSearch] = React.useState("");
    const [trackFilter, setTrackFilter] = React.useState("all");
    const [sortBy, setSortBy] = React.useState("recent");
    const [selectedAlbumId, setSelectedAlbumId] = React.useState(null);
    const [selectedArtistId, setSelectedArtistId] = React.useState(null);
    const [selectedTrackIds, setSelectedTrackIds] = React.useState([]);
    const [actionMenu, setActionMenu] = React.useState(null); // { track, x, y }

    // Drop & Probe state
    const [urlInput, setUrlInput] = React.useState("");
    const [isDragOver, setIsDragOver] = React.useState(false);
    const [probing, setProbing] = React.useState(false);
    const [probeResult, setProbeResult] = React.useState(null);
    const [selectedFormat, setSelectedFormat] = React.useState("best_spotify");
    const [metaDraft, setMetaDraft] = React.useState({ title: "", artist: "", album: "", album_artist: "", year: "", genre: "" });
    const [selectedEntries, setSelectedEntries] = React.useState({});

    const [editingTracks, setEditingTracks] = React.useState(null);
    const [showSettings, setShowSettings] = React.useState(false);
    const [previewTrack, setPreviewTrack] = React.useState(null);
    const [scanning, setScanning] = React.useState(false);

    const refreshLibrary = React.useCallback(async (forceScan = false) => {
      try {
        const [libRes, spMap] = await Promise.all([
          forceScan
            ? api("/api/library/scan", { method: "POST", body: JSON.stringify({ force: false }) })
            : api("/api/library"),
          loadSpotifyLocalMap(),
        ]);
        setLibrary(libRes);
        setSpotifyMap(spMap);
      } catch (err) {
        console.warn("[LocalVault] Library load error:", err);
      }
    }, []);

    const checkConnection = React.useCallback(async () => {
      try {
        const [cRes, dRes] = await Promise.all([api("/api/config"), api("/api/downloads")]);
        setOnline(true);
        setConfig(cRes.config);
        setSelectedFormat(cRes.config?.default_format || "best_spotify");
        setJobs(dRes.jobs || []);
        await refreshLibrary(false);
      } catch {
        setOnline(false);
      }
    }, [refreshLibrary]);

    React.useEffect(() => {
      checkConnection();
    }, [checkConnection]);

    React.useEffect(() => {
      if (online && window.__LOCAL_VAULT_PENDING_URL__) {
        const pending = window.__LOCAL_VAULT_PENDING_URL__;
        window.__LOCAL_VAULT_PENDING_URL__ = null;
        setTab("download");
        setUrlInput(pending);
        handleProbe(pending);
      }
    }, [online]);

    React.useEffect(() => {
      if (!online) return;
      const hasActive = jobs.some((j) => ["queued", "downloading", "processing", "tagging"].includes(j.status));
      const timer = setInterval(async () => {
        try {
          const dRes = await api("/api/downloads");
          const nextJobs = dRes.jobs || [];
          const prevDone = jobs.filter((j) => j.status === "completed").length;
          const nextDone = nextJobs.filter((j) => j.status === "completed").length;
          setJobs(nextJobs);
          if (nextDone > prevDone) refreshLibrary(false);
        } catch {
          setOnline(false);
        }
      }, hasActive ? 750 : 4000);
      return () => clearInterval(timer);
    }, [online, jobs, refreshLibrary]);

    async function handleProbe(rawUrl) {
      const target = (rawUrl ?? urlInput).trim();
      if (!target) return;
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
          album: p.album || "",
          album_artist: p.album_artist || p.artist || "",
          year: p.year || "",
          genre: p.genre || "",
        });
        if (p.kind === "playlist" && p.entries) {
          const map = {};
          for (const e of p.entries) map[e.index] = true;
          setSelectedEntries(map);
        }
      } catch (err) {
        notify(`Could not inspect link: ${err.message}`, true);
      } finally {
        setProbing(false);
      }
    }

    async function handleQueueDownload() {
      if (!probeResult) return;
      try {
        if (probeResult.kind === "playlist") {
          const picked = (probeResult.entries || []).filter((e) => selectedEntries[e.index]);
          if (!picked.length) return notify("Select at least one track", true);
          const items = picked.map((e, idx) => ({
            url: e.url,
            format_choice: selectedFormat,
            title: e.title,
            artist: e.artist || metaDraft.artist,
            album: metaDraft.album || probeResult.title,
            album_artist: metaDraft.album_artist || metaDraft.artist || probeResult.artist,
            year: metaDraft.year,
            genre: metaDraft.genre,
            track_number: idx + 1,
            thumbnail: e.thumbnail || probeResult.thumbnail,
          }));
          const res = await api("/api/download", { method: "POST", body: JSON.stringify({ items }) });
          setJobs((prev) => [...(res.jobs || []).reverse(), ...prev]);
          notify(`Queued ${plural(items.length, "track")}`);
        } else {
          const res = await api("/api/download", {
            method: "POST",
            body: JSON.stringify({
              url: probeResult.url,
              format_choice: selectedFormat,
              title: metaDraft.title || probeResult.title,
              artist: metaDraft.artist || probeResult.artist,
              album: metaDraft.album || probeResult.album,
              album_artist: metaDraft.album_artist || metaDraft.artist || probeResult.artist,
              year: metaDraft.year,
              genre: metaDraft.genre,
              thumbnail: probeResult.thumbnail,
            }),
          });
          if (res.job) setJobs((prev) => [res.job, ...prev]);
          notify(`Downloading "${metaDraft.title || probeResult.title}"`);
        }
        setProbeResult(null);
        setUrlInput("");
      } catch (err) {
        notify(err.message, true);
      }
    }

    function handleDrop(e) {
      e.preventDefault();
      setIsDragOver(false);
      const dropped = e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "";
      const match = dropped.match(/https?:\/\/[^\s]+/i);
      if (match) {
        setUrlInput(match[0]);
        handleProbe(match[0]);
      } else {
        notify("Drop a YouTube, SoundCloud, or Bandcamp link", true);
      }
    }

    async function handlePlayTrack(track) {
      const uri = resolveSpotifyUri(track, spotifyMap);
      if (uri) {
        try {
          await Spicetify.Player.playUri(uri);
          return;
        } catch {}
      }
      setPreviewTrack(track);
    }

    async function handleQueueTrack(track) {
      const uri = resolveSpotifyUri(track, spotifyMap);
      if (!uri) return notify("Not indexed in Spotify Local Files yet", true);
      try {
        await Spicetify.addToQueue([{ uri }]);
        notify(`Added "${track.title}" to queue`);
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

    async function handleDeleteTrack(track) {
      if (!confirm(`Move "${track.title}" to Trash?`)) return;
      try {
        await api(`/api/tracks/${encodeURIComponent(track.id)}`, { method: "DELETE" });
        notify(`Moved "${track.title}" to Trash`);
        setSelectedTrackIds((ids) => ids.filter((id) => id !== track.id));
        refreshLibrary(false);
      } catch (err) {
        notify(err.message, true);
      }
    }

    async function handleReveal(track) {
      try {
        await api(`/api/tracks/${encodeURIComponent(track.id)}/reveal`, { method: "POST" });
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

    function toggleSelectTrack(id) {
      setSelectedTrackIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    }

    const queryLower = search.trim().toLowerCase();
    const tracksById = React.useMemo(() => {
      const m = new Map();
      for (const t of library.tracks || []) m.set(t.id, t);
      return m;
    }, [library.tracks]);

    const filteredTracks = React.useMemo(() => {
      let list = [...(library.tracks || [])];
      if (trackFilter === "needs_meta") {
        list = list.filter((t) => !t.has_artwork || t.artist === "Unknown Artist" || t.album === "Unknown Album");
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
            (t.album || "").toLowerCase().includes(queryLower) ||
            (t.ext || "").toLowerCase().includes(queryLower)
        );
      }

      list.sort((a, b) => {
        if (sortBy === "title") return (a.title || "").localeCompare(b.title || "");
        if (sortBy === "artist") return (a.artist || "").localeCompare(b.artist || "");
        if (sortBy === "album") return (a.album || "").localeCompare(b.album || "");
        if (sortBy === "bitrate") return (b.bitrate || 0) - (a.bitrate || 0);
        return (b.added_at || 0) - (a.added_at || 0);
      });
      return list;
    }, [library.tracks, trackFilter, queryLower, sortBy]);

    const filteredAlbums = React.useMemo(() => {
      if (!queryLower) return library.albums || [];
      return (library.albums || []).filter(
        (a) => a.name.toLowerCase().includes(queryLower) || a.artist.toLowerCase().includes(queryLower)
      );
    }, [library.albums, queryLower]);

    const filteredArtists = React.useMemo(() => {
      if (!queryLower) return library.artists || [];
      return (library.artists || []).filter((a) => a.name.toLowerCase().includes(queryLower));
    }, [library.artists, queryLower]);

    // Minimal Open Track Table
    function renderTrackTable(tracksList) {
      if (!tracksList.length) {
        return h("div", { className: "lv-empty" }, "No local tracks match this view.");
      }
      return h(
        "div",
        { className: "lv-track-table" },
        h(
          "div",
          { className: "lv-track-row lv-track-head" },
          h("input", {
            type: "checkbox",
            checked: tracksList.length > 0 && tracksList.every((t) => selectedTrackIds.includes(t.id)),
            onChange: (e) => {
              if (e.target.checked) {
                setSelectedTrackIds(Array.from(new Set([...selectedTrackIds, ...tracksList.map((t) => t.id)])));
              } else {
                const rem = new Set(tracksList.map((t) => t.id));
                setSelectedTrackIds(selectedTrackIds.filter((id) => !rem.has(id)));
              }
            },
          }),
          h("span", null, ""),
          h("span", null, "Title"),
          h("span", { className: "lv-col-album" }, "Album"),
          h("span", null, "Quality"),
          h("span", { className: "lv-col-dur" }, "Time"),
          h("span", null, "")
        ),
        tracksList.map((t) => {
          const spUri = resolveSpotifyUri(t, spotifyMap);
          const isSelected = selectedTrackIds.includes(t.id);
          const menuOpen = actionMenu?.track?.id === t.id;
          const isLossless = ["flac", "wav", "aiff", "aif"].includes(t.ext);

          return h(
            "div",
            {
              key: t.id,
              className: `lv-track-row ${isSelected ? "selected" : ""} ${menuOpen ? "menu-open" : ""}`,
              onDoubleClick: () => handlePlayTrack(t),
            },
            h("input", { type: "checkbox", checked: isSelected, onChange: () => toggleSelectTrack(t.id) }),
            h(
              "div",
              { className: "lv-track-thumb", title: spUri ? "Play in Spotify" : "Play preview", onClick: () => handlePlayTrack(t) },
              h(SafeArt, { src: t.artwork_url ? `${API_BASE}${t.artwork_url}` : null, iconSize: 16 }),
              h("div", { className: "lv-thumb-play" }, h(Icon, { name: "play", size: 14 }))
            ),
            h(
              "div",
              { style: { minWidth: 0 } },
              h("div", { className: "lv-truncate", style: { fontWeight: 500, fontSize: 13.5 } }, t.title),
              h("div", { className: "lv-truncate", style: { fontSize: 12, color: "var(--lv-subtext)" } }, t.artist)
            ),
            h("div", { className: "lv-col-album lv-truncate", style: { fontSize: 12.5, color: "var(--lv-subtext)" } }, t.album),
            h(
              "div",
              {
                className: "lv-fmt-label",
                title: spUri ? "Indexed in Spotify Local Files" : t.spotify_compatible ? "Spotify-compatible format" : "Lossless / non-native format",
              },
              h("span", { className: `lv-fmt-dot ${spUri ? "ready" : isLossless ? "lossless" : ""}` }),
              `${t.ext.toUpperCase()}${t.bitrate ? ` · ${t.bitrate}k` : ""}`
            ),
            h("div", { className: "lv-col-dur", style: { fontSize: 12.5, color: "var(--lv-subtext)", fontVariantNumeric: "tabular-nums" } }, formatDuration(t.duration)),
            h(
              "div",
              { className: "lv-row-actions" },
              h(
                "button",
                {
                  className: "lv-btn lv-btn-icon",
                  title: "Edit tags & cover art",
                  onClick: () => setEditingTracks({ mode: "single", tracks: [t] }),
                },
                h(Icon, { name: "edit", size: 14 })
              ),
              h(
                "button",
                {
                  className: "lv-btn lv-btn-icon",
                  title: "More actions",
                  onClick: (e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setActionMenu({ track: t, x: r.right, y: r.bottom });
                  },
                },
                h(Icon, { name: "more", size: 15 })
              )
            )
          );
        })
      );
    }

    function renderDownloadTab() {
      return h(
        "div",
        null,
        h(
          "div",
          {
            className: `lv-dropzone ${isDragOver ? "dragover" : ""}`,
            onDragOver: (e) => { e.preventDefault(); setIsDragOver(true); },
            onDragLeave: () => setIsDragOver(false),
            onDrop: handleDrop,
          },
          h("h2", { className: "lv-drop-title" }, "Drop or Paste a Music Link"),
          h("p", { className: "lv-drop-sub" }, "Inspects the highest available audio stream, lets you pick the output format, embeds artwork & tags, and saves directly into your Local Files."),
          h(
            "div",
            { className: "lv-url-bar" },
            h("input", {
              className: "lv-input",
              placeholder: "Paste YouTube, SoundCloud, Bandcamp, or playlist URL…",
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
          h("div", { className: "lv-platforms" }, "YouTube · YouTube Music · SoundCloud · Bandcamp · Mixcloud · Playlists")
        ),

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
                h(SafeArt, { src: probeResult.thumbnail, iconSize: 34 })
              ),
              h(
                "div",
                null,
                h("div", { style: { fontSize: 12, color: "var(--lv-subtext)", marginBottom: 4 } }, `${probeResult.extractor || "Web"} · ${probeResult.kind === "playlist" ? plural(probeResult.track_count, "track") : formatDuration(probeResult.duration)}`),
                h("h3", { style: { margin: "0 0 3px", fontSize: 20, fontWeight: 700 } }, probeResult.title),
                h("div", { style: { fontSize: 13, color: "var(--lv-subtext)" } }, probeResult.artist),
                h(
                  "div",
                  { className: "lv-best-banner" },
                  h(
                    "div",
                    null,
                    h("div", { style: { fontSize: 11, color: "var(--lv-subtext)", textTransform: "uppercase", letterSpacing: "0.05em" } }, "Best Available Source"),
                    h("div", { style: { fontSize: 14, fontWeight: 600, marginTop: 2 } }, probeResult.best_source?.label || "Best Audio")
                  ),
                  h(
                    "span",
                    { style: { fontSize: 12, fontWeight: 600, color: probeResult.best_source?.spotify_native ? "var(--lv-success)" : "var(--lv-subtext)" } },
                    probeResult.best_source?.spotify_native ? "Spotify Native" : "Auto-packaged for Spotify"
                  )
                )
              )
            ),

            h("div", { style: { fontSize: 12, fontWeight: 600, color: "var(--lv-subtext)", marginBottom: 8 } }, "Output Format"),
            h(
              "div",
              { className: "lv-format-grid" },
              (probeResult.format_options || []).map((opt) =>
                h(
                  "button",
                  {
                    key: opt.id,
                    type: "button",
                    className: `lv-format-option ${selectedFormat === opt.id ? "selected" : ""}`,
                    onClick: () => setSelectedFormat(opt.id),
                  },
                  h("div", { className: "lv-format-title" }, opt.label),
                  h("div", { className: "lv-format-desc" }, opt.description),
                  h(
                    "div",
                    { className: "lv-format-tags" },
                    (opt.badges || []).map((b) =>
                      h("span", { key: b, className: b === "Recommended" ? "lv-tag-accent" : b === "Spotify Native" ? "lv-tag-ok" : "" }, b)
                    )
                  )
                )
              )
            ),

            h("div", { style: { fontSize: 12, fontWeight: 600, color: "var(--lv-subtext)", marginBottom: 8 } }, "Tags"),
            h(
              "div",
              { className: "lv-form-grid" },
              probeResult.kind !== "playlist" &&
                h("div", { className: "lv-field" }, h("label", null, "Title"), h("input", { className: "lv-input", value: metaDraft.title, onChange: (e) => setMetaDraft({ ...metaDraft, title: e.target.value }) })),
              h("div", { className: "lv-field" }, h("label", null, "Artist"), h("input", { className: "lv-input", value: metaDraft.artist, onChange: (e) => setMetaDraft({ ...metaDraft, artist: e.target.value }) })),
              h("div", { className: "lv-field" }, h("label", null, "Album"), h("input", { className: "lv-input", value: metaDraft.album, onChange: (e) => setMetaDraft({ ...metaDraft, album: e.target.value }) })),
              h("div", { className: "lv-field" }, h("label", null, "Year"), h("input", { className: "lv-input", placeholder: "2026", value: metaDraft.year, onChange: (e) => setMetaDraft({ ...metaDraft, year: e.target.value }) }))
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
                  probeResult.entries.map((entry) =>
                    h(
                      "label",
                      { key: entry.index, className: "lv-playlist-row", style: { cursor: "pointer" } },
                      h("input", { type: "checkbox", checked: Boolean(selectedEntries[entry.index]), onChange: (e) => setSelectedEntries({ ...selectedEntries, [entry.index]: e.target.checked }) }),
                      h("span", { style: { width: 22, color: "var(--lv-subtext)", fontSize: 12 } }, entry.index),
                      h("span", { className: "lv-truncate", style: { flex: 1, fontWeight: 500 } }, entry.title),
                      h("span", { className: "lv-truncate", style: { color: "var(--lv-subtext)", maxWidth: 180 } }, entry.artist),
                      h("span", { style: { color: "var(--lv-subtext)", fontSize: 12 } }, formatDuration(entry.duration))
                    )
                  )
                )
              ),

            h(
              "div",
              { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
              h("button", { className: "lv-btn lv-btn-ghost", onClick: () => setProbeResult(null) }, "Cancel"),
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
              h("span", null, `Queue (${jobs.length})`),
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
                    : h("button", { className: "lv-btn lv-btn-icon", onClick: async () => { await api(`/api/downloads/${job.id}`, { method: "DELETE" }); setJobs((prev) => prev.filter((x) => x.id !== job.id)); } }, h(Icon, { name: "close", size: 13 }))
                )
              )
            )
          )
      );
    }

    function renderAlbumsTab() {
      if (selectedAlbumId) {
        const album = (library.albums || []).find((a) => a.id === selectedAlbumId);
        if (!album) { setSelectedAlbumId(null); return null; }
        const albumTracks = album.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
        return h(
          "div",
          null,
          h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", style: { marginBottom: 12 }, onClick: () => setSelectedAlbumId(null) }, h(Icon, { name: "back", size: 14 }), "Albums"),
          h(
            "div",
            { className: "lv-detail-hero" },
            h("div", { className: "lv-detail-cover" }, h(SafeArt, { src: album.artwork_url ? `${API_BASE}${album.artwork_url}` : null, iconSize: 48 })),
            h(
              "div",
              { style: { flex: 1, minWidth: 220 } },
              h("h2", { style: { margin: "0 0 6px", fontSize: 28, fontWeight: 700, letterSpacing: "-0.025em" } }, album.name),
              h("div", { style: { fontSize: 14, color: "var(--lv-subtext)", marginBottom: 16 } }, `${album.artist}${album.year ? ` · ${album.year}` : ""} · ${plural(album.track_count, "track")} · ${formatDuration(album.total_duration)}`),
              h(
                "div",
                { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
                h("button", { className: "lv-btn lv-btn-primary", onClick: () => albumTracks[0] && handlePlayTrack(albumTracks[0]) }, h(Icon, { name: "play", size: 13 }), "Play"),
                h("button", { className: "lv-btn", onClick: () => setEditingTracks({ mode: "batch", tracks: albumTracks }) }, h(Icon, { name: "edit", size: 14 }), "Edit Album")
              )
            )
          ),
          renderTrackTable(albumTracks)
        );
      }

      if (!filteredAlbums.length) return h("div", { className: "lv-empty" }, "No local albums found yet.");

      return h(
        "div",
        { className: "lv-card-grid" },
        filteredAlbums.map((alb) =>
          h(
            "div",
            { key: alb.id, className: "lv-media-card", onClick: () => setSelectedAlbumId(alb.id) },
            h(CoverArt, {
              artworkUrl: alb.artwork_url,
              onPlay: () => {
                const first = tracksById.get(alb.track_ids[0]);
                if (first) handlePlayTrack(first);
              },
            }),
            h("div", { className: "lv-card-title" }, alb.name),
            h("div", { className: "lv-card-sub" }, `${alb.artist}${alb.year ? ` · ${alb.year}` : ""}`),
            h("div", { className: "lv-card-meta" }, `${plural(alb.track_count, "track")} · ${alb.formats.slice(0, 2).join(" / ")}`)
          )
        )
      );
    }

    function renderArtistsTab() {
      if (selectedArtistId) {
        const artist = (library.artists || []).find((a) => a.id === selectedArtistId);
        if (!artist) { setSelectedArtistId(null); return null; }
        const artistTracks = artist.track_ids.map((id) => tracksById.get(id)).filter(Boolean);
        const artistAlbums = (library.albums || []).filter((alb) => alb.artist.toLowerCase() === artist.name.toLowerCase());
        return h(
          "div",
          null,
          h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", style: { marginBottom: 12 }, onClick: () => setSelectedArtistId(null) }, h(Icon, { name: "back", size: 14 }), "Artists"),
          h(
            "div",
            { className: "lv-detail-hero" },
            h("div", { className: "lv-detail-cover round" }, h(SafeArt, { src: artist.artwork_url ? `${API_BASE}${artist.artwork_url}` : null, iconSize: 48 })),
            h(
              "div",
              { style: { flex: 1, minWidth: 220 } },
              h("h2", { style: { margin: "0 0 6px", fontSize: 30, fontWeight: 700, letterSpacing: "-0.025em" } }, artist.name),
              h("div", { style: { fontSize: 14, color: "var(--lv-subtext)", marginBottom: 16 } }, `${plural(artist.album_count, "album")} · ${plural(artist.track_count, "track")} · ${formatDuration(artist.total_duration)}`),
              h(
                "div",
                { style: { display: "flex", gap: 8 } },
                h("button", { className: "lv-btn lv-btn-primary", onClick: () => artistTracks[0] && handlePlayTrack(artistTracks[0]) }, h(Icon, { name: "play", size: 13 }), "Play"),
                h("button", { className: "lv-btn", onClick: () => setEditingTracks({ mode: "batch", tracks: artistTracks }) }, h(Icon, { name: "edit", size: 14 }), "Edit All")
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
                    { key: alb.id, className: "lv-media-card", onClick: () => { setSelectedArtistId(null); setTab("albums"); setSelectedAlbumId(alb.id); } },
                    h(CoverArt, { artworkUrl: alb.artwork_url }),
                    h("div", { className: "lv-card-title" }, alb.name),
                    h("div", { className: "lv-card-sub" }, `${plural(alb.track_count, "track")}${alb.year ? ` · ${alb.year}` : ""}`)
                  )
                )
              )
            ),
          h("h3", { className: "lv-section-title" }, "Tracks"),
          renderTrackTable(artistTracks)
        );
      }

      if (!filteredArtists.length) return h("div", { className: "lv-empty" }, "No local artists indexed yet.");

      return h(
        "div",
        { className: "lv-card-grid" },
        filteredArtists.map((art) =>
          h(
            "div",
            { key: art.id, className: "lv-media-card", style: { textAlign: "center" }, onClick: () => setSelectedArtistId(art.id) },
            h(CoverArt, { artworkUrl: art.artwork_url, round: true }),
            h("div", { className: "lv-card-title" }, art.name),
            h("div", { className: "lv-card-sub" }, `${plural(art.album_count, "album")} · ${plural(art.track_count, "track")}`)
          )
        )
      );
    }

    function renderTracksTab() {
      const stats = library.stats || {};
      const selectedObjects = selectedTrackIds.map((id) => tracksById.get(id)).filter(Boolean);

      return h(
        "div",
        null,
        h(
          "div",
          { className: "lv-toolbar" },
          h(
            "div",
            { className: "lv-filter-pills" },
            [
              { id: "all", label: `All (${stats.track_count || 0})` },
              { id: "needs_meta", label: `Needs Tags (${stats.needs_metadata || 0})` },
              { id: "incompatible", label: `Non-Spotify (${stats.incompatible_count || 0})` },
              { id: "lossless", label: `Lossless (${stats.lossless_count || 0})` },
            ].map((f) =>
              h("button", { key: f.id, className: `lv-pill ${trackFilter === f.id ? "active" : ""}`, onClick: () => setTrackFilter(f.id) }, f.label)
            ),
            trackFilter.startsWith("folder:") &&
              h("button", { className: "lv-pill active", onClick: () => setTrackFilter("all") }, `${trackFilter.slice(7).split("/").pop()} ✕`)
          ),
          h(
            "div",
            { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
            selectedObjects.length > 0 &&
              h("button", { className: "lv-btn lv-btn-primary lv-btn-sm", onClick: () => setEditingTracks({ mode: "batch", tracks: selectedObjects }) }, `Edit (${selectedObjects.length})`),
            selectedObjects.length > 0 &&
              h("button", { className: "lv-btn lv-btn-sm lv-btn-ghost", onClick: () => setSelectedTrackIds([]) }, "Clear"),
            h(
              "select",
              { className: "lv-select", style: { width: "auto", height: 29, borderRadius: 999, padding: "0 12px", fontSize: 12 }, value: sortBy, onChange: (e) => setSortBy(e.target.value) },
              h("option", { value: "recent" }, "Recently Added"),
              h("option", { value: "title" }, "Title"),
              h("option", { value: "artist" }, "Artist"),
              h("option", { value: "album" }, "Album"),
              h("option", { value: "bitrate" }, "Bitrate")
            )
          )
        ),
        renderTrackTable(filteredTracks)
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
        h("h3", { className: "lv-section-title" }, "Folders"),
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
                    onClick: () => { setTrackFilter(`folder:${f.path}`); setTab("tracks"); },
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

    return h(
      "div",
      { className: "lv-root" },
      // Ultra-minimal Apple Music Header (no gradient square!)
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
            h("span", { className: `lv-dot ${online ? "online" : ""}` }),
            online
              ? `${plural(stats.track_count || 0, "track")} · ${plural(stats.album_count || 0, "album")} · ${config?.download_dir || ""}`
              : "Companion offline"
          )
        ),
        h(
          "div",
          { className: "lv-header-actions" },
          h("button", { className: "lv-btn lv-btn-ghost", disabled: !online || scanning, onClick: handleManualScan }, h(Icon, { name: "refresh", size: 14 }), scanning ? "Scanning…" : "Rescan"),
          h("button", { className: "lv-btn lv-btn-ghost", disabled: !online, onClick: () => setShowSettings(true) }, h(Icon, { name: "settings", size: 14 }), "Settings")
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

      // Segmented Navigation + Search
      h(
        "div",
        { className: "lv-nav-row" },
        h(
          "div",
          { className: "lv-tabs" },
          [
            { id: "download", label: "Download", count: activeDownloads || null },
            { id: "albums", label: "Albums", count: stats.album_count || 0 },
            { id: "artists", label: "Artists", count: stats.artist_count || 0 },
            { id: "tracks", label: "Tracks", count: stats.track_count || 0 },
            { id: "folders", label: "Folders", count: (library.folders || []).length },
          ].map((item) =>
            h(
              "button",
              {
                key: item.id,
                className: `lv-tab ${tab === item.id ? "active" : ""}`,
                onClick: () => {
                  setTab(item.id);
                  setSelectedAlbumId(null);
                  setSelectedArtistId(null);
                },
              },
              item.label,
              item.count !== null && h("span", { className: "lv-tab-count" }, item.count)
            )
          )
        ),
        tab !== "download" &&
          h(
            "div",
            { className: "lv-search-wrap" },
            h("span", { className: "lv-search-icon" }, h(Icon, { name: "search", size: 14 })),
            h("input", {
              className: "lv-input",
              placeholder: "Search library…",
              value: search,
              onChange: (e) => setSearch(e.target.value),
            })
          )
      ),

      tab === "download" && renderDownloadTab(),
      tab === "albums" && renderAlbumsTab(),
      tab === "artists" && renderArtistsTab(),
      tab === "tracks" && renderTracksTab(),
      tab === "folders" && renderFoldersTab(),

      previewTrack &&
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
              h("div", { className: "lv-truncate", style: { fontSize: 11.5, color: "var(--lv-subtext)" } }, `${previewTrack.artist} · ${previewTrack.ext.toUpperCase()}`)
            ),
            h("button", { className: "lv-btn lv-btn-icon", onClick: () => setPreviewTrack(null) }, h(Icon, { name: "close", size: 13 }))
          ),
          h("audio", { key: previewTrack.id, controls: true, autoPlay: true, src: `${API_BASE}/api/stream/${encodeURIComponent(previewTrack.id)}` })
        ),

      h(TrackActionMenu, {
        state: actionMenu,
        spotifyMap,
        onClose: () => setActionMenu(null),
        onPlay: handlePlayTrack,
        onQueue: handleQueueTrack,
        onConvert: handleConvertToSpotify,
        onEdit: (tr) => setEditingTracks({ mode: "single", tracks: [tr] }),
        onReveal: handleReveal,
        onDelete: handleDeleteTrack,
      }),

      editingTracks &&
        h(TagEditorModal, {
          mode: editingTracks.mode,
          tracks: editingTracks.tracks,
          onClose: () => setEditingTracks(null),
          onSaved: () => refreshLibrary(false),
        }),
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

  window.render = function render() {
    return Spicetify.React.createElement(LocalVaultApp);
  };
})();
