// Highlights pipeline for the KW home page: manifest validation, per-visit
// selection, playback rotation, asset caching and the timestamped watch link.
// Plain ESM (no React, no browser-only APIs at import time) so the offline
// test suite can exercise the real logic with node --test.
//
// The manifest is the KW public interchange (see _sandbox_checks/kw-contract.md
// and the stager in tools/kw/stage.mjs). Validation here is deliberately
// defensive and independent: the browser must tolerate absent, empty and
// failed data, and every clip it cannot trust is omitted with a recorded
// reason instead of crashing or being silently dropped.

/** Display limit: the player shows min(DISPLAY_LIMIT, library) clips. */
export const DISPLAY_LIMIT = 4;

/** Consecutive clip errors tolerated before the visit falls back. */
export const MAX_CONSECUTIVE_SKIPS = 2;

/** Contract: excerpts only, never a full broadcast. */
export const MAX_CLIP_SECONDS = 15;

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POSTER_EXTENSION_PATTERN = /\.(webp|png|jpg|jpeg)$/i;
const CONTROL_CHARACTERS_PATTERN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Contract plain-text rule: non-blank, trimmed, no control chars, no URLs. */
function plainTextProblem(value, label) {
  if (typeof value !== "string") return `${label} must be a string`;
  if (!value || value.trim() !== value) {
    return `${label} must be non-blank with no surrounding whitespace`;
  }
  if (CONTROL_CHARACTERS_PATTERN.test(value)) {
    return `${label} must not contain control characters`;
  }
  if (value.includes("://")) return `${label} must be plain text (no URLs or schemes)`;

  return null;
}

/**
 * Site-relative asset path under media/highlights/<version>/ with plain safe
 * segments. Rejects schemes, queries, fragments, traversal, backslashes and
 * absolute paths before anything can be resolved into a URL.
 */
function parseHighlightPath(value, kind) {
  const label = `clip ${kind}`;

  if (typeof value !== "string") return { problem: `${label} must be a string` };
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes(":") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return {
      problem: `${label} must be a relative site path (no scheme, query, backslash or absolute path): ${value}`,
    };
  }

  const parts = value.split("/");

  if (parts.length !== 4 || parts[0] !== "media" || parts[1] !== "highlights") {
    return { problem: `${label} must live under media/highlights/<version>/: ${value}` };
  }
  if (!SAFE_SEGMENT_PATTERN.test(parts[2]) || !SAFE_SEGMENT_PATTERN.test(parts[3])) {
    return { problem: `${label} has an unsafe path segment: ${value}` };
  }
  if (kind === "mp4" && !value.endsWith(".mp4")) {
    return { problem: `${label} must point at an .mp4 file: ${value}` };
  }
  if (kind === "poster" && !POSTER_EXTENSION_PATTERN.test(value)) {
    return { problem: `${label} must point at a .webp/.png/.jpg/.jpeg poster: ${value}` };
  }

  return { segment: parts[2], name: parts[3] };
}

function validateClip(clip, label) {
  if (!isPlainObject(clip)) return { problem: `${label} must be an object` };

  const idProblem = plainTextProblem(clip.id, `${label}.id`);
  if (idProblem) return { problem: idProblem };

  if (!Array.isArray(clip.players) || clip.players.length !== 2) {
    return { problem: `${label}.players must be exactly two players` };
  }

  const players = [];

  for (let index = 0; index < 2; index += 1) {
    const player = clip.players[index];
    const playerLabel = `${label}.players[${index}]`;

    if (!isPlainObject(player)) return { problem: `${playerLabel} must be an object` };

    const tagProblem = plainTextProblem(player.tag, `${playerLabel}.tag`);
    if (tagProblem) return { problem: tagProblem };

    // Character is optional via null (or an absent key, tolerated defensively).
    const character = player.character ?? null;
    if (character !== null) {
      const characterProblem = plainTextProblem(character, `${playerLabel}.character`);
      if (characterProblem) return { problem: characterProblem };
    }

    players.push({ tag: player.tag, character });
  }

  const roundProblem = plainTextProblem(clip.round, `${label}.round`);
  if (roundProblem) return { problem: roundProblem };

  if (typeof clip.videoId !== "string" || !VIDEO_ID_PATTERN.test(clip.videoId)) {
    return {
      problem: `${label}.videoId must be a verified 11-character YouTube-safe id, got ${JSON.stringify(clip.videoId)}`,
    };
  }

  if (typeof clip.startSeconds !== "number" || !Number.isFinite(clip.startSeconds) || clip.startSeconds < 0) {
    return { problem: `${label}.startSeconds must be a finite number >= 0` };
  }

  if (
    typeof clip.durationSeconds !== "number" ||
    !Number.isFinite(clip.durationSeconds) ||
    clip.durationSeconds <= 0 ||
    clip.durationSeconds > MAX_CLIP_SECONDS
  ) {
    // A "clip" longer than MAX_CLIP_SECONDS is a full broadcast, never eligible.
    return {
      problem: `${label}.durationSeconds must be > 0 and <= ${MAX_CLIP_SECONDS} (excerpts only, never a full broadcast)`,
    };
  }

  if (!Number.isInteger(clip.bytes) || clip.bytes <= 0) {
    return { problem: `${label}.bytes must be a positive integer` };
  }

  const mp4 = parseHighlightPath(clip.mp4, "mp4");
  if (mp4.problem) return { problem: mp4.problem };

  const poster = parseHighlightPath(clip.poster, "poster");
  if (poster.problem) return { problem: poster.problem };

  return {
    clip: {
      id: clip.id,
      players,
      round: clip.round,
      videoId: clip.videoId,
      startSeconds: clip.startSeconds,
      durationSeconds: clip.durationSeconds,
      mp4: clip.mp4,
      poster: clip.poster,
      bytes: clip.bytes,
      version: mp4.segment,
    },
  };
}

