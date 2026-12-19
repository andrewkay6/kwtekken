import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DISPLAY_LIMIT,
  MAX_CONSECUTIVE_SKIPS,
  MAX_CLIP_SECONDS,
  canPlaySound,
  createClipCache,
  createClipRotation,
  loadHighlightsManifest,
  resetClipCache,
  resetHighlightsManifest,
  resetVisitSelection,
  selectForVisit,
  selectHighlights,
  shouldAutoPlayMedia,
  validateHighlightsManifest,
  watchMatchUrl,
} from "../src/home/highlights.mjs";
import {
  describeNextUp,
  eventLocationText,
  formatEventDateParts,
  isUpcomingStart,
  latestAlbum,
  startggRegistrationUrl,
} from "../src/home/eventPanel.mjs";

// ---------------------------------------------------------------------------
// Fixtures (all synthetic; nothing here ships)
// ---------------------------------------------------------------------------

function clipFixture(overrides = {}) {
  return {
    id: "game-1",
    players: [
      { tag: "Left", character: "Asuka" },
      { tag: "Right", character: null },
    ],
    round: "Winners Final",
    videoId: "Example1234",
    startSeconds: 12.5,
    durationSeconds: 8,
    mp4: "media/highlights/demo/game-1.mp4",
    poster: "media/highlights/demo/game-1.webp",
    bytes: 123456,
    ...overrides,
  };
}

function manifestFixture(clips, extra = {}) {
  return {
    version: 1,
    event: { id: "bb-demo", name: "Demo Brawl", date: "2026-12-03" },
    clips,
    ...extra,
  };
}

function uniqueVideoId(index) {
  // 11 YouTube-safe characters, distinct per index.
  return `${String(index).padStart(2, "0")}abcdefghi`;
}

// A library of `count` distinct match clips, BB12-style (11 eligible, no cap).
function libraryFixture(count, version = "demo") {
  return Array.from({ length: count }, (_, index) =>
    clipFixture({
      id: `game-${index + 1}`,
      players: [
        { tag: `Player${(index % 4) + 1}`, character: index % 2 === 0 ? "Asuka" : null },
        { tag: `Player${((index + 1) % 4) + 1}`, character: "Yoshi" },
      ],
      videoId: uniqueVideoId(index),
      mp4: `media/highlights/${version}/game-${index + 1}.mp4`,
      poster: `media/highlights/${version}/game-${index + 1}.webp`,
      bytes: 750_000 + index,
    }),
  );
}

