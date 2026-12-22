// w6: route integration, gallery type reconciliation and the per-visit
// download budget. Offline only (node --test, builtins): the App wiring is
// guarded structurally because React cannot render without the pinned Node
// packages (installed only on the complete checkout), while every piece of
// real logic — event/album/YouTube navigation over the checked-in data,
// album summaries preserving runtime photo id/src, and the 11-clip library
// selection + cache budget — is exercised through the actual modules.

import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { runInNewContext } from "node:vm";

import {
  buildAlbums,
  albumPhotos,
} from "../src/gallery/photos.mjs";
import {
  buildEventModel,
  youtubePlaylistUrl,
} from "../src/events/events.mjs";
import { describeNextUp } from "../src/home/eventPanel.mjs";
import {
  DISPLAY_LIMIT,
  createClipCache,
  getClipCache,
  resetClipCache,
  resetVisitSelection,
  selectForVisit,
  validateHighlightsManifest,
  watchMatchUrl,
} from "../src/home/highlights.mjs";
import { parseRoute, routeHref } from "../src/shell/router.mjs";
import { validateManifest } from "../tools/kw/stage.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PUBLIC_DIR = join(REPO_ROOT, "public");
const CONTENT_DIR = join(REPO_ROOT, "src", "content", "photos");

after(() => {
  // Module-level visit state must not leak between files in the same run.
  resetVisitSelection();
  resetClipCache();
});

// ---------------------------------------------------------------------------
// Real checked-in data
// ---------------------------------------------------------------------------

async function readJson(name) {
  return JSON.parse(await readFile(join(PUBLIC_DIR, name), "utf8"));
}

let sharedData = null;

async function getSharedData() {
  if (sharedData) return sharedData;

  const [events, videos, archive] = await Promise.all([
    readJson("events.json"),
    readJson("videos.json"),
    readJson("archive.json"),
  ]);

  sharedData = { events, videos, archive };

  return sharedData;
}

/**
 * Loads the real gallery sections the same way src/content/photos/index.ts
 * does at build time: every album folder with a metadata.ts, photo ids of
 * "<section>:<file>" and srcs pointing at the bundled asset. Fails when a
 * metadata photo has no file on disk — the build would throw there too.
 */
async function getGallerySections() {
  if (gallerySectionsCache) return gallerySectionsCache;

  const entries = await readdir(CONTENT_DIR, { withFileTypes: true });
  const sections = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const albumDir = join(CONTENT_DIR, entry.name);
    let source;

    try {
      source = await readFile(join(albumDir, "metadata.ts"), "utf8");
    } catch {
      continue; // no metadata → not a renderable album
    }

    // The metadata files are plain object literals with one `satisfies`
    // clause and a type-only import; strip the TS surface and evaluate.
    const stripped = source
      .replace(/^\s*import\s[^\n]*\n/gm, "")
      .replace(/\s+satisfies\s+PhotoSection\b/g, "")
      .replace(/export\s+default\s+metadata\s*;?/g, "");
    const metadata = runInNewContext(
      `(function () {\n${stripped}\nreturn metadata;\n})()`,
      Object.create(null),
    );

    assert.equal(
      metadata.id,
      entry.name,
      `album folder and metadata id must match for ${entry.name}`,
    );

    const photos = [];

    for (const photo of metadata.photos) {
      await stat(join(albumDir, photo.file)); // throws when the asset is absent

      photos.push({
        ...photo,
        id: `${metadata.id}:${photo.file}`,
        src: `./${entry.name}/${photo.file}`,
      });
    }

    sections.push({ ...metadata, photos });
  }

  sections.sort((a, b) => a.order - b.order);
  gallerySectionsCache = sections;

  return sections;
}

let gallerySectionsCache = null;

// ---------------------------------------------------------------------------
// Synthetic highlights library (contract-shaped, like the w2/w3 fixtures)
// ---------------------------------------------------------------------------

const SYNTH_EVENT = { id: "bb12-synth", name: "Synthetic BB12 Library", date: "2026-12-03" };
const SYNTH_VERSION = "bb12-synth";