/**
 * Defensive extraction of the manifest's event label for the player caption.
 * The caption only ever shows plain text; anything malformed degrades to
 * null (caption omits the event) rather than failing the whole bundle.
 */
function normalizeManifestEvent(event) {
  if (!isPlainObject(event)) return null;

  const name = event.name;

  if (typeof name !== "string") return null;

  const trimmed = name.trim();

  if (trimmed === "" || CONTROL_CHARACTERS_PATTERN.test(trimmed) || trimmed.includes("://")) {
    return null;
  }

  return { name: trimmed };
}

/**
 * Validates a highlights.json payload against the public interchange.
 *
 * Bundle-level structural problems (garbage root, clips mixed across version
 * directories) reject the whole manifest. Individual clips that fail a rule
 * are omitted and the reason is recorded in `omissions`, so eligible matches
 * are never silently discarded without explanation. There is no six-clip cap:
 * a library of 11 distinct match clips (BB12) is accepted in full.
 */
export function validateHighlightsManifest(data) {
  const errors = [];
  const omissions = [];

  if (!isPlainObject(data)) {
    return {
      ok: false,
      reason: "invalid",
      event: null,
      clips: [],
      omissions: [{ ref: "highlights.json", reason: "manifest must be a JSON object" }],
      errors: ["highlights.json must be a JSON object"],
    };
  }

  const event = normalizeManifestEvent(data.event);
  const rawClips = data.clips;

  if (!Array.isArray(rawClips) || rawClips.length === 0) {
    const reason = Array.isArray(rawClips) ? "empty" : "invalid";

    return {
      ok: false,
      reason,
      event,
      clips: [],
      omissions: [
        {
          ref: "highlights.json",
          reason: "clips must be a non-empty array (one clip per eligible match)",
        },
      ],
      errors: ["highlights.json clips must be a non-empty array"],
    };
  }

  const clips = [];
  const seenIds = new Set();
  const seenVideoIds = new Set();
  const seenMp4 = new Map();
  const seenPoster = new Map();

  rawClips.forEach((rawClip, index) => {
    const label = `clips[${index}]`;
    const result = validateClip(rawClip, label);
    const ref = isPlainObject(rawClip) && typeof rawClip.id === "string" ? rawClip.id : label;

    if (result.problem) {
      omissions.push({ ref, reason: result.problem });

      return;
    }

    const clip = result.clip;

    if (seenIds.has(clip.id)) {
      omissions.push({ ref: clip.id, reason: `${label}.id duplicates an earlier clip id` });

      return;
    }
    if (seenVideoIds.has(clip.videoId)) {
      omissions.push({
        ref: clip.id,
        reason: `${label}.videoId duplicates an earlier clip videoId`,
      });

      return;
    }

    // Each match clip needs its own mp4 and poster file.
    const mp4Owner = seenMp4.get(clip.mp4);
    const posterOwner = seenPoster.get(clip.poster);

    if (mp4Owner) {
      omissions.push({ ref: clip.id, reason: `clip mp4 reused by clips ${mp4Owner} and ${clip.id}: ${clip.mp4}` });

      return;
    }
    if (posterOwner) {
      omissions.push({ ref: clip.id, reason: `clip poster reused by clips ${posterOwner} and ${clip.id}: ${clip.poster}` });

      return;
    }

    seenIds.add(clip.id);
    seenVideoIds.add(clip.videoId);
    seenMp4.set(clip.mp4, clip.id);
    seenPoster.set(clip.poster, clip.id);
    clips.push(clip);
  });

  const versions = new Set(clips.map((clip) => clip.version));

  if (versions.size > 1) {
    errors.push(
      `clips reference multiple highlight versions: ${[...versions].sort().join(", ")} (one version directory per bundle)`,
    );
  }

  const ok = errors.length === 0 && clips.length > 0;

  return {
    ok,
    reason: ok ? null : clips.length === 0 ? "empty" : "invalid",
    event,
    clips,
    omissions,
    errors,
  };
}