// Deterministic injected RNG (mulberry32) so selection tests are reproducible.
function seededRng(seed) {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function manifestFetch(data, calls = []) {
  return async (url) => {
    calls.push(url);

    return { ok: true, status: 200, json: async () => data };
  };
}

function objectUrlFactory() {
  const urls = {
    created: [],
    revoked: [],
    next: 0,
    createObjectURL: null,
    revokeObjectURL: null,
  };

  urls.createObjectURL = () => {
    const url = `blob:fake/${urls.next}`;

    urls.next += 1;
    urls.created.push(url);

    return url;
  };

  urls.revokeObjectURL = (url) => {
    urls.revoked.push(url);
  };

  return urls;
}

function assetFetch(calls = []) {
  return async (url) => {
    calls.push(url);

    return { ok: true, status: 200, blob: async () => ({ requestedFrom: url }) };
  };
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

describe("highlights manifest validation", () => {
  it("accepts the documented interchange shape", () => {
    const result = validateHighlightsManifest(
      manifestFixture([clipFixture()]),
    );

    assert.equal(result.ok, true);
    assert.equal(result.reason, null);
    assert.equal(result.clips.length, 1);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.omissions, []);
    assert.deepEqual(result.event, { name: "Demo Brawl" });
  });

  it("accepts an 11-clip BB12 library with no six-clip cap", () => {
    const clips = libraryFixture(11);
    const result = validateHighlightsManifest(manifestFixture(clips));

    assert.equal(result.ok, true);
    assert.equal(result.clips.length, 11, "all 11 distinct match clips are eligible");
    assert.deepEqual(result.omissions, []);
  });

  it("accepts one-clip and other small libraries", () => {
    for (const count of [1, 2, 3, 5, 6, 7]) {
      const result = validateHighlightsManifest(manifestFixture(libraryFixture(count)));

      assert.equal(result.ok, true, `library of ${count}`);
      assert.equal(result.clips.length, count);
    }
  });

  it("normalises clips to known fields only", () => {
    const result = validateHighlightsManifest(
      manifestFixture([
        clipFixture({
          id: "trimmed",
          players: [
            { tag: "A", character: "Asuka", extra: "dropped" },
            { tag: "B" }, // character key absent is tolerated as null
          ],
          notes: "dropped",
        }),
      ]),
    );

    assert.equal(result.ok, true);

    const [clip] = result.clips;

    assert.deepEqual(Object.keys(clip).sort(), [
      "bytes",
      "durationSeconds",
      "id",
      "mp4",
      "players",
      "poster",
      "round",
      "startSeconds",
      "version",
      "videoId",
    ]);
    assert.deepEqual(clip.players, [
      { tag: "A", character: "Asuka" },
      { tag: "B", character: null },
    ]);
  });

  it("tolerates extra bundle keys and a missing event without failing", () => {
    const result = validateHighlightsManifest(
      manifestFixture(libraryFixture(2), { notes: "curator notes are ignored" }),
    );

    assert.equal(result.ok, true);

    const withoutEvent = validateHighlightsManifest({
      version: 1,
      clips: libraryFixture(2),
    });

    assert.equal(withoutEvent.ok, true);
    assert.equal(withoutEvent.event, null);
  });

  it("rejects absent, empty and malformed payloads without throwing", () => {
    const bad = [
      undefined,
      null,
      42,
      "highlights",
      [],
      [clipFixture()],
      {},
      { clips: null },
      { clips: {} },
      { clips: [] },
      { clips: "nope" },
    ];

    for (const payload of bad) {
      const result = validateHighlightsManifest(payload);

      assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(payload)?.slice(0, 20)}`);
      assert.deepEqual(result.clips, []);
      assert.ok(result.errors.length > 0);
      assert.ok(
        result.omissions.every((omission) => typeof omission.reason === "string" && omission.reason !== ""),
        "every rejection records a reason",
      );
    }
  });

  it("reports an empty clip list distinctly from invalid structure", () => {
    const empty = validateHighlightsManifest(manifestFixture([]));

    assert.equal(empty.ok, false);
    assert.equal(empty.reason, "empty");

    const missing = validateHighlightsManifest({ version: 1 });

    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "invalid");
  });

  it("omits clips that fail a rule and records the reason", () => {
    const badClips = [
      clipFixture({ id: "bad-video", videoId: "too-short" }),
      clipFixture({ id: "bad-video-2", videoId: "way-too-long-video" }),
      clipFixture({ id: "bad-start", startSeconds: -1 }),
      clipFixture({ id: "bad-start-type", startSeconds: "12" }),
      clipFixture({ id: "bad-duration-zero", durationSeconds: 0 }),
      clipFixture({ id: "bad-duration-long", durationSeconds: MAX_CLIP_SECONDS + 0.1 }),
      clipFixture({ id: "bad-bytes", bytes: 0 }),
      clipFixture({ id: "bad-bytes-fraction", bytes: 1.5 }),
      clipFixture({ id: "no-players", players: undefined }),
      clipFixture({ id: "one-player", players: [{ tag: "Only", character: null }] }),
      clipFixture({
        id: "three-players",
        players: [
          { tag: "A", character: null },
          { tag: "B", character: null },
          { tag: "C", character: null },
        ],
      }),
      clipFixture({ id: "blank-tag", players: [{ tag: "  ", character: null }, { tag: "B", character: null }] }),
      clipFixture({
        id: "blank-character",
        players: [
          { tag: "A", character: "" },
          { tag: "B", character: null },
        ],
      }),
      clipFixture({ id: "control-char", round: "Winners\u0000 Final" }),
      clipFixture({ id: "url-in-tag", players: [{ tag: "see https://x.io", character: null }, { tag: "B", character: null }] }),
      clipFixture({ id: "blank-round", round: "" }),
      clipFixture({ id: "bad-mp4", mp4: "media/highlights/demo/game-1.exe" }),
      clipFixture({ id: "bad-poster", poster: "media/highlights/demo/game-1.gif" }),
    ];

    const result = validateHighlightsManifest(manifestFixture([clipFixture(), ...badClips]));

    assert.equal(result.ok, true, "the one valid clip still plays");
    assert.equal(result.clips.length, 1);
    assert.equal(result.clips[0].id, "game-1");
    assert.equal(result.omissions.length, badClips.length);

    for (const omission of result.omissions) {
      assert.ok(typeof omission.ref === "string" && omission.ref !== "");
      assert.ok(typeof omission.reason === "string" && omission.reason !== "", "reason is recorded");
    }
  });

  it("never accepts a full broadcast as a clip", () => {
    const result = validateHighlightsManifest(
      manifestFixture([
        clipFixture({ id: "broadcast", durationSeconds: 4 * 60 * 60 }),
      ]),
    );

    assert.equal(result.ok, false);
    assert.match(result.omissions[0].reason, /broadcast|durationSeconds/);
  });

  it("rejects traversal, schemes, queries, fragments and unsafe segments", () => {
    const badPaths = [
      { mp4: "../media/highlights/demo/x.mp4" },
      { mp4: "/media/highlights/demo/x.mp4" },
      { mp4: "https://evil.example/x.mp4" },
      { mp4: "media\\highlights\\demo\\x.mp4" },
      { mp4: "media/highlights/demo/x.mp4?raw=1" },
      { mp4: "media/highlights/demo/x.mp4#fragment" },
      { mp4: "media/highlights/.hidden/x.mp4" },
      { mp4: "media/videos/demo/x.mp4" },
      { mp4: "media/highlights/x.mp4" },
      { poster: "media/highlights/demo/x.svg" },
      { poster: "/media/highlights/demo/x.webp" },
      { poster: "media/highlights/demo/../../x.webp" },
    ];

    for (const overrides of badPaths) {
      const result = validateHighlightsManifest(
        manifestFixture([clipFixture(overrides)]),
      );

      assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(overrides)}`);
      assert.equal(result.omissions.length, 1);
      assert.ok(result.omissions[0].reason.length > 0);
    }
  });

  it("omits duplicate ids and video ids, keeping the bundle playable", () => {
    // Duplicates are a broken bundle signal: the later clip is omitted with a
    // recorded reason, and any fully valid clips still play.
    const duplicateId = validateHighlightsManifest(
      manifestFixture([clipFixture({ id: "same" }), clipFixture({ id: "same" })]),
    );

    assert.equal(duplicateId.ok, true);
    assert.equal(duplicateId.clips.length, 1);
    assert.equal(duplicateId.omissions.length, 1);
    assert.equal(duplicateId.omissions[0].ref, "same");
    assert.match(duplicateId.omissions[0].reason, /duplicates/);

    const duplicateVideo = validateHighlightsManifest(
      manifestFixture([
        clipFixture({ id: "a", videoId: "Example1234" }),
        clipFixture({ id: "b", videoId: "Example1234" }),
      ]),
    );

    assert.equal(duplicateVideo.ok, true);
    assert.equal(duplicateVideo.clips.length, 1);
    assert.equal(duplicateVideo.clips[0].id, "a");
    assert.match(duplicateVideo.omissions[0].reason, /videoId/);

    const duplicateMp4 = validateHighlightsManifest(
      manifestFixture([
        clipFixture({ id: "a" }),
        clipFixture({ id: "b", videoId: uniqueVideoId(90), poster: "media/highlights/demo/game-2.webp" }),
      ]),
    );

    assert.equal(duplicateMp4.ok, true, "the second clip is omitted, the first still plays");
    assert.equal(duplicateMp4.clips.length, 1);
    assert.match(duplicateMp4.omissions[0].reason, /reused/);

    const duplicatePoster = validateHighlightsManifest(
      manifestFixture([
        clipFixture({ id: "a" }),
        clipFixture({ id: "b", videoId: uniqueVideoId(91), mp4: "media/highlights/demo/game-2.mp4" }),
      ]),
    );

    assert.equal(duplicatePoster.ok, true);
    assert.equal(duplicatePoster.clips.length, 1);
    assert.match(duplicatePoster.omissions[0].reason, /poster reused/);
  });

  it("rejects a bundle whose clips mix highlight versions", () => {
    const result = validateHighlightsManifest(
      manifestFixture([
        clipFixture({ id: "a", mp4: "media/highlights/v1/a.mp4", poster: "media/highlights/v1/a.webp" }),
        clipFixture({
          id: "b",
          videoId: uniqueVideoId(90),
          mp4: "media/highlights/v2/b.mp4",
          poster: "media/highlights/v2/b.webp",
        }),
      ]),
    );

    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid");
    assert.ok(result.errors.some((error) => /version/i.test(error)));
  });

  it("degrades a malformed event label to null instead of failing the bundle", () => {
    const clips = libraryFixture(1);
    const malformedEvents = [
      undefined, // key absent
      null,
      "Demo Brawl",
      { name: "" },
      { name: 42 },
      { name: "http://evil.example" },
      { name: "bad\u0007name" },
    ];

    for (const event of malformedEvents) {
      const manifest = { version: 1, clips };

      if (event !== undefined) manifest.event = event;

      const result = validateHighlightsManifest(manifest);

      assert.equal(result.ok, true);
      assert.equal(result.event, null);
    }
  });

  it("trims a padded event label", () => {
    const result = validateHighlightsManifest(
      manifestFixture(libraryFixture(1), { event: { id: "bb-demo", name: "  Demo Brawl  ", date: "2026-12-03" } }),
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.event, { name: "Demo Brawl" });
  });

  it("keeps a valid trimmed event label", () => {
    const result = validateHighlightsManifest({
      version: 1,
      event: { id: "bb-demo", name: "Demo Brawl", date: "2026-12-03" },
      clips: libraryFixture(1),
    });

    assert.deepEqual(result.event, { name: "Demo Brawl" });
  });
});

