// kw-archiveui: the Events page fidelity pass — the match list gating
// (matching, mismatched, missing and invalid event data), the group photo
// pick, the title split and the page sources. Offline only (node --test,
// builtins): the match list runs through the SAME shared highlights
// validator the browser uses, over synthetic contract-shaped libraries and
// the checked-in data, and the Events sources are guarded for the rules the
// page must keep (shared loader reuse, no mp4 requests, no embeds, no file
// URLs or host paths, the plain empty state).

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  archivedMatches,
  buildEventMatchList,
  buildEventModel,
  formatFullDateLabel,
  highlightsMatchEvent,
  normalizeEventName,
  pickGroupPhoto,
  splitEventTitle,
  validateArchive,
} from "../src/events/events.mjs";
import { validateHighlightsManifest, watchMatchUrl } from "../src/home/highlights.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

// Fixed clock: the checked-in feed (Basement Brawl #13) started
// 2026-12-17T23:30Z, so "2026-12-19" is deterministically after it.
const NOW_SECONDS = Math.floor(Date.parse("2026-12-19T00:00:00Z") / 1000);

const BB12_DETAIL = {
  id: "basement-brawl-12",
  name: "Basement Brawl 12",
  date: "2026-12-03",
  sourceUrl: null,
  vodPlaylistId: "PLHp_VskDIbds",
  photoSection: "basement-brawl-12",
  dateLabel: "Dec 3, 2026",
  hasResults: false,
  hasVod: true,
  hasPhotos: true,
};

const BB13_DETAIL = {
  id: "basement-brawl-13-caf-edition",
  name: "Basement Brawl #13 (CAFÉ EDITION)",
  date: "2026-12-17",
  sourceUrl: "https://www.start.gg/tournament/basement-brawl-13-caf-edition/details",
  vodPlaylistId: null,
  photoSection: "basement-brawl-13",
  dateLabel: "Dec 17, 2026",
  hasResults: true,
  hasVod: false,
  hasPhotos: true,
};

// ---------------------------------------------------------------------------
// Synthetic highlights libraries (contract-shaped, validated by the shared
// validator exactly like the production load)
// ---------------------------------------------------------------------------

function clipFixture(index) {
  const id = `match-${String(index).padStart(2, "0")}`;

  return {
    id,
    players: [
      { tag: `Player ${index}`, character: index % 2 === 0 ? "Paul" : null },
      { tag: `Rival ${index}`, character: null },
    ],
    round: "Winners Final",
    videoId: `vid${String(index).padStart(8, "0")}`,
    startSeconds: index * 30.5,
    durationSeconds: 6,
    mp4: `media/highlights/bb12/${id}.mp4`,
    poster: `media/highlights/bb12/${id}.webp`,
    bytes: 750_000,
  };
}

function manifestFixture(count, eventName = "Basement Brawl 12") {
  return {
    version: 1,
    event: { id: "bb12", name: eventName },
    clips: Array.from({ length: count }, (_, index) => clipFixture(index + 1)),
  };
}

function validatedFixture(count, eventName) {
  return validateHighlightsManifest(manifestFixture(count, eventName));
}

// ---------------------------------------------------------------------------
// Name normalization and event matching
// ---------------------------------------------------------------------------

describe("event name normalization", () => {
  it("folds case, punctuation and spacing without losing words", () => {
    assert.equal(normalizeEventName("Basement Brawl 12"), "basement brawl 12");
    assert.equal(normalizeEventName("Basement Brawl #12"), "basement brawl 12");
    assert.equal(normalizeEventName("  basement   BRAWL\t12  "), "basement brawl 12");
    assert.equal(normalizeEventName("Basement Brawl #13 (CAFÉ EDITION)"), "basement brawl 13 café edition");
  });

  it("returns the empty string for anything unusable", () => {
    for (const bad of [null, undefined, 42, {}, [], ""]) {
      assert.equal(normalizeEventName(bad), "", `expected "" for ${String(bad)}`);
    }
  });
});