/** Preview offsets belong to the local clips. Always link to the full match. */
export function watchMatchUrl(videoId) {
  if (typeof videoId !== "string" || !VIDEO_ID_PATTERN.test(videoId)) return null;
  return `https://www.youtube.com/watch?v=${videoId}`;
}

function shuffleWith(clips, rng) {
  const shuffled = clips.slice();

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const draw = rng();
    const safeDraw = typeof draw === "number" && Number.isFinite(draw) ? Math.min(Math.max(draw, 0), 0.999999999) : 0;
    const swap = Math.floor(safeDraw * (index + 1));
    const held = shuffled[index];

    shuffled[index] = shuffled[swap];
    shuffled[swap] = held;
  }

  return shuffled;
}

function playerTags(clip) {
  return clip.players.map((player) => player.tag);
}

/**
 * Chooses the clips played this visit: min(count, library) distinct matches
 * from the complete manifest.
 *
 * Every clip is eligible (the full library is shuffled, no clip is excluded
 * up front) and the first slot is a fair uniform draw from the shuffle. The
 * remaining slots favour player variety: each pick adds as many not-yet-seen
 * player tags as possible, ties broken by shuffle order, so no player is
 * starved of exposure while the selection still varies between visits.
 */
export function selectHighlights(clips, options = {}) {
  const count = Number.isInteger(options.count) && options.count > 0 ? options.count : DISPLAY_LIMIT;
  const rng = typeof options.rng === "function" ? options.rng : Math.random;

  if (!Array.isArray(clips) || clips.length === 0) return [];

  const library = clips.filter((clip) => isPlainObject(clip) && Array.isArray(clip.players));

  if (library.length === 0) return [];

  const shuffled = shuffleWith(library, rng);
  const selection = [shuffled[0]];
  const usedTags = new Set(playerTags(selection[0]));

  while (selection.length < Math.min(count, shuffled.length)) {
    let bestIndex = -1;
    let bestNovelty = -1;

    for (let index = 0; index < shuffled.length; index += 1) {
      if (selection.includes(shuffled[index])) continue;

      const novelty = playerTags(shuffled[index]).filter((tag) => !usedTags.has(tag)).length;

      if (novelty > bestNovelty) {
        bestNovelty = novelty;
        bestIndex = index;
      }
    }

    if (bestIndex === -1) break;

    const picked = shuffled[bestIndex];

    selection.push(picked);
    for (const tag of playerTags(picked)) usedTags.add(tag);
  }

  return selection;
}

// The selection is shuffled once per visit and stays stable during in-page
// navigation (home -> events -> home must not reshuffle). Keyed by the exact
// clip id sequence, so a genuinely new manifest still reshuffles.
let visitSelection = null;

export function selectForVisit(clips, options = {}) {
  const key = Array.isArray(clips) ? clips.map((clip) => (isPlainObject(clip) ? clip.id : String(clip))).join("|") : "";

  if (visitSelection && visitSelection.key === key) return visitSelection.selection;

  const selection = selectHighlights(clips, options);

  visitSelection = { key, selection };

  return selection;
}

/** Test/teardown hook: forget the per-visit selection. */
export function resetVisitSelection() {
  visitSelection = null;
}

/**
 * Playback rotation over the selected clips. Loops the same selections, skips
 * clips that failed to load, and gives up (exhausted) after a bounded number
 * of consecutive errors so a broken bundle degrades to the stable fallback
 * instead of looping forever.
 */