// ---------------------------------------------------------------------------
// Watch link generation (link offsets)
// ---------------------------------------------------------------------------

describe("watch full match links", () => {
  it("opens the full match without the preview timestamp", () => {
    assert.equal(watchMatchUrl("Example1234"), "https://www.youtube.com/watch?v=Example1234");
  });

  it("refuses to guess a link for unverified input", () => {
    for (const videoId of ["short", "way-to-long-id", "has space!!", "", null, undefined, 42, "Example1234!"]) {
      assert.equal(watchMatchUrl(videoId), null, `expected null for id ${String(videoId)}`);
    }

  });
});

// ---------------------------------------------------------------------------
// Per-visit selection
// ---------------------------------------------------------------------------

describe("highlights selection", () => {
  it("caps the display at four but never caps the library", () => {
    assert.equal(selectHighlights(libraryFixture(11), { rng: seededRng(1) }).length, DISPLAY_LIMIT);
    assert.equal(selectHighlights(libraryFixture(11), { count: 4, rng: seededRng(1) }).length, 4);
    assert.equal(selectHighlights(libraryFixture(2), { rng: seededRng(1) }).length, 2);
    assert.equal(selectHighlights(libraryFixture(1), { rng: seededRng(1) }).length, 1);
  });

  it("is deterministic with an injected RNG", () => {
    const clips = libraryFixture(11);
    const first = selectHighlights(clips, { rng: seededRng(42) });
    const second = selectHighlights(clips, { rng: seededRng(42) });

    assert.deepEqual(first.map((clip) => clip.id), second.map((clip) => clip.id));

    const firstPicks = new Set();

    for (let seed = 0; seed < 20; seed += 1) {
      firstPicks.add(selectHighlights(clips, { rng: seededRng(seed) })[0].id);
    }

    assert.ok(firstPicks.size >= 2, "different seeds shuffle differently");
  });

  it("gives every clip a fair first-choice chance", () => {
    const clips = libraryFixture(6);
    const firstPicks = new Set();

    for (let seed = 0; seed < 200; seed += 1) {
      firstPicks.add(selectHighlights(clips, { rng: seededRng(seed) })[0].id);
    }

    assert.deepEqual(
      [...firstPicks].sort(),
      clips.map((clip) => clip.id).sort(),
      "every clip is eligible for the first slot",
    );
  });

  it("keeps every clip eligible when the display limit reaches the library", () => {
    const clips = libraryFixture(3);
    const selection = selectHighlights(clips, { count: 4, rng: seededRng(5) });

    assert.deepEqual(
      selection.map((clip) => clip.id).sort(),
      clips.map((clip) => clip.id).sort(),
    );
    assert.equal(new Set(selection.map((clip) => clip.id)).size, selection.length, "no duplicates");
  });

  it("favours player variety across the selection", () => {
    // Three player pairs, three matches each: a four-clip selection should
    // cover at least six distinct tags (three pairs' worth).
    const pairs = [
      ["A1", "A2"],
      ["B1", "B2"],
      ["C1", "C2"],
    ];
    const clips = [];

    pairs.forEach((pair, pairIndex) => {
      for (let match = 0; match < 3; match += 1) {
        const index = pairIndex * 3 + match;

        clips.push(
          clipFixture({
            id: `pair-${pairIndex}-match-${match}`,
            players: [
              { tag: pair[0], character: null },
              { tag: pair[1], character: null },
            ],
            videoId: uniqueVideoId(index),
            mp4: `media/highlights/demo/pair-${pairIndex}-match-${match}.mp4`,
            poster: `media/highlights/demo/pair-${pairIndex}-match-${match}.webp`,
          }),
        );
      }
    });

    for (let seed = 0; seed < 30; seed += 1) {
      const selection = selectHighlights(clips, { rng: seededRng(seed) });
      const tags = new Set(selection.flatMap((clip) => clip.players.map((player) => player.tag)));

      assert.ok(tags.size >= 6, `seed ${seed}: expected >= 6 distinct tags, got ${tags.size}`);
    }
  });

  it("does not starve an under-represented player", () => {
    // Five clips feature X and only three feature Z: both groups must still
    // appear in every four-clip selection.
    const clips = [];

    for (let index = 0; index < 8; index += 1) {
      const featured = index < 5 ? ["X1", "X2"] : ["Z1", "Z2"];

      clips.push(
        clipFixture({
          id: `clip-${index}`,
          players: [
            { tag: featured[0], character: null },
            { tag: featured[1], character: null },
          ],
          videoId: uniqueVideoId(index),
          mp4: `media/highlights/demo/clip-${index}.mp4`,
          poster: `media/highlights/demo/clip-${index}.webp`,
        }),
      );
    }

    for (let seed = 0; seed < 30; seed += 1) {
      const tags = new Set(
        selectHighlights(clips, { rng: seededRng(seed) }).flatMap((clip) =>
          clip.players.map((player) => player.tag),
        ),
      );

      assert.ok(tags.has("X1"), `seed ${seed}: X group missing`);
      assert.ok(tags.has("Z1"), `seed ${seed}: Z group missing`);
    }
  });

  it("returns nothing for an empty or malformed library", () => {
    assert.deepEqual(selectHighlights([], { rng: seededRng(1) }), []);
    assert.deepEqual(selectHighlights(null, { rng: seededRng(1) }), []);
    assert.deepEqual(selectHighlights([null, 42, {}], { rng: seededRng(1) }), []);
  });
});