describe("highlights ↔ event matching", () => {
  it("matches the same event across harmless name variants", () => {
    assert.equal(highlightsMatchEvent({ name: "Basement Brawl 12" }, { id: "basement-brawl-12", name: "Basement Brawl 12" }), true);
    assert.equal(highlightsMatchEvent({ name: "Basement Brawl #12" }, { id: "basement-brawl-12", name: "Basement Brawl 12" }), true);
    assert.equal(highlightsMatchEvent({ name: "BASEMENT BRAWL 12" }, { id: "basement-brawl-12", name: "basement brawl 12" }), true);
  });

  it("matches on two equal non-empty ids even when names differ", () => {
    assert.equal(highlightsMatchEvent({ id: "basement-brawl-12", name: "Old name" }, { id: "basement-brawl-12", name: "New name" }), true);
  });

  it("never matches a different event, an absent label or garbage", () => {
    assert.equal(highlightsMatchEvent({ name: "Basement Brawl #13 (CAFÉ EDITION)" }, BB12_DETAIL), false);
    assert.equal(highlightsMatchEvent({ name: "Synthetic BB12 Library" }, BB12_DETAIL), false);
    assert.equal(highlightsMatchEvent({ name: "" }, BB12_DETAIL), false, "an unlabelled manifest proves nothing");
    assert.equal(highlightsMatchEvent(null, BB12_DETAIL), false);
    assert.equal(highlightsMatchEvent(42, BB12_DETAIL), false);
    assert.equal(highlightsMatchEvent({ name: "Basement Brawl 12" }, null), false);
    assert.equal(highlightsMatchEvent({ name: "Basement Brawl 12" }, { id: "", name: "" }), false);
    assert.equal(highlightsMatchEvent({ id: "", name: "" }, { id: "", name: "Basement Brawl 12" }), false, "empty ids never match");
  });
});

// ---------------------------------------------------------------------------
// buildEventMatchList: the gate the detail page renders through
// ---------------------------------------------------------------------------

describe("buildEventMatchList — matching event", () => {
  it("publishes the complete validated library with the first clip featured", () => {
    const validated = validatedFixture(11);

    assert.equal(validated.ok, true, "the shared validator accepts the 11-clip library");

    const matchList = buildEventMatchList(BB12_DETAIL, validated);

    assert.ok(matchList);
    assert.equal(matchList.eventName, "Basement Brawl 12");
    assert.equal(matchList.featured, validated.clips[0], "featured is the library's first clip");
    assert.equal(matchList.matches.length, 11, "the full list is accessible — no display cap");
    assert.deepEqual(
      matchList.matches.map((clip) => clip.id),
      validated.clips.map((clip) => clip.id),
      "library order is preserved",
    );
    assert.ok(
      matchList.matches.includes(matchList.featured),
      "the featured match also appears in the list",
    );
  });

  it("works for a one-clip library and stays deterministic without mutating input", () => {
    const validated = validatedFixture(1);
    const before = JSON.stringify(validated);

    const first = buildEventMatchList(BB12_DETAIL, validated);
    const second = buildEventMatchList(BB12_DETAIL, validated);

    assert.ok(first);
    assert.equal(first.matches.length, 1);
    assert.deepEqual(first, second);
    assert.equal(JSON.stringify(validated), before, "the manifest is never mutated");
  });

  it("keeps the manifest's event label verbatim for the frame badge", () => {
    const matchList = buildEventMatchList(BB12_DETAIL, validatedFixture(2, "Basement Brawl #12"));

    assert.ok(matchList);
    assert.equal(matchList.eventName, "Basement Brawl #12");
  });

  it("every listed match yields a full YouTube watch link", () => {
    const matchList = buildEventMatchList(BB12_DETAIL, validatedFixture(11));

    assert.ok(matchList);

    for (const clip of matchList.matches) {
      const url = watchMatchUrl(clip.videoId);

      assert.match(
        url,
        /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/,
        `watch link for ${clip.id}`,
      );
      assert.equal(url, `https://www.youtube.com/watch?v=${clip.videoId}`);
    }
  });

  it("shows only the clips the shared validator accepted", () => {
    const manifest = manifestFixture(2);

    manifest.clips[1].videoId = "short"; // fails the 11-character rule

    const validated = validateHighlightsManifest(manifest);

    assert.equal(validated.ok, true, "one bad clip is omitted, not fatal");
    assert.equal(validated.clips.length, 1);
    assert.equal(validated.omissions.length, 1);

    const matchList = buildEventMatchList(BB12_DETAIL, validated);

    assert.ok(matchList);
    assert.equal(matchList.matches.length, 1, "a clip the validator dropped never rides along");
    assert.equal(matchList.matches[0].id, "match-01");
  });
});

