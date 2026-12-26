import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// 1. Verify local-vault-quickdrop.js memoizes PlayerAPI "update" ticks (0 DOM sweeps when track unchanged)
// ---------------------------------------------------------------------------
function testQuickDropUpdateMemoization() {
  const src = fs.readFileSync(path.join(repoRoot, "spicetify-extensions/local-vault-quickdrop.js"), "utf8");

  let qsaCalls = 0;
  const listeners = { update: [], songchange: [], history: [] };
  let playerState = {
    item: { uri: "spotify:local:Kanye+West:Turbo+Grafx+16:Flashing+Lights+2:238", isLocal: true, artists: [{ name: "Kanye West" }] },
    context: { uri: "spotify:internal:local-files" },
  };

  const classSet = new Set();
  const makeClassList = () => ({
    add: (c) => classSet.add(c),
    remove: (c) => classSet.delete(c),
    contains: (c) => classSet.has(c),
    toggle: (c, force) => {
      if (force === undefined) return classSet.has(c) ? (classSet.delete(c), false) : (classSet.add(c), true);
      if (force) classSet.add(c);
      else classSet.delete(c);
      return Boolean(force);
    },
  });

  const noopEl = {
    style: {},
    dataset: {},
    classList: makeClassList(),
    children: [],
    setAttribute() {},
    removeAttribute() {},
    hasAttribute: () => false,
    getAttribute: () => "",
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
  };

  const timers = [];
  const sandbox = {
    console,
    URLSearchParams,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    MutationObserver: class MutationObserver {
      constructor(cb) {
        this.cb = cb;
      }
      observe() {}
      disconnect() {}
    },
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => {},
    fetch: () => Promise.resolve({ ok: true }),
    document: {
      documentElement: { classList: makeClassList(), style: { setProperty() {} } },
      head: { appendChild() {} },
      body: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ ...noopEl }),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes("data-lv-right-artist") || sel.includes("Root__right-sidebar")) {
          qsaCalls++;
        }
        return [];
      },
    },
    window: null,
    Spicetify: {
      showNotification() {},
      Player: {
        data: { item: playerState.item },
        addEventListener(ev, fn) {
          if (listeners[ev]) listeners[ev].push(fn);
        },
      },
      Platform: {
        History: {
          location: { pathname: "/local-vault", search: "" },
          listen(fn) {
            listeners.history.push(fn);
          },
          push() {},
          replace() {},
        },
        PlayerAPI: {
          getState: () => playerState,
          getEvents: () => ({
            addListener(ev, fn) {
              if (listeners[ev]) listeners[ev].push(fn);
            },
          }),
        },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.dispatchEvent = () => {};

  vm.runInNewContext(src, sandbox, { filename: "local-vault-quickdrop.js" });

  assert.equal(classSet.has("lv-playing-local"), true, "Initial local track should set lv-playing-local");
  const afterInitCalls = qsaCalls;
  assert.ok(afterInitCalls >= 1, "Initial sync should scan right sidebar once");

  // Fire 50 playback/seek/volume "update" ticks on the SAME track -> MUST do ZERO DOM scans!
  for (let i = 0; i < 50; i++) {
    for (const fn of listeners.update) fn({ data: playerState });
  }
  assert.equal(qsaCalls, afterInitCalls, `Expected 0 extra DOM sweeps on 50 identical update ticks, got ${qsaCalls - afterInitCalls}`);

  // Switch to a non-local Spotify catalog track -> should update class and clear right-artist tags once
  playerState = {
    item: { uri: "spotify:track:1234567890", isLocal: false, artists: [{ name: "Frank Ocean", uri: "spotify:artist:2h93pZq0e7k5yf4dywlkpM" }] },
    context: { uri: "spotify:album:3mH6qwIy9crq0I9YQbOuDf" },
  };
  for (const fn of listeners.update) fn({ data: playerState });
  assert.equal(classSet.has("lv-playing-local"), false, "Catalog track should remove lv-playing-local");
  const afterSwitchCalls = qsaCalls;

  // Fire 50 more update ticks on the catalog track -> ZERO extra DOM scans!
  for (let i = 0; i < 50; i++) {
    for (const fn of listeners.update) fn({ data: playerState });
  }
  assert.equal(qsaCalls, afterSwitchCalls, "Catalog playback ticks should perform 0 right-sidebar DOM scans");

  console.log("PASS: local-vault-quickdrop.js update-tick memoization (0 DOM sweeps across 100 playback ticks)");
}

// ---------------------------------------------------------------------------
// 2. Verify Local Vault URL route parser & builder round-trip (Back/Forward nav)
// ---------------------------------------------------------------------------
function testLocalVaultRoutes() {
  const src = fs.readFileSync(path.join(repoRoot, "spicetify-apps/local-vault/index.js"), "utf8");
  const startIdx = src.indexOf("function parseLocalVaultRoute(");
  const endIdx = src.indexOf("function armSpotifyImportRedirectGuard(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "Could not locate route helpers in index.js");

  const snippet = `${src.slice(startIdx, endIdx)}\nmodule.exports = { parseLocalVaultRoute, buildLocalVaultUrl };`;
  const mod = { exports: {} };
  vm.runInNewContext(snippet, { module: mod, URLSearchParams, decodeURIComponent, encodeURIComponent });
  const { parseLocalVaultRoute, buildLocalVaultUrl } = mod.exports;

  const cases = [
    { input: { tab: "tracks", trackFilter: "all" }, url: "/local-vault" },
    { input: { tab: "tracks", trackFilter: "imported" }, url: "/local-vault?filter=imported" },
    { input: { tab: "albums", albumView: "albums" }, url: "/local-vault/albums" },
    { input: { tab: "albums", albumView: "singles" }, url: "/local-vault/singles" },
    { input: { tab: "albums", selectedAlbumId: "abc123def45678" }, url: "/local-vault/album/abc123def45678" },
    { input: { tab: "artists" }, url: "/local-vault/artists" },
    { input: { tab: "artists", selectedArtistId: "art99887766" }, url: "/local-vault/artist/art99887766" },
    { input: { tab: "folders" }, url: "/local-vault/folders" },
    { input: { tab: "download" }, url: "/local-vault/add" },
  ];

  for (const c of cases) {
    const built = buildLocalVaultUrl(c.input);
    assert.equal(built, c.url, `URL mismatch for ${JSON.stringify(c.input)}`);
    const [pathname, qs] = built.split("?");
    const parsed = parseLocalVaultRoute({ pathname, search: qs ? `?${qs}` : "" });
    assert.equal(parsed.tab, c.input.tab);
    assert.equal(parsed.selectedAlbumId, c.input.selectedAlbumId ?? null);
    assert.equal(parsed.selectedArtistId, c.input.selectedArtistId ?? null);
    assert.equal(parsed.trackFilter, c.input.trackFilter ?? "all");
  }
  assert.equal(parseLocalVaultRoute({ pathname: "/playlist/123", search: "" }), null);

  console.log(`PASS: Local Vault Back/Forward route round-trip (${cases.length} routes verified)`);
}

// ---------------------------------------------------------------------------
// 3. Verify theme.js MutationObserver ignores timer text ticks & skips .lv-root covers
// ---------------------------------------------------------------------------
function testThemeMutationPerfGuards() {
  const src = fs.readFileSync(path.join(repoRoot, "themes/AppleMusicLiquidGlassPro/theme.js"), "utf8");
  assert.ok(src.includes('img.closest(".lv-root")'), "theme.js must skip forced getComputedStyle cover walks inside .lv-root");
  assert.ok(src.includes('classList.contains("am-local-vault")'), "theme.js clearHomeTintBars must short-circuit on Local Vault");
  assert.ok(src.includes('playback-position'), "theme.js MutationObserver must ignore playback timer mutations");
  assert.ok(src.includes("n.nodeType === 1"), "theme.js MutationObserver must ignore text-only childList mutations");
  console.log("PASS: AppleMusicLiquidGlassPro theme.js performance guards verified");
}

// ---------------------------------------------------------------------------
// 4. Verify local-vault-quickdrop.js keyboard + hardware media-key skip recovery
// ---------------------------------------------------------------------------
async function testQuickDropKeyboardAndMediaKeySkip() {
  const src = fs.readFileSync(path.join(repoRoot, "spicetify-extensions/local-vault-quickdrop.js"), "utf8");

  const listeners = { update: [], seek: [], action: [], songchange: [], history: [], keydown: [], pointerdown: [], pointerup: [], click: [] };
  const playCalls = [];
  const skipNextCalls = [];
  const queueItems = [
    { uri: "spotify:local:Ye:Album:Track+1:180", uid: "u0", provider: null },
    { uri: "spotify:local:Ye:Album:Track+2:190", uid: "u1", provider: null },
    { uri: "spotify:local:Ye:Album:Track+3:200", uid: "u2", provider: null },
  ];

  let nowMs = 1_700_000_000_000;
  let playerState = {
    item: { uri: queueItems[1].uri, isLocal: true, duration: { milliseconds: 190000 }, artists: [{ name: "Ye" }] },
    context: { uri: "spotify:internal:local-files" },
    positionAsOfTimestamp: 30000,
    timestamp: nowMs,
    duration: 190000,
    isPaused: false,
    speed: 1,
    isBuffering: false,
    nextItems: [],
    previousItems: [],
  };

  const makeClassList = () => {
    const s = new Set();
    return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c), toggle: (c, f) => (f ? s.add(c) : s.delete(c)) };
  };
  const noopEl = {
    style: {},
    dataset: {},
    classList: makeClassList(),
    children: [],
    setAttribute() {},
    removeAttribute() {},
    hasAttribute: () => false,
    getAttribute: () => "",
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
  };

  const FakeDate = class extends Date {
    static now() {
      return nowMs;
    }
  };

  const sandbox = {
    console,
    Date: FakeDate,
    URLSearchParams,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init?.detail; }
    },
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    setTimeout: (fn) => {
      // Run lock-release timers immediately so sequential test cases stay clean
      if (String(fn).includes("_lvSkipLock = false")) fn();
      return 1;
    },
    clearTimeout: () => {},
    fetch: () => Promise.resolve({ ok: true }),
    document: {
      documentElement: { classList: makeClassList(), style: { setProperty() {} } },
      head: { appendChild() {} },
      body: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ ...noopEl }),
      addEventListener(ev, fn) {
        if (listeners[ev]) listeners[ev].push(fn);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: null,
    __LV_ACTIVE_QUEUE__: { key: "album:test", items: queueItems, strict: true, ts: nowMs },
    Spicetify: {
      showNotification() {},
      Player: {
        data: { item: playerState.item },
        addEventListener(ev, fn) { if (listeners[ev]) listeners[ev].push(fn); },
      },
      Platform: {
        History: {
          location: { pathname: "/local-vault", search: "" },
          listen(fn) { listeners.history.push(fn); },
          push() {},
          replace() {},
        },
        PlayerAPI: {
          getState: () => playerState,
          play: async (ctx, origin, opts) => {
            playCalls.push({ ctx, origin, opts });
            const targetUri = opts?.skipTo?.uri;
            if (targetUri) {
              playerState = {
                ...playerState,
                item: { uri: targetUri, isLocal: true, duration: { milliseconds: 190000 }, artists: [{ name: "Ye" }] },
                positionAsOfTimestamp: 0,
                timestamp: nowMs,
              };
            }
          },
          skipToNext: async (arg) => { skipNextCalls.push(arg); },
          skipToPrevious: async () => {},
          getEvents: () => ({
            addListener(ev, fn) { if (listeners[ev]) listeners[ev].push(fn); },
          }),
        },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (ev, fn) => { if (listeners[ev]) listeners[ev].push(fn); };
  sandbox.window.dispatchEvent = () => {};

  vm.runInNewContext(src, sandbox, { filename: "local-vault-quickdrop.js" });

  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  // Case A: Hardware ▶▶ causes Spotify C++ MPRemoteCommandCenter to seek +10s WITH isBuffering=true on the seek frame!
  nowMs += 2000;
  playerState = { ...playerState, positionAsOfTimestamp: 42000, timestamp: nowMs, isBuffering: true }; // expected 32000 -> +10000 jump while buffering!
  for (const fn of listeners.update) fn({ data: playerState });
  await flush();
  assert.equal(playCalls.length, 1, "Hardware ▶▶ +10s seek (even with isBuffering=true) must trigger next track");
  assert.equal(playCalls[0].opts.skipTo.uri, queueItems[2].uri, "Must advance from Track 2 -> Track 3");
  playerState = { ...playerState, isBuffering: false };

  // Case A2: Rapid back-to-back ▶▶ press 600ms later WITH NO intermediate update event -> must wrap Track 3 -> Track 1!
  nowMs += 600;
  playerState = { ...playerState, positionAsOfTimestamp: 10600, timestamp: nowMs }; // expected 600 -> +10000 jump!
  for (const fn of listeners.update) fn({ data: playerState });
  await flush();
  assert.equal(playCalls.length, 2, "Rapid consecutive ▶▶ +10s seek without intermediate updates must skip again");
  assert.equal(playCalls[1].opts.skipTo.uri, queueItems[0].uri, "Must wrap from Track 3 -> Track 1");

  // Normal playback reaches 25s on Track 1
  nowMs += 25000;
  playerState = { ...playerState, positionAsOfTimestamp: 25000, timestamp: nowMs };
  for (const fn of listeners.update) fn({ data: playerState });

  // Case B: Hardware ◀◀ causes Spotify C++ to seek -10s WITH isBuffering=true
  nowMs += 1000;
  playerState = { ...playerState, positionAsOfTimestamp: 16000, timestamp: nowMs, isBuffering: true }; // expected 26000 -> -10000 jump!
  for (const fn of listeners.update) fn({ data: playerState });
  await flush();
  assert.equal(playCalls.length, 3, "Hardware ◀◀ -10s seek (even with isBuffering=true) must trigger previous track");
  assert.equal(playCalls[2].opts.skipTo.uri, queueItems[2].uri, "Must step back from Track 1 -> Track 3");
  playerState = { ...playerState, isBuffering: false };

  // Case C: Cmd + ArrowRight keyboard shortcut skips immediately to Track 1
  nowMs += 2000;
  let prevented = false;
  const fakeKeyEv = {
    key: "ArrowRight",
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    target: { tagName: "DIV", closest: () => null },
    preventDefault() { prevented = true; },
    stopPropagation() {},
  };
  for (const fn of listeners.keydown) fn(fakeKeyEv);
  await flush();
  assert.equal(prevented, true, "Cmd+ArrowRight on local track must prevent default");
  assert.equal(playCalls.length, 4, "Cmd+ArrowRight must skip to next local track");
  assert.equal(playCalls[3].opts.skipTo.uri, queueItems[0].uri);

  // Case D: Intentional progress-bar drag (+10s) must NOT trigger track skip!
  nowMs += 20000;
  playerState = { ...playerState, positionAsOfTimestamp: 20000, timestamp: nowMs };
  for (const fn of listeners.update) fn({ data: playerState });
  const barTarget = { closest: (sel) => (sel.includes("playback-progressbar") ? {} : null) };
  for (const fn of listeners.pointerdown) fn({ button: 0, target: barTarget });
  nowMs += 300;
  playerState = { ...playerState, positionAsOfTimestamp: 30300, timestamp: nowMs }; // +10s user drag
  for (const fn of listeners.update) fn({ data: playerState });
  await flush();
  assert.equal(playCalls.length, 4, "Intentional progress-bar scrub must NOT skip track");

  // Case E: Intentional Shift+ArrowRight (+15s) must NOT trigger track skip!
  nowMs += 3000;
  playerState = { ...playerState, positionAsOfTimestamp: 33300, timestamp: nowMs };
  for (const fn of listeners.update) fn({ data: playerState });
  for (const fn of listeners.keydown) {
    fn({ key: "ArrowRight", shiftKey: true, metaKey: false, ctrlKey: false, altKey: false, target: { tagName: "DIV", closest: () => null }, preventDefault() {}, stopPropagation() {} });
  }
  nowMs += 200;
  playerState = { ...playerState, positionAsOfTimestamp: 48500, timestamp: nowMs }; // +15s Shift+Arrow seek
  for (const fn of listeners.update) fn({ data: playerState });
  await flush();
  assert.equal(playCalls.length, 4, "Intentional Shift+ArrowRight seek must NOT skip track");

  // Case F: Normal Spotify podcast (+15s) must NOT be touched at all!
  nowMs += 3000;
  playerState = {
    item: { uri: "spotify:episode:regularpodcast123", isLocal: false, duration: { milliseconds: 1800000 } },
    context: { uri: "spotify:show:regularshow456" },
    positionAsOfTimestamp: 60000,
    timestamp: nowMs,
    duration: 1800000,
    isPaused: false,
    speed: 1,
    isBuffering: false,
  };
  for (const fn of listeners.update) fn({ data: playerState });
  nowMs += 1000;
  playerState = { ...playerState, positionAsOfTimestamp: 76000, timestamp: nowMs }; // +15s podcast seek
  for (const fn of listeners.update) fn({ data: playerState });
  await flush();
  assert.equal(playCalls.length, 4, "Normal Spotify podcast 15s skip must remain 100% untouched");

  console.log("PASS: local-vault-quickdrop.js hardware media-key seek intercept, rapid skip, Cmd+Arrow skip, and scrub/podcast safety (7 scenarios verified)");
}

testQuickDropUpdateMemoization();
testLocalVaultRoutes();
testThemeMutationPerfGuards();
await testQuickDropKeyboardAndMediaKeySkip();