describe("per-visit selection stability", () => {
  it("shuffles once per visit and stays stable during navigation", () => {
    resetVisitSelection();

    const clips = libraryFixture(6);
    const first = selectForVisit(clips, { rng: seededRng(7) });
    const afterNavigation = selectForVisit(clips, { rng: seededRng(99) });

    assert.equal(first, afterNavigation, "the same selection object survives navigation");
    assert.equal(first.length, DISPLAY_LIMIT);
  });

  it("reshuffles deterministically after a reset with the same seed", () => {
    resetVisitSelection();

    const clips = libraryFixture(6);
    const before = selectForVisit(clips, { rng: seededRng(11) }).map((clip) => clip.id);

    resetVisitSelection();

    const after = selectForVisit(clips, { rng: seededRng(11) }).map((clip) => clip.id);

    assert.deepEqual(after, before, "a new visit with the same seed reproduces the shuffle");
  });

  it("reshuffles when a genuinely different library arrives", () => {
    resetVisitSelection();

    const first = selectForVisit(libraryFixture(6), { rng: seededRng(3) });
    const second = selectForVisit(libraryFixture(5, "other"), { rng: seededRng(3) });

    assert.notEqual(first, second);
    assert.equal(second.length, Math.min(DISPLAY_LIMIT, 5));
    assert.ok(
      second.every((clip) => clip.mp4.startsWith("media/highlights/other/")),
      "the new selection comes from the new library",
    );

    resetVisitSelection();
  });
});