export function createClipRotation(count, options = {}) {
  const size = Number.isInteger(count) && count > 0 ? count : 1;
  const maxSkips =
    Number.isInteger(options.maxSkips) && options.maxSkips > 0 ? options.maxSkips : MAX_CONSECUTIVE_SKIPS;

  const state = {
    count: size,
    maxSkips,
    index: 0,
    failed: new Set(),
    consecutiveErrors: 0,
    exhausted: false,
  };

  function nextUnfailed(from, step) {
    for (let offset = 1; offset <= size; offset += 1) {
      const candidate = (((from + step * offset) % size) + size) % size;

      if (!state.failed.has(candidate)) return candidate;
    }

    return -1;
  }

  return {
    get index() {
      return state.index;
    },
    get count() {
      return state.count;
    },
    get exhausted() {
      return state.exhausted;
    },
    /** Move to the next playable clip (wrapping). False when nothing new. */
    playNext() {
      if (state.exhausted) return false;

      const next = nextUnfailed(state.index, 1);

      if (next === -1) return false;

      state.index = next;

      return true;
    },
    /** Move to the previous playable clip (wrapping backwards). */
    playPrevious() {
      if (state.exhausted) return false;

      const previous = nextUnfailed(state.index, -1);

      if (previous === -1) return false;

      state.index = previous;

      return true;
    },
    /**
     * Move to a specific playable clip — what the thin progress segments
     * (one per selected clip, in selection order) drive. False for an
     * out-of-range, failed or exhausted rotation; true when already there.
     */
    jumpTo(index) {
      if (state.exhausted) return false;
      if (!Number.isInteger(index) || index < 0 || index >= size) return false;
      if (state.failed.has(index)) return false;
      if (index === state.index) return true;

      state.index = index;

      return true;
    },
    /** The current clip errored: skip it, bounded by consecutive failures. */
    markFailed() {
      if (state.exhausted) return;

      state.failed.add(state.index);
      state.consecutiveErrors += 1;

      if (state.consecutiveErrors >= state.maxSkips || state.failed.size >= state.count) {
        state.exhausted = true;

        return;
      }

      const next = nextUnfailed(state.index, 1);

      if (next !== -1) state.index = next;
    },
    /** The current clip played: reset the consecutive-error budget. */
    markSucceeded() {
      state.consecutiveErrors = 0;
    },
  };
}

function defaultObjectUrlFactory() {
  const urlApi = typeof globalThis !== "undefined" ? globalThis.URL : undefined;

  if (!urlApi || typeof urlApi.createObjectURL !== "function" || typeof urlApi.revokeObjectURL !== "function") {
    throw new Error("object URLs are not available; inject createObjectURL/revokeObjectURL");
  }

  return {
    create: (blob) => urlApi.createObjectURL(blob),
    revoke: (url) => urlApi.revokeObjectURL(url),
  };
}

/**
 * Bounded in-memory cache of fetched clip assets (blob object URLs).
 *
 * Clips are fetched lazily, once: repeats (looping back to a clip, revisiting
 * the home route) reuse the cached object URLs, so a looping player never
 * re-downloads. The cache holds at most `maxEntries` clips; the least recently
 * used entry is evicted (and revoked) beyond that. `dispose()` releases every
 * object URL on teardown.
 */
export function createClipCache(options = {}) {
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : null;
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : DISPLAY_LIMIT;
  const urlFactory =
    options.createObjectURL && options.revokeObjectURL
      ? { create: options.createObjectURL, revoke: options.revokeObjectURL }
      : defaultObjectUrlFactory();

  // Map preserves insertion order; re-inserting on access makes it LRU.
  const entries = new Map();
  const inFlight = new Map();
  let disposed = false;

  function revokeEntry(entry) {
    for (const url of [entry.mp4Url, entry.posterUrl]) {
      if (url) urlFactory.revoke(url);
    }
  }

  function evictBeyondBound() {
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;

      if (oldestKey === undefined) break;

      revokeEntry(entries.get(oldestKey));
      entries.delete(oldestKey);
    }
  }

  async function fetchEntry(clip) {
    if (!fetchImpl) throw new Error("no fetch implementation available for highlights assets");

    const response = await fetchImpl(clip.mp4);

    if (!response || response.ok !== true) {
      throw new Error(`highlights mp4 request failed: ${clip.mp4}`);
    }

    const posterResponse = await fetchImpl(clip.poster);

    if (!posterResponse || posterResponse.ok !== true) {
      throw new Error(`highlights poster request failed: ${clip.poster}`);
    }

    const [mp4Blob, posterBlob] = await Promise.all([response.blob(), posterResponse.blob()]);

    return {
      mp4Url: urlFactory.create(mp4Blob),
      posterUrl: urlFactory.create(posterBlob),
    };
  }

  return {
    get size() {
      return entries.size;
    },
    has(key) {
      return entries.has(key);
    },
    /** Resolve {mp4Url, posterUrl} for a clip, fetching at most once. */
    async get(clip) {
      if (disposed) throw new Error("highlights cache is disposed");
      if (!isPlainObject(clip) || typeof clip.mp4 !== "string" || typeof clip.poster !== "string") {
        throw new Error("clip must carry mp4 and poster paths");
      }

      const key = clip.mp4;
      const cached = entries.get(key);

      if (cached) {
        // Refresh recency and hand back the same object URLs.
        entries.delete(key);
        entries.set(key, cached);

        return cached;
      }

      let pending = inFlight.get(key);

      if (!pending) {
        pending = fetchEntry(clip)
          .then((assets) => {
            inFlight.delete(key);

            if (disposed) {
              revokeEntry(assets);

              throw new Error("highlights cache is disposed");
            }

            entries.set(key, assets);
            evictBeyondBound();

            return assets;
          })
          .catch((error) => {
            inFlight.delete(key);

            throw error;
          });

        inFlight.set(key, pending);
      }

      return pending;
    },
    /** Release every cached object URL. Idempotent. */
    dispose() {
      if (disposed) return;

      disposed = true;

      for (const entry of entries.values()) revokeEntry(entry);
      entries.clear();
      inFlight.clear();
    },
  };
}