describe("buildEventMatchList — mismatched, missing and invalid data", () => {
  it("refuses another event's library", () => {
    assert.equal(buildEventMatchList(BB12_DETAIL, validatedFixture(3, "Basement Brawl #13 (CAFÉ EDITION)")), null);
    assert.equal(buildEventMatchList(BB13_DETAIL, validatedFixture(3, "Synthetic BB12 Library")), null);
  });

  it("refuses a manifest with no event label (unattributed clips)", () => {
    const manifest = manifestFixture(2);

    delete manifest.event;

    const validated = validateHighlightsManifest(manifest);

    assert.equal(validated.ok, true);
    assert.equal(validated.event, null);
    assert.equal(buildEventMatchList(BB12_DETAIL, validated), null, "never fabricate attribution");
  });

  it("refuses not-ok results even when the name and clips look right", () => {
    for (const reason of ["network", "parse", "empty", "invalid"]) {
      const manifest = {
        ok: false,
        reason,
        event: { name: "Basement Brawl 12" },
        clips: validatedFixture(2).clips,
        omissions: [],
        errors: ["synthetic"],
      };

      assert.equal(buildEventMatchList(BB12_DETAIL, manifest), null, `reason ${reason}`);
    }
  });

  it("tolerates absent, empty and malformed manifests and details", () => {
    for (const manifest of [null, undefined, 42, "highlights", [], {}]) {
      assert.equal(buildEventMatchList(BB12_DETAIL, manifest), null, `manifest ${String(manifest)}`);
    }

    assert.equal(buildEventMatchList(BB12_DETAIL, { ok: true, event: { name: "Basement Brawl 12" }, clips: [] }), null);
    assert.equal(buildEventMatchList(BB12_DETAIL, { ok: true, event: { name: "Basement Brawl 12" } }), null);
    assert.equal(buildEventMatchList(BB12_DETAIL, { ok: true, event: { name: "Basement Brawl 12" }, clips: "nope" }), null);

    for (const detail of [null, undefined, 42, "event", {}, { id: "" }, { name: "Basement Brawl 12" }]) {
      assert.equal(buildEventMatchList(detail, validatedFixture(2)), null, `detail ${String(detail)}`);
    }
  });

  it("refuses a detail without a name it could prove", () => {
    const nameless = { ...BB12_DETAIL, name: "" };

    assert.equal(buildEventMatchList(nameless, validatedFixture(2)), null, "no name, no proof, no matches");
  });
});

// ---------------------------------------------------------------------------
// Checked-in data: the real archive, feed and the two event ids
// ---------------------------------------------------------------------------