// ---------------------------------------------------------------------------
// Playback rotation and transitions
// ---------------------------------------------------------------------------

describe("clip rotation", () => {
  it("advances and wraps forward and backward", () => {
    const rotation = createClipRotation(3);

    assert.equal(rotation.index, 0);
    assert.equal(rotation.playNext(), true);
    assert.equal(rotation.index, 1);
    rotation.playNext();
    assert.equal(rotation.index, 2);
    rotation.playNext();
    assert.equal(rotation.index, 0, "loops back to the first selection");
    rotation.playPrevious();
    assert.equal(rotation.index, 2, "previous wraps backwards");
  });

  it("loops the same selections over a full cycle", () => {
    const rotation = createClipRotation(4);

    for (let step = 0; step < 4; step += 1) rotation.playNext();

    assert.equal(rotation.index, 0);
    assert.equal(rotation.exhausted, false);
  });

  it("skips a failed clip when advancing", () => {
    const rotation = createClipRotation(4, { maxSkips: 5 });

    rotation.markFailed();
    assert.equal(rotation.index, 1, "moved past the failed clip");
    assert.equal(rotation.exhausted, false);

    rotation.markSucceeded();
    rotation.playNext();
    rotation.playNext();
    rotation.playNext();
    assert.equal(rotation.index, 1, "the full cycle skips the failed clip");
  });

  it("bounds consecutive errors before giving up", () => {
    const rotation = createClipRotation(4);

    rotation.markFailed();
    assert.equal(rotation.exhausted, false);
    rotation.markFailed();
    assert.equal(rotation.exhausted, true, `two consecutive errors hit the bound (${MAX_CONSECUTIVE_SKIPS})`);
    assert.equal(rotation.playNext(), false, "an exhausted rotation no longer moves");
  });

  it("resets the error budget after a success", () => {
    const rotation = createClipRotation(4, { maxSkips: 3 });

    rotation.markFailed();
    rotation.markSucceeded();
    rotation.markFailed();
    rotation.markSucceeded();
    rotation.markFailed();

    assert.equal(rotation.exhausted, false, "non-consecutive failures stay within budget");
  });

  it("exhausts when every clip has failed", () => {
    const rotation = createClipRotation(2, { maxSkips: 10 });

    rotation.markFailed();
    rotation.markFailed();

    assert.equal(rotation.exhausted, true);
  });

  it("restarts the only playable clip instead of dead-ending", () => {
    const rotation = createClipRotation(3, { maxSkips: 10 });

    rotation.markFailed(); // clip 0 fails -> index 1
    rotation.markSucceeded();
    rotation.markFailed(); // clip 1 fails -> index 2 (clips 0 and 1 failed)

    assert.equal(rotation.exhausted, false);
    assert.equal(rotation.index, 2);
    assert.equal(rotation.playNext(), true, "wraps onto the one playable clip");
    assert.equal(rotation.index, 2);
  });
});

// ---------------------------------------------------------------------------
// Asset cache: lazy, bounded, reused, cleaned up
// ---------------------------------------------------------------------------