// Visit-scoped shared cache: selection stays stable across in-page
// navigation and repeated clips are never re-downloaded. Page teardown frees
// the object URLs; resetClipCache() is the explicit teardown hook.
let sharedClipCache = null;

/**
 * Call-time global fetch wrapper for the shared cache: the global is
 * resolved when a request is actually made (never captured early), so the
 * production getClipCache() path performs the real default request even
 * when the cache was created before fetch existed. Rejects with an
 * actionable error where fetch is genuinely unavailable.
 */
function defaultFetchImpl() {
  return (...args) => {
    if (typeof globalThis.fetch !== "function") {
      return Promise.reject(new Error("fetch is unavailable for highlights assets"));
    }

    return globalThis.fetch(...args);
  };
}

export function getClipCache(options = {}) {
  if (!sharedClipCache) {
    const fetchImpl =
      typeof options.fetchImpl === "function" ? options.fetchImpl : defaultFetchImpl();

    sharedClipCache = createClipCache({ ...options, fetchImpl });
  }

  return sharedClipCache;
}

/** Test/teardown hook: dispose the shared cache. */
export function resetClipCache() {
  if (sharedClipCache) sharedClipCache.dispose();
  sharedClipCache = null;
}

// The manifest load is memoized for the visit: lazy (only when the player
// area mounts) and fetched at most once, success or failure, so navigation
// never refetches and the fallback decision stays stable.
let manifestLoad = null;

/**
 * Fetch and validate highlights.json. Never throws: absent (network error or
 * non-2xx), unparseable, empty and invalid payloads all resolve to a
 * not-ok result with a machine-readable reason the page can fall back on.
 */
export function loadHighlightsManifest(options = {}) {
  if (manifestLoad) return manifestLoad;

  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : null;
  const url = typeof options.url === "string" && options.url !== "" ? options.url : "highlights.json";

  manifestLoad = (async () => {
    let effectiveFetch = fetchImpl;

    if (!effectiveFetch) {
      if (typeof globalThis.fetch !== "function") {
        return { ok: false, reason: "network", event: null, clips: [], omissions: [], errors: ["fetch is unavailable"] };
      }

      effectiveFetch = (...args) => globalThis.fetch(...args);
    }

    let response;

    try {
      response = await effectiveFetch(url);
    } catch {
      return { ok: false, reason: "network", event: null, clips: [], omissions: [], errors: ["highlights.json could not be reached"] };
    }

    if (!response || response.ok !== true) {
      const status = response && typeof response.status === "number" ? response.status : "no response";

      return {
        ok: false,
        reason: "network",
        event: null,
        clips: [],
        omissions: [],
        errors: [`highlights.json request failed (${status})`],
      };
    }

    let data;

    try {
      data = await response.json();
    } catch {
      return { ok: false, reason: "parse", event: null, clips: [], omissions: [], errors: ["highlights.json is not valid JSON"] };
    }

    const validated = validateHighlightsManifest(data);

    return { ...validated };
  })();

  return manifestLoad;
}

/** Test hook: forget the memoized manifest load. */
export function resetHighlightsManifest() {
  manifestLoad = null;
}

/**
 * Sound control availability: hide the control when the media definitively
 * reports no audio, show it otherwise (an inconclusive probe should not lock
 * users out of sound).
 */
export function canPlaySound(video) {
  if (!video || typeof video !== "object") return false;
  if (video.mozHasAudio === false) return false;

  return true;
}

/**
 * Autoplay policy gate: data-saver users and reduced-motion users get no
 * automatic media; playback then starts from an explicit control instead.
 */
export function shouldAutoPlayMedia(options = {}) {
  return !options.saveData && !options.reducedMotion;
}