describe("checked-in data integration", () => {
  async function readJson(name) {
    return JSON.parse(await readFile(join(REPO_ROOT, "public", name), "utf8"));
  }

  it("validates the shipped archive", async () => {
    const archive = await readJson("archive.json");

    assert.deepEqual(validateArchive(archive), []);
  });

  it("renders the between-events model after the live tournament passes", async () => {
    const [events, archive] = await Promise.all([readJson("events.json"), readJson("archive.json")]);

    const afterLive = Math.max(
      NOW_SECONDS,
      (events.tournament.endAt || events.tournament.startAt || 0) + 3600,
    );
    const model = buildEventModel({
      feed: events,
      archive,
      photoSectionIds: ["basement-brawl-12", "basement-brawl-13"],
      nowSeconds: afterLive,
    });

    assert.equal(model.featuredUpcoming, false, "live tournament has passed");
    const rowIds = model.rows.map((row) => row.id);
    const expectedTail = [
      "basement-brawl-13-caf-edition",
      "basement-brawl-12",
      "basement-brawl-11-caf-edition",
      "basement-brawl-10-caf-edition",
      "basement-brawl-9-caf-edition-pre-pre-clash-clash",
      "basement-brawl-8-caf-edition",
      "basement-brawl-7",
    ];
    assert.deepEqual(
      rowIds.slice(-expectedTail.length),
      expectedTail,
      "past events run newest first",
    );

    const bb12 = model.rows.find((row) => row.id === "basement-brawl-12");

    assert.equal(bb12.hasVod, true, "the verified BB12 playlist stays linked");
    assert.equal(bb12.hasPhotos, true);
    assert.equal(bb12.hasResults, true, "historical BB12 results are available");
  });

  it("shows the match list for the matching event only", async () => {
    const [events, archive] = await Promise.all([readJson("events.json"), readJson("archive.json")]);
    const photoSectionIds = ["basement-brawl-12", "basement-brawl-13"];
    const input = { feed: events, archive, photoSectionIds, nowSeconds: NOW_SECONDS };

    const bb12Manifest = validateHighlightsManifest(manifestFixture(11, "Basement Brawl 12"));
    const bb13Manifest = validateHighlightsManifest(manifestFixture(4, "Basement Brawl #13 (CAFÉ EDITION)"));

    const bb12 = buildEventModel({ ...input, selectedId: "basement-brawl-12" }).detail;
    const bb13 = buildEventModel({ ...input, selectedId: "basement-brawl-13-caf-edition" }).detail;

    assert.ok(bb12 && bb13);

    assert.ok(buildEventMatchList(bb12, bb12Manifest), "BB12 detail gets the BB12 library");
    assert.equal(buildEventMatchList(bb12, bb13Manifest), null, "BB13 clips never show on BB12");
    assert.equal(buildEventMatchList(bb13, bb12Manifest), null, "BB12 clips never show on BB13");
    assert.ok(buildEventMatchList(bb13, bb13Manifest), "BB13 detail gets the BB13 library");
  });

  it("keeps the real upcoming registration while the tournament is future", async () => {
    const archive = await readJson("archive.json");
    const startAt = Math.floor(Date.parse("2027-01-30T23:30:00Z") / 1000);

    const feed = {
      sourceUrl: "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
      generatedAt: "2026-12-19T00:00:00.000Z",
      tournament: {
        name: "Basement Brawl #14 (TEST EDITION)",
        slug: "tournament/basement-brawl-14-test-edition",
        startAt,
        endAt: startAt + 10800,
        venueAddress: "17 Benton St, Kitchener, ON N2G 1V8, Canada",
        city: "Kitchener",
        region: "ON",
        countryCode: "CA",
        embedTitle: "Basement Brawl #14 (TEST EDITION)",
        embedDescription: "A tested local.",
        embedImageUrl: "https://images.start.gg/test/image.png",
      },
      events: [],
    };

    const model = buildEventModel({ feed, archive, photoSectionIds: [], nowSeconds: NOW_SECONDS });

    assert.equal(model.featuredUpcoming, true);
    assert.equal(model.featured.sourceUrl, feed.sourceUrl, "the real registration link survives");
    assert.equal(model.featured.dateLabel, "Sat, Jan 30, 2027");
    assert.equal(
      model.rows.some((row) => row.id === "basement-brawl-14-test-edition"),
      false,
      "the featured card owns the upcoming id",
    );
  });

  it("labels the detail date fully and omits nothing unknown", () => {
    assert.equal(formatFullDateLabel("2026-12-03"), "Thursday, December 3, 2026");
    assert.equal(formatFullDateLabel("2026-12-17"), "Thursday, December 17, 2026");
    assert.equal(formatFullDateLabel(null), "Date TBA", "the model keeps an honest TBA label");
  });
});