describe("clip asset cache", () => {
  it("fetches a clip lazily, once, and reuses object URLs for repeats", async () => {
    const calls = [];
    const urls = objectUrlFactory();
    const cache = createClipCache({
      fetchImpl: assetFetch(calls),
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });
    const clip = libraryFixture(1)[0];

    const first = await cache.get(clip);
    const repeat = await cache.get(clip);

    assert.deepEqual(calls, [clip.mp4, clip.poster], "exactly one request per asset");
    assert.equal(first, repeat, "the same cached entry comes back");
    assert.equal(urls.created.length, 2);
    assert.equal(cache.size, 1);
    assert.equal(cache.has(clip.mp4), true);

    cache.dispose();

    assert.deepEqual(urls.revoked.sort(), urls.created.sort(), "teardown revokes every object URL");
    assert.equal(cache.size, 0);
  });

  it("deduplicates concurrent requests for the same clip", async () => {
    const calls = [];
    const urls = objectUrlFactory();
    const cache = createClipCache({
      fetchImpl: assetFetch(calls),
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });
    const clip = libraryFixture(1)[0];

    const [a, b] = await Promise.all([cache.get(clip), cache.get(clip)]);

    assert.equal(a, b);
    assert.equal(calls.length, 2, "mp4 + poster fetched once despite two callers");

    cache.dispose();
  });

  it("stays bounded and evicts the least recently used clip", async () => {
    const calls = [];
    const urls = objectUrlFactory();
    const cache = createClipCache({
      fetchImpl: assetFetch(calls),
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      maxEntries: 2,
    });
    const [clipA, clipB, clipC] = libraryFixture(3);

    await cache.get(clipA);
    await cache.get(clipB);
    await cache.get(clipA); // refreshes recency of A
    await cache.get(clipC); // evicts B (least recently used)

    assert.equal(cache.size, 2);
    assert.equal(cache.has(clipA.mp4), true);
    assert.equal(cache.has(clipC.mp4), true);
    assert.equal(cache.has(clipB.mp4), false);
    assert.ok(urls.revoked.includes(`blob:fake/2`), "the evicted clip's URLs are revoked");
    assert.equal(urls.revoked.length, 2);

    cache.dispose();
  });

  it("does not cache failed fetches and retries on the next get", async () => {
    let mode = "fail";
    const urls = objectUrlFactory();
    const cache = createClipCache({
      fetchImpl: async (url) => {
        if (mode === "fail") return { ok: false, status: 404 };

        return { ok: true, status: 200, blob: async () => ({ url }) };
      },
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });
    const clip = libraryFixture(1)[0];

    await assert.rejects(() => cache.get(clip));
    assert.equal(cache.has(clip.mp4), false);
    assert.equal(cache.size, 0);

    mode = "ok";

    const entry = await cache.get(clip);

    assert.ok(entry.mp4Url.startsWith("blob:"));
    assert.ok(entry.posterUrl.startsWith("blob:"));

    cache.dispose();
  });

  it("refuses further use after disposal", async () => {
    const urls = objectUrlFactory();
    const cache = createClipCache({
      fetchImpl: assetFetch(),
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });

    cache.dispose();
    cache.dispose(); // idempotent

    await assert.rejects(() => cache.get(libraryFixture(1)[0]), /disposed/);
    assert.deepEqual(urls.revoked, []);
  });
});

// ---------------------------------------------------------------------------
// Manifest loading and fallback tolerance
// ---------------------------------------------------------------------------