function syntheticClip(index) {
  const id = `clip${String(index).padStart(7, "0")}`;
  const videoId = `vid${String(index).padStart(8, "0")}`;

  return {
    id,
    players: [
      { tag: `Player ${((index - 1) % 6) + 1}`, character: index % 2 === 0 ? "Paul" : null },
      { tag: `Player ${((index + 2) % 6) + 1}`, character: null },
    ],
    round: "Winners Round 1",
    videoId,
    startSeconds: index * 37.5,
    durationSeconds: 6 + (index % 8),
    mp4: `media/highlights/${SYNTH_VERSION}/${id}.mp4`,
    poster: `media/highlights/${SYNTH_VERSION}/${id}.webp`,
    bytes: 750_000,
  };
}

function syntheticManifest(count) {
  return {
    version: 1,
    event: SYNTH_EVENT,
    clips: Array.from({ length: count }, (_, index) => syntheticClip(index + 1)),
  };
}

// ---------------------------------------------------------------------------
// Shell route integration (App.tsx wiring; behaviour lives in the modules)
// ---------------------------------------------------------------------------

describe("shell route integration", () => {
  const appPath = join(REPO_ROOT, "src", "App.tsx");
  const eventsPath = join(REPO_ROOT, "src", "events", "Events.tsx");
  const homePath = join(REPO_ROOT, "src", "home", "Home.tsx");
  const stylesPath = join(REPO_ROOT, "src", "styles.css");

  it("renders the real Events and Photos components with the route id", async () => {
    const app = await readFile(appPath, "utf8");

    assert.match(app, /import Events from "\.\/events\/Events";/);
    assert.match(app, /import Photos from "\.\/gallery\/Photos";/);
    assert.match(app, /<Events id=\{route\.id\} \/>/);
    assert.match(app, /<Photos id=\{route\.id\} \/>/);
  });

  it("drops the superseded transitional events page and inline photo gallery", async () => {
    const app = await readFile(appPath, "utf8");

    assert.doesNotMatch(app, /EventsPage|placeholder-card|page-placeholder|placeholder-note/);
    assert.doesNotMatch(app, /photo-preview|photo-mosaic|photo-tile/);
    assert.doesNotMatch(app, /content\/photos/, "the inline gallery is gone; components load albums themselves");
  });

  it("keeps checked-in data imports, hash routing and reduced-motion gating", async () => {
    const app = await readFile(appPath, "utf8");

    assert.match(app, /import eventsJson from "\.\.\/public\/events\.json";/);
    assert.match(app, /import videosJson from "\.\.\/public\/videos\.json";/);
    assert.equal(app.includes("fetch("), false, "no runtime data fetch");
    assert.match(app, /subscribeToHashChange/);
    assert.match(app, /parseRoute/);
    assert.match(app, /prefers-reduced-motion/);
    assert.match(app, /new Lenis\(/);
    assert.match(app, /page-\$\{route\.page\}/);
  });

  it("keeps a single inline player on home — no second reel or background stream", async () => {
    const home = await readFile(homePath, "utf8");
    const players = home.match(/<video\b/g) ?? [];

    assert.equal(players.length, 1, "exactly one <video> means desktop and mobile can never play two streams");
    assert.match(home, /preload="none"/, "media is never fetched before it is wanted");
    assert.match(home, /phase === "fallback"/, "a broken bundle degrades to the stable fallback");
    assert.match(home, /youtube-nocookie\.com/, "the fallback is the existing playlist embed");
  });

  it("drops the quality tip, between-events Discord filler and static captions", async () => {
    const home = await readFile(homePath, "utf8");
    const events = await readFile(eventsPath, "utf8");

    assert.doesNotMatch(home, /video-quality-note|choose 1440p in the player settings/);
    assert.doesNotMatch(
      events,
      /announced on Discord first|Brackets, standings and match results live on start\.gg|Full tournament footage is on the KW Tekken YouTube channel/,
    );
    assert.match(events, /Date to be announced/, "the plain empty state stays");
  });

  it("styles no longer carry the superseded placeholder and overlay UI", async () => {
    const styles = await readFile(stylesPath, "utf8");

    assert.doesNotMatch(
      styles,
      /placeholder-card|placeholder-note|photo-preview|photo-gallery-|video-quality-note/,
    );
    assert.match(styles, /\.photo-mosaic/, "the event detail mosaic is still styled");
    assert.match(styles, /\.photos-page/, "the photos page chrome is still styled");
  });
});

// ---------------------------------------------------------------------------
// Gallery type reconciliation (the TS2339 fix in photos.d.mts)
// ---------------------------------------------------------------------------

describe("gallery type reconciliation", () => {
  const declPath = join(REPO_ROOT, "src", "gallery", "photos.d.mts");

  it("preserves runtime photo ids and srcs through summaries and viewer lists", () => {
    const first = {
      id: "bb-13:one.webp",
      src: "./bb-13/one.webp",
      file: "one.webp",
      alt: "One",
      caption: "Cap",
      credit: "Me",
    };
    const second = { id: "bb-12:two.webp", src: "./bb-12/two.webp", file: "two.webp", alt: "Two" };
    const sections = [
      { id: "bb-12", title: "BB12", order: 1, photos: [second] },
      { id: "bb-13", title: "BB13", order: 0, photos: [first] },
    ];

    const albums = buildAlbums(sections);

    assert.equal(albums[0].id, "bb-13", "newest first");
    assert.equal(albums[0].cover, first, "the cover is the runtime photo object");
    assert.equal(albums[0].cover.id, first.id);
    assert.equal(albums[0].cover.src, first.src);

    const scoped = albumPhotos(sections, "bb-12");

    assert.equal(scoped.length, 1);
    assert.equal(scoped[0], second);
    assert.equal(scoped[0].id, second.id);
    assert.equal(scoped[0].src, second.src);

    const all = albumPhotos(sections);

    assert.deepEqual(
      all.map((photo) => photo.id),
      ["bb-13:one.webp", "bb-12:two.webp"],
    );
  });

  it("degrades absent, unknown and malformed input safely", () => {
    assert.deepEqual(buildAlbums(null), []);
    assert.deepEqual(buildAlbums(undefined), []);
    assert.deepEqual(albumPhotos(null), []);
    assert.deepEqual(albumPhotos([]), []);

    const sections = [
      { id: "a", title: "A", order: 0, photos: [{ file: "x.webp", alt: "X", id: "a:x.webp", src: "./a/x.webp" }] },
    ];

    assert.deepEqual(albumPhotos(sections, "missing"), []);
    assert.deepEqual(albumPhotos(sections, ""), sections[0].photos);
  });

  it("declares the generic indexed-access signatures that fix the TS2339 errors", async () => {
    const decl = await readFile(declPath, "utf8");

    const build = decl.match(
      /export declare function buildAlbums<T extends SectionLike>\(([\s\S]*?)\): AlbumSummary<T\["photos"\]\[number\]>\[\];/,
    );

    assert.ok(build, "buildAlbums must be generic over SectionLike and return AlbumSummary<T[\"photos\"][number]>[]");
    assert.match(build[1], /sections: readonly T\[\] \| null \| undefined/);

    const list = decl.match(
      /export declare function albumPhotos<T extends SectionLike>\(([\s\S]*?)\): T\["photos"\]\[number\]\[\];/,
    );

    assert.ok(list, "albumPhotos must be generic over SectionLike and return T[\"photos\"][number][]");
    assert.match(list[1], /sections: readonly T\[\] \| null \| undefined/);
    assert.match(list[1], /albumId\?: string \| null/);
  });
});

// ---------------------------------------------------------------------------
// Event ↔ album ↔ YouTube navigation over the checked-in data
// ---------------------------------------------------------------------------

describe("event, album and YouTube navigation (real data)", () => {
  it("the gallery carries the current albums including BB11–13 with resolvable assets", async () => {
    const sections = await getGallerySections();
    const ids = sections.map((section) => section.id);

    for (const required of ["basement-brawl-11", "basement-brawl-12", "basement-brawl-13"]) {
      assert.ok(ids.includes(required), `${required} must be checked in`);
    }

    assert.equal(sections[0].id, "basement-brawl-13", "order 0 is the newest album");

    for (const section of sections) {
      assert.ok(section.photos.length > 0, `${section.id} has photos`);

      for (const photo of section.photos) {
        assert.equal(photo.id, `${section.id}:${photo.file}`);
        assert.ok(photo.src.endsWith(photo.file), "src points at the bundled asset");
      }
    }
  });

  it("every archive photo section resolves to a populated album", async () => {
    const { archive } = await getSharedData();
    const sections = await getGallerySections();
    const byId = new Map(sections.map((section) => [section.id, section]));
    let linked = 0;

    for (const entry of archive.entries) {
      if (entry.photoSection === null) continue;

      linked += 1;
      const section = byId.get(entry.photoSection);

      assert.ok(section, `${entry.id} links photo section "${entry.photoSection}"`);
      assert.ok(section.photos.length > 0);
    }

    assert.ok(linked >= 2, "BB12 and BB13 carry gallery links");
  });

  it("wires event details to their album and verified VOD playlist", async () => {
    const { events, videos, archive } = await getSharedData();
    const sections = await getGallerySections();
    const photoSectionIds = sections.map((section) => section.id);
    const startAt = events.tournament.startAt;
    const input = { feed: events, archive, photoSectionIds, nowSeconds: startAt + 60 };

    const bb13 = buildEventModel({ ...input, selectedId: "basement-brawl-13-caf-edition" }).detail;

    assert.ok(bb13, "the live tournament stays resolvable after it passes");
    assert.equal(bb13.hasPhotos, true);
    assert.equal(bb13.photoSection, "basement-brawl-13");
    assert.equal(bb13.hasVod, true);
    assert.equal(bb13.vodPlaylistId, videos.playlistId);

    const bb12 = buildEventModel({ ...input, selectedId: "basement-brawl-12" }).detail;

    assert.ok(bb12);
    assert.equal(bb12.hasVod, true);
    assert.equal(bb12.vodPlaylistId, "PLHp_VskDIbds");
    assert.equal(
      youtubePlaylistUrl(bb12.vodPlaylistId),
      `https://www.youtube.com/playlist?list=${bb12.vodPlaylistId}`,
    );
    assert.equal(bb12.hasPhotos, true);
    assert.equal(bb12.hasResults, true);
    assert.equal(bb12.sourceUrl, "https://www.start.gg/tournament/basement-brawl-12-caf-edition/details");
    const bb7 = buildEventModel({ ...input, selectedId: "basement-brawl-7" }).detail;
    assert.equal(bb7.hasPhotos, true);
    assert.equal(bb7.hasResults, false, "album-only events must not invent a bracket");
    assert.equal(bb7.hasVod, false);
  });

  it("the featured card owns the tournament while upcoming, the archive row after", async () => {
    const { events, archive } = await getSharedData();
    const sections = await getGallerySections();
    const photoSectionIds = sections.map((section) => section.id);
    const startAt = events.tournament.startAt;
    const liveId = events.tournament.slug.replace(/^tournament\//, "");

    const upcoming = buildEventModel({
      feed: events,
      archive,
      photoSectionIds,
      nowSeconds: startAt - 60,
    });

    assert.equal(upcoming.featuredUpcoming, true);
    assert.equal(
      upcoming.rows.some((row) => row.id === liveId),
      false,
      "the featured card owns the live tournament",
    );
    assert.ok(
      buildEventModel({ feed: events, archive, photoSectionIds, nowSeconds: startAt - 60, selectedId: liveId }).detail,
      "the detail view still resolves it",
    );

    const after = buildEventModel({ feed: events, archive, photoSectionIds, nowSeconds: startAt + 60 });

    assert.equal(after.featuredUpcoming, false);
    assert.ok(after.rows.some((row) => row.id === liveId), "the row survives once the event passed");
    assert.equal(
      buildEventModel({ feed: events, archive, photoSectionIds, nowSeconds: startAt + 60, selectedId: "no-such-event" }).detail,
      null,
      "unknown ids degrade to the list",
    );
  });

  it("round-trips deep links for every real album and event id", async () => {
    const { archive } = await getSharedData();
    const sections = await getGallerySections();

    for (const section of sections) {
      const href = routeHref("photos", section.id);

      assert.equal(parseRoute(href).page, "photos");
      assert.equal(parseRoute(href).id, section.id);
    }

    for (const entry of archive.entries) {
      const href = routeHref("events", entry.id);

      assert.equal(parseRoute(href).page, "events");
      assert.equal(parseRoute(href).id, entry.id);
    }
  });

  it("the home panel shows the real upcoming event, then falls back to the BB13 album", async () => {
    const { events } = await getSharedData();
    const sections = await getGallerySections();
    const startAt = events.tournament.startAt;
    const input = {
      tournament: events.tournament,
      sourceUrl: events.sourceUrl,
      albums: sections,
    };

    const upcoming = describeNextUp({ ...input, nowMs: (startAt - 60) * 1000 });

    assert.equal(upcoming.kind, "event");
    assert.equal(upcoming.name, events.tournament.name);
    assert.match(upcoming.clock, /^\d{1,2}:\d{2} [AP]M$/, "12-hour Toronto clock");
    assert.ok(upcoming.registerUrl.startsWith("https://www.start.gg/"));

    const after = describeNextUp({ ...input, nowMs: (startAt + 60) * 1000 });

    assert.equal(after.kind, "album");
    assert.equal(after.album.id, "basement-brawl-13", "the latest album is the fallback");
  });

  it("checked-in VOD ids are player-ready and link from the beginning", async () => {
    const { videos } = await getSharedData();

    assert.ok(videos.videoIds.length > 0);

    for (const videoId of videos.videoIds) {
      assert.match(videoId, /^[A-Za-z0-9_-]{11}$/);
      assert.equal(watchMatchUrl(videoId), `https://www.youtube.com/watch?v=${videoId}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 11-clip BB12 library: selection and the per-visit download budget
// ---------------------------------------------------------------------------

describe("highlights library selection and download budget", () => {
  it("accepts the 11-clip library in both validators — no six-clip cap", () => {
    const manifest = syntheticManifest(11);

    assert.deepEqual(validateManifest(manifest).errors, [], "the stager contract");
    assert.ok(validateManifest(manifest).clips.length >= 11);

    const validated = validateHighlightsManifest(manifest);

    assert.equal(validated.ok, true);
    assert.equal(validated.clips.length, 11);
    assert.deepEqual(validated.omissions, []);
  });

  it("accepts more than six and small libraries without padding", () => {
    for (const size of [1, 2, 3, 7]) {
      resetVisitSelection();

      const validated = validateHighlightsManifest(syntheticManifest(size));

      assert.equal(validated.ok, true, `size ${size} validates`);
      assert.equal(validated.clips.length, size);

      const selection = selectForVisit(validated.clips);

      assert.equal(selection.length, Math.min(DISPLAY_LIMIT, size), `size ${size} selection`);
      assert.equal(new Set(selection.map((clip) => clip.id)).size, selection.length);
    }

    resetVisitSelection();
  });

  it("selects four distinct clips per visit and keeps them stable across navigation", () => {
    resetVisitSelection();

    const validated = validateHighlightsManifest(syntheticManifest(11));
    const selection = selectForVisit(validated.clips);

    assert.equal(selection.length, DISPLAY_LIMIT);
    assert.equal(new Set(selection.map((clip) => clip.id)).size, 4);

    // Navigation (home -> events -> home) must not reshuffle the visit.
    assert.deepEqual(
      selectForVisit(validated.clips).map((clip) => clip.id),
      selection.map((clip) => clip.id),
    );

    resetVisitSelection();
  });

  it("downloads at most four unique clips per visit, even looping or tab-switching", async () => {
    resetVisitSelection();
    resetClipCache();

    const validated = validateHighlightsManifest(syntheticManifest(11));
    const selection = selectForVisit(validated.clips);

    const fetchedMp4 = [];
    const fetchedPoster = [];
    let objectUrls = 0;

    // No maxEntries passed: the cache must default to the display limit.
    const cache = createClipCache({
      fetchImpl: async (input) => {
        if (input.endsWith(".mp4")) fetchedMp4.push(input);
        else fetchedPoster.push(input);

        return { ok: true, status: 200, blob: async () => ({}) };
      },
      createObjectURL: () => `blob:kw-${(objectUrls += 1)}`,
      revokeObjectURL: () => {},
    });

    // Two full loops of the same four, then a tab-switch re-get of the first.
    for (let pass = 0; pass < 2; pass += 1) {
      for (const clip of selection) await cache.get(clip);
    }
    await cache.get(selection[0]);

    assert.equal(fetchedMp4.length, 4, "one fetch per selected clip, never re-downloaded");
    assert.equal(new Set(fetchedMp4).size, 4);
    assert.equal(fetchedPoster.length, 4);
    assert.equal(cache.size, 4);

    const untouched = validated.clips.filter(
      (clip) => !selection.some((picked) => picked.id === clip.id),
    );

    assert.equal(untouched.length, 7);

    for (const clip of untouched) {
      assert.equal(fetchedMp4.includes(clip.mp4), false, `no prefetch of ${clip.id}`);
      assert.equal(fetchedPoster.includes(clip.poster), false);
    }

    resetClipCache();
    resetVisitSelection();
  });

  it("never prefetches the rest of a small library either", async () => {
    resetVisitSelection();
    resetClipCache();

    const validated = validateHighlightsManifest(syntheticManifest(3));
    const selection = selectForVisit(validated.clips);
    const fetched = [];
    const cache = createClipCache({
      fetchImpl: async (input) => {
        fetched.push(input);

        return { ok: true, status: 200, blob: async () => ({}) };
      },
      createObjectURL: () => `blob:kw-${Math.random()}`,
      revokeObjectURL: () => {},
    });

    for (const clip of selection) await cache.get(clip);
    await cache.get(selection[0]);

    assert.equal(fetched.length, 6, "3 clips × (mp4 + poster), nothing else");

    for (const clip of validated.clips) {
      if (selection.some((picked) => picked.id === clip.id)) continue;

      assert.equal(fetched.includes(clip.mp4), false);
      assert.equal(fetched.includes(clip.poster), false);
    }

    resetClipCache();
    resetVisitSelection();
  });
});

// ---------------------------------------------------------------------------
// Clip cache default fetch path (the production call shape)
// ---------------------------------------------------------------------------

describe("clip cache default fetch path", () => {
  const CLIP = {
    id: "default-path-clip",
    mp4: "media/highlights/bb12/default-path-clip.mp4",
    poster: "media/highlights/bb12/default-path-clip.webp",
  };

  function objectUrlStubs() {
    let created = 0;

    return {
      createObjectURL: () => `blob:kw-default-path-${(created += 1)}`,
      revokeObjectURL: () => {},
    };
  }

  it("getClipCache() without fetchImpl fetches through the global fetch", async () => {
    resetClipCache();

    const originalFetch = globalThis.fetch;
    const requested = [];

    globalThis.fetch = async (input) => {
      requested.push(input);

      return { ok: true, status: 200, blob: async () => ({ byteLength: 1 }) };
    };

    try {
      // The exact production call shape: Home.tsx calls getClipCache() with
      // no options, so this default path is what the browser exercises.
      const cache = getClipCache(objectUrlStubs());

      const entry = await cache.get(CLIP);

      assert.deepEqual(requested, [CLIP.mp4, CLIP.poster], "mp4 then poster via global fetch");
      assert.equal(entry.mp4Url, "blob:kw-default-path-1");
      assert.equal(entry.posterUrl, "blob:kw-default-path-2");
      assert.equal(cache.has(CLIP.mp4), true);

      // Looping back or revisiting serves the cache — no re-download.
      const repeat = await cache.get(CLIP);

      assert.equal(repeat, entry);
      assert.deepEqual(requested, [CLIP.mp4, CLIP.poster]);

      cache.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      resetClipCache();
    }
  });

  it("getClipCache shares one visit-scoped instance until reset", () => {
    resetClipCache();

    const first = getClipCache(objectUrlStubs());
    const second = getClipCache(objectUrlStubs());

    assert.equal(first, second, "the visit keeps one shared cache");

    resetClipCache();

    const afterReset = getClipCache(objectUrlStubs());

    assert.notEqual(afterReset, first, "a reset starts a fresh visit cache");

    resetClipCache();
  });

  it("the home player consumes the visit-scoped shared cache", async () => {
    const home = await readFile(join(REPO_ROOT, "src", "home", "Home.tsx"), "utf8");

    assert.match(
      home,
      /getClipCache\(/,
      "Home must use the shared visit cache so the default fetch path is what plays",
    );
  });
});

// ---------------------------------------------------------------------------
// Preflight runbook
// ---------------------------------------------------------------------------

describe("preflight runbook", () => {
  const docPath = join(REPO_ROOT, "docs", "kw", "integration.md");

  it("documents the required offline preflight sequence and release gate", async () => {
    const doc = await readFile(docPath, "utf8");

    assert.match(doc, /npm ci/);
    assert.match(doc, /npm test/);
    assert.match(doc, /npm run build/);
    assert.match(doc, /node tools\/kw\/stage\.mjs/);
    assert.match(doc, /--media/);
    assert.match(doc, /--dist/);
    assert.match(doc, /--out/);
    assert.match(doc, /python3 -m http\.server/, "local Pages artifact preview");
    assert.match(doc, /outside the guest/i, "the release check runs outside the guest");
    assert.match(doc, /BB12/, "the first release may use the prepared BB12 bundle");
    assert.match(doc, /320px/, "cross-device range");
    assert.match(doc, /four unique clip downloads/, "per-visit download budget");
  });

  it("only references tooling that exists in the repo", async () => {
    const doc = await readFile(docPath, "utf8");

    for (const tool of ["tools/kw/stage.mjs", "tools/kw-photos/prepare-thumbnails.mjs"]) {
      assert.ok(doc.includes(tool), `the runbook references ${tool}`);
      await stat(join(REPO_ROOT, tool));
    }
  });
});