// ---------------------------------------------------------------------------
// Title split and group photo pick
// ---------------------------------------------------------------------------

describe("splitEventTitle", () => {
  it("isolates the number run for the accent", () => {
    assert.deepEqual(splitEventTitle("Basement Brawl 12"), {
      before: "Basement Brawl ",
      number: "12",
      after: "",
    });
    assert.deepEqual(splitEventTitle("Basement Brawl #13 (CAFÉ EDITION)"), {
      before: "Basement Brawl ",
      number: "#13",
      after: " (CAFÉ EDITION)",
    });
    assert.deepEqual(splitEventTitle("BB12"), { before: "BB", number: "12", after: "" });
  });

  it("renders names without digits whole", () => {
    assert.deepEqual(splitEventTitle("Tekken Tuesday"), {
      before: "Tekken Tuesday",
      number: "",
      after: "",
    });
  });

  it("degrades safely and never loses characters", () => {
    for (const bad of [null, undefined, 42, "", {}]) {
      assert.deepEqual(splitEventTitle(bad), { before: "", number: "", after: "" }, `input ${String(bad)}`);
    }

    const name = "Basement Brawl #13 (CAFÉ EDITION)";
    const parts = splitEventTitle(name);

    assert.equal(parts.before + parts.number + parts.after, name, "the round trip is lossless");
  });
});