describe("highlights manifest loading", () => {
  it("loads and validates a healthy manifest, memoised for the visit", async () => {
    resetHighlightsManifest();

    const calls = [];
    const fetchImpl = manifestFetch(manifestFixture(libraryFixture(11)), calls);

    const first = await loadHighlightsManifest({ fetchImpl });
    const second = await loadHighlightsManifest({ fetchImpl, url: "somewhere-else.json" });

    assert.equal(first.ok, true);
    assert.equal(first.clips.length, 11);
    assert.equal(first, second, "the visit reuses the memoised result");
    assert.equal(calls.length, 1, "navigation never refetches the manifest");

    resetHighlightsManifest();
  });

  it("tolerates an absent manifest (network failure) with a stable reason", async () => {
    resetHighlightsManifest();

    const calls = [];
    const fetchImpl = async () => {
      calls.push("attempt");

      return { ok: false, status: 404 };
    };

    const first = await loadHighlightsManifest({ fetchImpl });
    const second = await loadHighlightsManifest({ fetchImpl });

    assert.equal(first.ok, false);
    assert.equal(first.reason, "network");
    assert.equal(first, second, "the fallback decision stays stable during the visit");
    assert.equal(calls.length, 1);

    resetHighlightsManifest();
  });

  it("tolerates a fetch that throws", async () => {
    resetHighlightsManifest();

    const result = await loadHighlightsManifest({
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "network");

    resetHighlightsManifest();
  });

  it("tolerates unparseable, empty and invalid payloads", async () => {
    const cases = [
      [{ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }, "parse"],
      [{ ok: true, status: 200, json: async () => manifestFixture([]) }, "empty"],
      [{ ok: true, status: 200, json: async () => ({ clips: "nope" }) }, "invalid"],
    ];

    for (const [response, expectedReason] of cases) {
      resetHighlightsManifest();

      const result = await loadHighlightsManifest({
        fetchImpl: async () => response,
      });

      assert.equal(result.ok, false);
      assert.equal(result.reason, expectedReason);
    }

    resetHighlightsManifest();
  });

  it("records omission reasons when some clips are unusable", async () => {
    resetHighlightsManifest();

    const clips = libraryFixture(3);
    clips[1] = clipFixture({ id: "broken", videoId: "nope", mp4: clips[1].mp4, poster: clips[1].poster });

    const result = await loadHighlightsManifest({
      fetchImpl: manifestFetch(manifestFixture(clips)),
    });

    assert.equal(result.ok, true);
    assert.equal(result.clips.length, 2);
    assert.equal(result.omissions.length, 1);
    assert.equal(result.omissions[0].ref, "broken");
    assert.ok(result.omissions[0].reason.includes("videoId"));

    resetHighlightsManifest();
  });
});

// ---------------------------------------------------------------------------
// Playback policy probes
// ---------------------------------------------------------------------------

describe("playback policy", () => {
  it("hides the sound control only when audio is definitively unavailable", () => {
    assert.equal(canPlaySound({ mozHasAudio: false }), false);
    assert.equal(canPlaySound({ mozHasAudio: true }), true);
    assert.equal(canPlaySound({ webkitAudioDecodedByteCount: 12 }), true);
    assert.equal(canPlaySound({}), true, "an inconclusive probe keeps sound available");
    assert.equal(canPlaySound(null), false);
    assert.equal(canPlaySound("video"), false);
  });

  it("withholds autoplay under save-data or reduced motion", () => {
    assert.equal(shouldAutoPlayMedia(), true);
    assert.equal(shouldAutoPlayMedia({ saveData: false, reducedMotion: false }), true);
    assert.equal(shouldAutoPlayMedia({ saveData: true }), false);
    assert.equal(shouldAutoPlayMedia({ reducedMotion: true }), false);
    assert.equal(shouldAutoPlayMedia({ saveData: true, reducedMotion: true }), false);
  });
});

// ---------------------------------------------------------------------------
// Next-event panel, expiry and fallbacks
// ---------------------------------------------------------------------------

describe("upcoming event validity", () => {
  it("treats the start instant as the expiry boundary", () => {
    const startAt = 1000; // Unix seconds

    assert.equal(isUpcomingStart(startAt, 999_999), true, "one millisecond before: upcoming");
    assert.equal(isUpcomingStart(startAt, 1_000_000), false, "at the start: expired");
    assert.equal(isUpcomingStart(startAt, 1_000_001), false);
  });

  it("rejects absent or malformed timestamps", () => {
    for (const startAt of [null, undefined, "1000", NaN, Infinity, {}, []]) {
      assert.equal(isUpcomingStart(startAt, 0), false, `expected false for ${String(startAt)}`);
    }
  });
});

describe("Toronto date parts", () => {
  it("renders winter dates in EST", () => {
    // 2026-01-15T18:00Z is 13:00 EST in Toronto.
    assert.deepEqual(formatEventDateParts(Date.UTC(2026, 0, 15, 18) / 1000), {
      weekday: "Thu",
      month: "Jan",
      day: "15",
    });
  });

  it("renders summer dates in EDT", () => {
    // 2026-07-15T17:30Z is 13:30 EDT in Toronto.
    assert.deepEqual(formatEventDateParts(Date.UTC(2026, 6, 15, 17, 30) / 1000), {
      weekday: "Wed",
      month: "Jul",
      day: "15",
    });
  });

  it("keeps the local day across the UTC midnight line", () => {
    // 04:59 UTC is still 23:59 the previous day in Toronto (EST).
    const beforeMidnight = Date.UTC(2026, 11, 18, 4, 59) / 1000;
    const afterMidnight = Date.UTC(2026, 11, 18, 5, 0) / 1000;

    assert.equal(formatEventDateParts(beforeMidnight).day, "17");
    assert.equal(formatEventDateParts(afterMidnight).day, "18");
  });

  it("holds the date on the DST switch morning", () => {
    // 06:59 UTC on 2026-03-08 is 01:59 EST, still March 8 in Toronto.
    assert.deepEqual(formatEventDateParts(Date.UTC(2026, 2, 8, 6, 59) / 1000), {
      weekday: "Sun",
      month: "Mar",
      day: "8",
    });
  });

  it("renders the real BB13 start as a Thursday evening in Toronto", () => {
    // public/events.json pins Basement Brawl #13 at 2026-12-17T23:30Z.
    assert.deepEqual(formatEventDateParts(1797550200), {
      weekday: "Thu",
      month: "Dec",
      day: "17",
    });
  });

  it("returns empty parts for absent or invalid input", () => {
    const empty = { weekday: "", month: "", day: "" };

    for (const startAt of [null, undefined, "x", NaN, Infinity, {}]) {
      assert.deepEqual(formatEventDateParts(startAt), empty);
    }
  });
});

describe("event location and registration", () => {
  it("prefers the venue and falls back to city and region", () => {
    assert.equal(
      eventLocationText({ venueAddress: "17 Benton St", city: "Kitchener", region: "ON" }),
      "17 Benton St",
    );
    assert.equal(eventLocationText({ venueAddress: "  ", city: "Kitchener", region: "ON" }), "Kitchener, ON");
    assert.equal(eventLocationText({ venueAddress: "", city: "", region: "ON" }), "ON");
    assert.equal(eventLocationText({ venueAddress: "", city: "", region: "" }), "");
    assert.equal(eventLocationText(null), "");
  });

  it("verifies start.gg registration links and refuses everything else", () => {
    const valid = "https://www.start.gg/tournament/basement-brawl-13-caf-edition/details";

    assert.equal(startggRegistrationUrl(valid), valid);
    assert.equal(startggRegistrationUrl("https://start.gg/x"), "https://start.gg/x");
    assert.equal(startggRegistrationUrl("http://www.start.gg/x"), null, "http is not a verified link");
    assert.equal(startggRegistrationUrl("https://start.gg.evil.example/x"), null, "lookalike host");
    assert.equal(startggRegistrationUrl("https://evil.example/start.gg"), null);
    assert.equal(startggRegistrationUrl("javascript:alert(1)"), null);
    assert.equal(startggRegistrationUrl("not a url"), null);
    assert.equal(startggRegistrationUrl(""), null);
    assert.equal(startggRegistrationUrl(null), null);
  });
});

describe("latest photo album", () => {
  it("picks the lowest order and breaks ties by listing order", () => {
    const albums = [
      { id: "bb-10", title: "BB 10", order: 5 },
      { id: "bb-13", title: "BB 13", description: "December 17, 2026", order: 0 },
      { id: "bb-12", title: "BB 12", order: 1 },
    ];

    assert.deepEqual(latestAlbum(albums), {
      id: "bb-13",
      title: "BB 13",
      description: "December 17, 2026",
    });

    const tie = [{ id: "first", order: 2 }, { id: "second", order: 2 }];

    assert.equal(latestAlbum(tie).id, "first");
  });

  it("skips malformed entries and tolerates absent input", () => {
    assert.equal(latestAlbum([]), null);
    assert.equal(latestAlbum(null), null);
    assert.equal(latestAlbum(undefined), null);
    assert.equal(latestAlbum([null, 42, { order: 1 }, { id: "ok", order: "x" }]), null);

    const fallbacks = latestAlbum([{ id: "no-title", order: 1 }]);

    assert.deepEqual(fallbacks, { id: "no-title", title: "no-title", description: "" });
  });
});

describe("next-up panel", () => {
  const albums = [
    { id: "bb-13", title: "Basement Brawl 13", description: "December 17, 2026", order: 0 },
    { id: "bb-12", title: "Basement Brawl 12", order: 1 },
  ];
  const tournament = {
    name: "Demo Tournament",
    startAt: 2000,
    venueAddress: "17 Benton St",
    city: "Kitchener",
    region: "ON",
  };

  it("shows the real upcoming event with date, location, clock and registration", () => {
    const panel = describeNextUp({
      tournament,
      sourceUrl: "https://www.start.gg/tournament/demo/details",
      albums,
      nowMs: 1_000_000,
    });

    assert.equal(panel.kind, "event");
    assert.equal(panel.name, "Demo Tournament");
    assert.equal(panel.location, "17 Benton St");
    assert.equal(panel.startAt, 2000);
    assert.deepEqual(panel.date, { weekday: "Wed", month: "Dec", day: "31" });
    assert.equal(panel.clock, "7:33 PM", "12-hour Toronto clock");
    assert.equal(panel.registerUrl, "https://www.start.gg/tournament/demo/details");
  });

  it("omits the registration button when the link is not verifiable", () => {
    const panel = describeNextUp({
      tournament,
      sourceUrl: "http://www.start.gg/tournament/demo/details",
      albums,
      nowMs: 1_000_000,
    });

    assert.equal(panel.kind, "event");
    assert.equal(panel.registerUrl, null);
  });

  it("falls back to the latest album the moment the event expires", () => {
    const atStart = describeNextUp({ tournament, sourceUrl: "", albums, nowMs: 2_000_000 });
    const afterStart = describeNextUp({ tournament, sourceUrl: "", albums, nowMs: 2_000_001 });
    const justBefore = describeNextUp({ tournament, sourceUrl: "", albums, nowMs: 1_999_999 });

    assert.equal(justBefore.kind, "event");
    assert.equal(atStart.kind, "album", "the start instant is already expired");
    assert.equal(afterStart.kind, "album");
    assert.equal(atStart.album.id, "bb-13");
  });

  it("falls back when the event is absent, nameless or undated", () => {
    for (const broken of [
      undefined,
      null,
      { ...tournament, name: "" },
      { ...tournament, name: "   " },
      { ...tournament, startAt: null },
      { ...tournament, startAt: "2000" },
    ]) {
      const panel = describeNextUp({ tournament: broken, sourceUrl: "", albums });

      assert.equal(panel.kind, "album", `expected the album fallback for ${JSON.stringify(broken)}`);
    }
  });

  it("reports none only when there is neither event nor album", () => {
    const panel = describeNextUp({ tournament: null, albums: [] });

    assert.equal(panel.kind, "none");
    assert.equal(describeNextUp({}).kind, "none");
  });
});

// ---------------------------------------------------------------------------
// Cross-module regression: the shared cache survives a full load cycle
// ---------------------------------------------------------------------------

describe("home highlights integration", () => {
  it("validates, selects and rotates a loaded library end to end", async () => {
    resetHighlightsManifest();
    resetVisitSelection();
    resetClipCache();

    const result = await loadHighlightsManifest({
      fetchImpl: manifestFetch(manifestFixture(libraryFixture(11))),
    });

    assert.equal(result.ok, true);

    const selection = selectForVisit(result.clips, { rng: seededRng(2026) });

    assert.equal(selection.length, DISPLAY_LIMIT);
    assert.equal(new Set(selection.map((clip) => clip.id)).size, selection.length);

    const rotation = createClipRotation(selection.length);
    const visited = [rotation.index];

    for (let step = 0; step < selection.length; step += 1) {
      rotation.playNext();
      visited.push(rotation.index);
    }

    assert.equal(rotation.index, 0, "the loop returns to the first selection");
    assert.equal(new Set(visited).size, selection.length, "every selection is reached exactly once");

    for (const clip of selection) {
      assert.ok(watchMatchUrl(clip.videoId), "every clip links to its full match");
    }

    resetHighlightsManifest();
    resetVisitSelection();
    resetClipCache();
  });
});