describe("pickGroupPhoto", () => {
  const bb10 = {
    id: "basement-brawl-10",
    photos: [
      { file: "dsc_0141.webp", alt: "Basement Brawl 10 players seated at setups", src: "./basement-brawl-10/dsc_0141.webp" },
      { file: "dsc_0153.webp", alt: "Basement Brawl 10 players posing outside", src: "./basement-brawl-10/dsc_0153.webp" },
      { file: "dsc_0154.webp", alt: "Basement Brawl 10 attendees group photo in front of the venue", src: "./basement-brawl-10/dsc_0154.webp" },
      { file: "dsc_0157.webp", alt: "Basement Brawl 10 community group photo outside the event", src: "./basement-brawl-10/dsc_0157.webp" },
    ],
  };

  it("prefers the BB10 group shot", () => {
    const photo = pickGroupPhoto([{ id: "basement-brawl-11", photos: [] }, bb10]);

    assert.ok(photo);
    assert.equal(photo.file, "dsc_0154.webp", "the first group photo in album order");
  });

  it("falls back to the album's first photo when no alt says group", () => {
    const plain = { id: "basement-brawl-10", photos: [{ file: "a.webp", alt: "Players", src: "./basement-brawl-10/a.webp" }] };

    assert.equal(pickGroupPhoto([plain]).file, "a.webp");
  });

  it("skips photos without a usable src", () => {
    const sections = [
      {
        id: "basement-brawl-10",
        photos: [
          { file: "broken.webp", alt: "group photo", src: "" },
          { file: "ok.webp", alt: "Players", src: "./basement-brawl-10/ok.webp" },
        ],
      },
    ];

    assert.equal(pickGroupPhoto(sections).file, "ok.webp");
  });

  it("returns null when BB10 is absent or the input is unusable", () => {
    assert.equal(pickGroupPhoto([{ id: "basement-brawl-12", photos: [{ src: "x" }] }]), null);
    assert.equal(pickGroupPhoto([{ id: "basement-brawl-10" }]), null, "no photos array");
    assert.equal(pickGroupPhoto([{ id: "basement-brawl-10", photos: [] }]), null);

    for (const bad of [null, undefined, 42, "photos", {}]) {
      assert.equal(pickGroupPhoto(bad), null, `input ${String(bad)}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Page sources: the rules the handoff must keep
// ---------------------------------------------------------------------------

describe("Events page sources", () => {
  async function readSource(relativePath) {
    return readFile(resolve(REPO_ROOT, relativePath), "utf8");
  }

  it("keeps the plain empty state, the split labels and the recovery paths", async () => {
    const events = await readSource("src/events/Events.tsx");

    assert.match(events, /events-next-title/, "the next local heading survives a missing photo");
    assert.match(events, /Event not found/, "unknown ids still fail honestly");

    for (const label of [
      "Next local",
      "Date to be announced",
      "Past events",
      "Join Discord",
      "Register on start.gg",
      "Results &amp; bracket",
      "Matches",
      "All events",
    ]) {
      assert.ok(events.includes(label), `the page carries "${label}"`);
    }
  });

  it("reuses the shared highlights pipeline and never embeds or fetches media", async () => {
    const events = await readSource("src/events/Events.tsx");

    assert.match(events, /loadHighlightsManifest/, "the detail page reuses the shared loader");
    assert.match(events, /buildEventMatchList/, "the match list goes through the pure gate");

    assert.equal(events.includes("<video"), false, "no media element on the events pages");
    assert.equal(events.includes("<iframe"), false, "no embeds, ever");
    assert.equal(events.includes("youtube-nocookie"), false, "no player embeds of any kind");
    assert.equal(events.includes("fetch("), false, "the shared loader owns data access");
  });

  it("ships no file URLs, host paths or screenshots in the page sources", async () => {
    const events = await readSource("src/events/Events.tsx");
    const css = await readSource("src/events/events.css");

    // An absolute host path like /home/<user>/... — the relative module
    // specifier "../home/highlights.mjs" is not one (the slash is preceded
    // by a dot or word character there).
    const absoluteHostPath = /(^|[^.\w])\/home\//;

    for (const [label, text] of [["Events.tsx", events], ["events.css", css]]) {
      assert.equal(text.includes("file://"), false, `${label}: no file URLs`);
      assert.equal(absoluteHostPath.test(text), false, `${label}: no absolute host paths`);
    }

    assert.equal(css.includes("url("), false, "events.css: imagery is bundled assets, never CSS urls");
    assert.match(css, /@media/, "the layout is responsive, never a fixed screenshot");
  });
});
describe("persistent event recordings", () => {
  it("keeps archived matches and their grand final posters separate from the rotating library", async () => {
    const archive = JSON.parse(await readFile(join(REPO_ROOT, "public/archive.json"), "utf8"));
    const records = JSON.parse(await readFile(join(REPO_ROOT, "src/events/recordings.json"), "utf8"));
    const all = new Set();
    for (const [id, entry] of Object.entries(records)) {
      const event = archive.entries.find((row) => row.id === id);
      assert.ok(event);
      const list = archivedMatches(event, records);
      assert.equal(list.matches.length, entry.matches.length);
      assert.equal(list.featured.round, "Grand Final");
      assert.ok((await readFile(join(REPO_ROOT, "public", list.featured.poster))).length);
      for (const match of list.matches) {
        assert.ok(watchMatchUrl(match.videoId));
        assert.ok(!all.has(match.videoId));
        all.add(match.videoId);
      }
      assert.equal(archivedMatches({ ...event, vodPlaylistId: "wrong" }, records), null);
      assert.equal(archivedMatches({ ...event, id: "unknown" }, records), null);
    }
    assert.ok(all.size >= 47);
  });

  it("falls back to the album or playlist for missing or invalid recordings", () => {
    const entry = { playlistId: BB12_DETAIL.vodPlaylistId, matches: [null, { videoId: "invalid" }] };
    const records = { [BB12_DETAIL.id]: entry };
    assert.equal(archivedMatches(BB12_DETAIL, records), null);
    assert.equal(archivedMatches(null, records), null);
    assert.equal(archivedMatches(BB12_DETAIL, {}), null);
    assert.equal(archivedMatches({ ...BB12_DETAIL, vodPlaylistId: null }, records), null);
  });
});
