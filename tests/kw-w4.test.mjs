import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import { PROJECT_ROOT } from "../scripts/lib/paths.mjs";
import {
  ARCHIVE_ENTRY_KEYS,
  ARCHIVE_VERSION,
  archiveEntryFromFeed,
  buildEventModel,
  formatDayLabel,
  formatFullDateLabel,
  isArchiveDate,
  isSafeHttpsUrl,
  isSafeLocalId,
  isSafePlaylistId,
  mergeArchiveEntries,
  normalizeArchiveEntry,
  projectFeed,
  sortEntriesByDateDesc,
  torontoDateKey,
  torontoDateLabel,
  tournamentKey,
  validateArchive,
  validateArchiveEntry,
  youtubePlaylistUrl,
} from "../src/events/events.mjs";
import {
  main as runMergeArchive,
  parseMergeArgs,
} from "../tools/kw-events/merge-archive.mjs";
import { capture, makeSandbox } from "./helpers/sandbox.mjs";

const CLI = resolve(import.meta.dirname, "../tools/kw-events/merge-archive.mjs");
const NOW = "2026-12-18T12:00:00.000Z";
const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1000);

const cleanups = [];

after(async () => {
  await Promise.all(cleanups.map((cleanup) => cleanup()));
});

function utcSeconds(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

function feedFixture(overrides = {}) {
  const tournament = {
    name: "Basement Brawl #14 (TEST EDITION)",
    slug: "tournament/basement-brawl-14-test-edition",
    startAt: utcSeconds("2026-12-24T23:30:00Z"),
    endAt: utcSeconds("2026-12-25T02:30:00Z"),
    venueAddress: "17 Benton St, Kitchener, ON N2G 1V8, Canada",
    city: "Kitchener",
    region: "ON",
    countryCode: "CA",
    embedTitle: "Basement Brawl #14 (TEST EDITION)",
    embedDescription: "A tested local.",
    embedImageUrl: "https://images.start.gg/test/image.png",
    ...(overrides.tournament ?? {}),
  };

  return {
    sourceUrl:
      overrides.sourceUrl ??
      "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
    generatedAt: "2026-12-18T00:00:00.000Z",
    tournament,
    events: [
      {
        id: 4242,
        name: "Tekken 8 Singles",
        slug: "tournament/basement-brawl-14-test-edition/event/tekken-8-singles",
        startAt: tournament.startAt,
        numEntrants: 16,
        videogame: "TEKKEN 8",
      },
    ],
  };
}

function archiveEntry(overrides = {}) {
  return {
    id: "basement-brawl-11",
    name: "Basement Brawl 11",
    date: "2026-10-15",
    sourceUrl: null,
    vodPlaylistId: null,
    photoSection: null,
    ...overrides,
  };
}

async function sandboxWith(events, archive = undefined) {
  const sandbox = await makeSandbox({ events });

  cleanups.push(sandbox.cleanup);

  if (archive !== undefined) {
    const text =
      typeof archive === "string" ? archive : `${JSON.stringify(archive, null, 2)}\n`;

    await writeFile(join(sandbox.publicDir, "archive.json"), text, "utf8");
  }

  return { ...sandbox, archiveFile: join(sandbox.publicDir, "archive.json") };
}

async function invokeMerge(args) {
  const captured = capture();
  const result = await runMergeArchive({ argv: args, ...captured.loggers });

  return Object.assign(result, { capture: captured });
}

describe("archive format validation", () => {
  it("accepts a valid archive document", () => {
    assert.deepEqual(validateArchive({ version: ARCHIVE_VERSION, entries: [archiveEntry()] }), []);
  });

  it("rejects non-objects and wrong versions", () => {
    assert.deepEqual(validateArchive(null), ["archive.json is not an object"]);
    assert.deepEqual(validateArchive("archive"), ["archive.json is not an object"]);
    assert.deepEqual(validateArchive([]), ["archive.json is not an object"]);

    const problems = validateArchive({ version: 2, entries: [] });

    assert.ok(problems.some((problem) => problem.includes("version must be 1")));
  });

  it("requires an entries array and rejects unexpected keys", () => {
    assert.ok(
      validateArchive({ version: 1 }).some((problem) =>
        problem.includes("entries must be an array"),
      ),
    );

    assert.ok(
      validateArchive({ version: 1, entries: [], notes: "hello" }).some((problem) =>
        problem.includes('unexpected key "archive.notes"'),
      ),
    );

    const entryProblem = validateArchiveEntry({
      ...archiveEntry(),
      standings: [["1st", "Someone"]],
    });

    assert.ok(
      entryProblem.some((problem) => problem.includes("standings")),
      "invented standings fields must not pass",
    );
  });

  it("validates ids as plain lowercase slugs", () => {
    assert.equal(isSafeLocalId("basement-brawl-12"), true);
    assert.equal(isSafeLocalId("bb12"), true);

    for (const bad of [
      "",
      "BB12",
      "with space",
      "with/slash",
      "under_score",
      "-lead",
      "trail-",
      "x".repeat(81),
      42,
      null,
    ]) {
      assert.equal(isSafeLocalId(bad), false, `expected rejection for ${String(bad)}`);
    }

    assert.ok(
      validateArchiveEntry(archiveEntry({ id: "Not Valid" })).some((problem) =>
        problem.includes(".id"),
      ),
    );
  });

  it("requires a non-empty name", () => {
    for (const name of ["", "   ", null, 42, undefined]) {
      assert.ok(
        validateArchiveEntry(archiveEntry({ name })).some((problem) =>
          problem.includes(".name"),
        ),
        `expected rejection for name=${String(name)}`,
      );
    }

    assert.deepEqual(validateArchiveEntry(archiveEntry({ name: "Basement Brawl 12" })), []);
  });

  it("validates dates as real calendar days or null", () => {
    assert.equal(isArchiveDate("2026-12-17"), true);
    assert.equal(isArchiveDate("2024-02-29"), true, "leap day");
    assert.equal(isArchiveDate("2026-02-30"), false, "February never has 30 days");
    assert.equal(isArchiveDate("2026-13-01"), false);
    assert.equal(isArchiveDate("2026-12-7"), false, "needs zero padding");
    assert.equal(isArchiveDate("not-a-date"), false);
    assert.equal(isArchiveDate(null), false);

    assert.deepEqual(validateArchiveEntry(archiveEntry({ date: null })), []);
    assert.ok(
      validateArchiveEntry(archiveEntry({ date: "2026-02-30" })).some((problem) =>
        problem.includes(".date"),
      ),
    );

    const withoutDate = archiveEntry();

    delete withoutDate.date;
    assert.ok(
      validateArchiveEntry(withoutDate).some((problem) => problem.includes(".date is required")),
    );
  });

  it("validates sourceUrl as a plain https URL without credentials", () => {
    assert.equal(isSafeHttpsUrl("https://www.start.gg/tournament/x/details"), true);

    for (const bad of [
      "http://www.start.gg/x",
      "https://user:pass@www.start.gg/x",
      "https://www.start.gg/x?token=secret",
      "https://www.start.gg/x#frag",
      "https://",
      "javascript:alert(1)",
      "file:///etc/passwd",
      " https://www.start.gg/x",
      "https://www.start.gg/x\\y",
      42,
      null,
    ]) {
      assert.equal(isSafeHttpsUrl(bad), false, `expected rejection for ${String(bad)}`);
    }

    assert.ok(
      validateArchiveEntry(archiveEntry({ sourceUrl: "https://user:pass@www.start.gg/x" })).some(
        (problem) => problem.includes(".sourceUrl"),
      ),
      "credential-shaped URLs must never validate",
    );

    assert.deepEqual(validateArchiveEntry(archiveEntry({ sourceUrl: null })), []);
  });

  it("validates vodPlaylistId and photoSection", () => {
    assert.equal(isSafePlaylistId("PLHp_VskDIbds"), true);
    assert.equal(isSafePlaylistId("PL"), true);
    assert.equal(isSafePlaylistId("with space"), false);
    assert.equal(isSafePlaylistId("x".repeat(65)), false);

    assert.ok(
      validateArchiveEntry(archiveEntry({ vodPlaylistId: "bad id" })).some((problem) =>
        problem.includes(".vodPlaylistId"),
      ),
    );
    assert.ok(
      validateArchiveEntry(archiveEntry({ photoSection: "Basement Brawl 12" })).some((problem) =>
        problem.includes(".photoSection"),
      ),
    );
    assert.deepEqual(
      validateArchiveEntry(archiveEntry({ vodPlaylistId: null, photoSection: "basement-brawl-12" })),
      [],
    );
  });

  it("flags duplicate ids", () => {
    const problems = validateArchive({
      version: 1,
      entries: [archiveEntry({ id: "dup" }), archiveEntry({ id: "dup", name: "Other" })],
    });

    assert.ok(problems.some((problem) => problem.includes('duplicate id "dup"')));
  });

  it("tolerates absent optional keys", () => {
    const entry = { id: "basement-brawl-9", name: "Basement Brawl 9", date: null };

    assert.deepEqual(validateArchiveEntry(entry), []);
    assert.deepEqual(normalizeArchiveEntry(entry), {
      id: "basement-brawl-9",
      name: "Basement Brawl 9",
      date: null,
      sourceUrl: null,
      vodPlaylistId: null,
      photoSection: null,
    });
  });
});

describe("feed projection and Toronto date logic", () => {
  it("projects missing or malformed feeds defensively", () => {
    for (const feed of [null, undefined, 42, "events", [], { tournament: null }]) {
      const projected = projectFeed(feed);

      assert.equal(projected.name, "");
      assert.equal(projected.startAt, null);
      assert.equal(projected.venue, "");
    }

    const projected = projectFeed(
      feedFixture({ tournament: { startAt: "1797550200", venueAddress: "" } }),
    );

    assert.equal(projected.startAt, null, "non-numeric timestamps do not pass through");
    assert.equal(projected.venue, "Kitchener, ON", "venue falls back to city and region");
  });

  it("derives Toronto calendar days across DST and year boundaries", () => {
    // 2026-12-17T23:30Z is 6:30 PM EST — the BB13 start time.
    assert.equal(torontoDateKey(utcSeconds("2026-12-17T23:30:00Z")), "2026-12-17");
    // Late evening EST stays on the same Toronto day.
    assert.equal(torontoDateKey(utcSeconds("2026-12-18T04:30:00Z")), "2026-12-17");
    // DST end (2026-11-01): 03:00Z is still EDT (11 PM Oct 31), 07:00Z is EST (2 AM Nov 1).
    assert.equal(torontoDateKey(utcSeconds("2026-11-01T03:00:00Z")), "2026-10-31");
    assert.equal(torontoDateKey(utcSeconds("2026-11-01T07:00:00Z")), "2026-11-01");
    // Year boundary: 04:00Z on Jan 1 is still Dec 31 in Toronto.
    assert.equal(torontoDateKey(utcSeconds("2027-01-01T04:00:00Z")), "2026-12-31");

    for (const bad of [null, undefined, NaN, Infinity, "1797550200", {}]) {
      assert.equal(torontoDateKey(bad), null, `expected null for ${String(bad)}`);
    }
  });

  it("formats row and detail date labels", () => {
    assert.equal(formatDayLabel("2026-12-17"), "Dec 17, 2026");
    assert.equal(formatDayLabel("2026-01-05"), "Jan 5, 2026");
    assert.equal(formatDayLabel(null), "TBA");
    assert.equal(formatDayLabel("2026-02-30"), "TBA");

    assert.equal(formatFullDateLabel("2026-12-17"), "Thursday, December 17, 2026");
    assert.equal(formatFullDateLabel(undefined), "Date TBA");

    assert.equal(torontoDateLabel(utcSeconds("2026-12-17T23:30:00Z")), "Thu, Dec 17, 2026");
    assert.equal(torontoDateLabel(null), "Date TBA");
  });

  it("derives stable tournament keys without guessing", () => {
    assert.equal(
      tournamentKey("tournament/basement-brawl-13-caf-edition"),
      "basement-brawl-13-caf-edition",
    );
    assert.equal(tournamentKey("basement-brawl-12"), "basement-brawl-12");

    for (const bad of [null, "", "tournament/", "UPPER", "with space", "a/b", 42]) {
      assert.equal(tournamentKey(bad), null, `expected null for ${String(bad)}`);
    }
  });
});

describe("archive entries from the feed", () => {
  it("derives only fields the feed provides", () => {
    assert.deepEqual(archiveEntryFromFeed(feedFixture()), {
      id: "basement-brawl-14-test-edition",
      name: "Basement Brawl #14 (TEST EDITION)",
      date: "2026-12-24",
      sourceUrl: "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
    });
  });

  it("never assigns a VOD playlist or photo section from the feed", () => {
    const entry = archiveEntryFromFeed(feedFixture());

    assert.equal("vodPlaylistId" in entry, false, "the feed cannot prove which playlist belongs to the event");
    assert.equal("photoSection" in entry, false, "the feed cannot prove which gallery belongs to the event");
  });

  it("handles a date-less tournament and unsafe source URLs", () => {
    const tba = archiveEntryFromFeed(feedFixture({ tournament: { startAt: null, endAt: null } }));

    assert.equal(tba.date, null);

    const unsafe = archiveEntryFromFeed(
      feedFixture({ sourceUrl: "http://www.start.gg/tournament/x/details" }),
    );

    assert.equal(unsafe.sourceUrl, null, "http links do not ship");
  });

  it("returns null for feeds without a usable tournament", () => {
    assert.equal(archiveEntryFromFeed(null), null);
    assert.equal(archiveEntryFromFeed(42), null);
    assert.equal(archiveEntryFromFeed({}), null);
    assert.equal(
      archiveEntryFromFeed(feedFixture({ tournament: { slug: "" } })),
      null,
      "no slug, no id, no entry",
    );
    assert.equal(
      archiveEntryFromFeed(feedFixture({ tournament: { name: "" } })),
      null,
      "no name, no entry",
    );
  });
});

describe("archive merge", () => {
  it("merges by id with later sources winning per field", () => {
    const merged = mergeArchiveEntries([
      [archiveEntry({ id: "a", name: "Old name", date: "2026-01-01" })],
      [archiveEntry({ id: "a", name: "New name", date: "2026-01-02" })],
    ]);

    assert.equal(merged.length, 1);
    assert.equal(merged[0].name, "New name");
    assert.equal(merged[0].date, "2026-01-02");
  });

  it("preserves verified extras when the feed refreshes the same entry", () => {
    const existing = [
      archiveEntry({
        id: "basement-brawl-13-caf-edition",
        name: "Older name",
        date: "2026-12-17",
        sourceUrl: "https://www.start.gg/old",
        vodPlaylistId: "PLKeptPlaylist",
        photoSection: "basement-brawl-13",
      }),
    ];
    const feedEntry = archiveEntryFromFeed(feedFixture());

    const different = mergeArchiveEntries([existing, [feedEntry]]);

    assert.equal(different.length, 2, "a distinct feed id adds an entry instead of colliding");
    assert.deepEqual(
      different.map((entry) => entry.id),
      ["basement-brawl-13-caf-edition", "basement-brawl-14-test-edition"],
    );

    const sameId = mergeArchiveEntries([existing, [{ ...feedEntry, id: existing[0].id }]]);

    assert.equal(sameId.length, 1);
    assert.equal(sameId[0].name, feedEntry.name, "feed display fields win");
    assert.equal(sameId[0].sourceUrl, feedEntry.sourceUrl);
    assert.equal(sameId[0].vodPlaylistId, "PLKeptPlaylist", "verified extras survive a feed refresh");
    assert.equal(sameId[0].photoSection, "basement-brawl-13");
  });

  it("collapses duplicate ids keeping first-appearance position", () => {
    const merged = mergeArchiveEntries([
      [archiveEntry({ id: "b", name: "Second" }), archiveEntry({ id: "a", name: "First" })],
      [archiveEntry({ id: "b", name: "Second updated" })],
    ]);

    assert.deepEqual(
      merged.map((entry) => entry.id),
      ["b", "a"],
      "first-appearance order is stable",
    );
    assert.equal(merged[0].name, "Second updated");
  });

  it("ignores undefined fields and non-object entries", () => {
    const merged = mergeArchiveEntries([
      [null, 42, "entry", archiveEntry({ id: "a", date: "2026-05-05" })],
      [{ id: "a", name: undefined }],
    ]);

    assert.equal(merged.length, 1);
    assert.equal(merged[0].date, "2026-05-05", "undefined never overwrites a real value");
    assert.equal(merged[0].name, "Basement Brawl 11");
  });

  it("normalizes entries to the uniform six-key shape", () => {
    const normalized = normalizeArchiveEntry(
      archiveEntry({ sourceUrl: "http://insecure.example/x" }),
    );

    assert.deepEqual(Object.keys(normalized), ARCHIVE_ENTRY_KEYS);
    assert.equal(normalized.sourceUrl, null, "invalid values normalize to null, never ride along");
  });

  it("sorts newest first with undated entries last", () => {
    const sorted = sortEntriesByDateDesc([
      archiveEntry({ id: "tba", date: null }),
      archiveEntry({ id: "old", date: "2026-01-01" }),
      archiveEntry({ id: "new", date: "2026-12-17" }),
      archiveEntry({ id: "mid", date: "2026-06-01" }),
    ]);

    assert.deepEqual(
      sorted.map((entry) => entry.id),
      ["new", "mid", "old", "tba"],
    );
  });
});

describe("events page model", () => {
  it("shows the featured card with registration only while upcoming", () => {
    const model = buildEventModel({
      archive: null,
      feed: feedFixture(),
      nowSeconds: NOW_SECONDS,
    });

    assert.equal(model.featuredUpcoming, true);
    assert.equal(model.featured.name, "Basement Brawl #14 (TEST EDITION)");
    assert.equal(model.featured.dateLabel, "Thu, Dec 24, 2026");
    assert.equal(model.featured.venue, "17 Benton St, Kitchener, ON N2G 1V8, Canada");
    assert.equal(
      model.featured.sourceUrl,
      "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
    );
    assert.equal(model.featured.imageUrl, "https://images.start.gg/test/image.png");
    assert.equal(model.rows.length, 0, "an upcoming event is the card, not a row");
  });

  it("falls back to city and region for the venue and drops unsafe image URLs", () => {
    const model = buildEventModel({
      feed: feedFixture({
        tournament: { venueAddress: "", embedImageUrl: "http://insecure.example/x.png" },
      }),
      nowSeconds: NOW_SECONDS,
    });

    assert.equal(model.featured.venue, "Kitchener, ON");
    assert.equal(model.featured.imageUrl, null);
  });

  it("treats an event starting exactly now as not upcoming", () => {
    const model = buildEventModel({
      feed: feedFixture({ tournament: { startAt: utcSeconds(NOW) } }),
      nowSeconds: NOW_SECONDS,
    });

    assert.equal(
      model.featuredUpcoming,
      false,
      "strictly future only — never invent a registration window",
    );
  });

  it("shows the between-events state for a past feed", () => {
    const model = buildEventModel({
      archive: null,
      feed: feedFixture({ tournament: { startAt: utcSeconds("2026-12-17T23:30:00Z") } }),
      nowSeconds: NOW_SECONDS,
    });

    assert.equal(model.featuredUpcoming, false);
    assert.ok(model.featured, "the past tournament is still described");
    assert.equal(model.featured.dateLabel, "Thu, Dec 17, 2026");
  });

  it("keeps a past feed event visible before it is archived", () => {
    const model = buildEventModel({
      archive: null,
      feed: feedFixture({ tournament: { startAt: utcSeconds("2026-12-17T23:30:00Z") } }),
      nowSeconds: NOW_SECONDS,
    });

    assert.equal(model.rows.length, 1);
    assert.equal(model.rows[0].id, "basement-brawl-14-test-edition");
    assert.equal(model.rows[0].dateLabel, "Dec 17, 2026");
    assert.equal(model.rows[0].hasResults, true);
    assert.equal(model.rows[0].hasVod, false);
    assert.equal(model.rows[0].hasPhotos, false);
  });

  it("excludes the upcoming feed event from archive rows", () => {
    const model = buildEventModel({
      archive: {
        version: 1,
        entries: [
          archiveEntry({
            id: "basement-brawl-14-test-edition",
            name: "Archived copy",
            date: "2026-12-24",
          }),
          archiveEntry({ id: "basement-brawl-12", name: "Basement Brawl 12", date: "2026-12-03" }),
        ],
      },
      feed: feedFixture(),
      nowSeconds: NOW_SECONDS,
    });

    assert.deepEqual(
      model.rows.map((row) => row.id),
      ["basement-brawl-12"],
      "the card owns the upcoming id",
    );
  });

  it("lets the feed refresh display fields while curated extras survive", () => {
    const model = buildEventModel({
      archive: {
        version: 1,
        entries: [
          archiveEntry({
            id: "basement-brawl-14-test-edition",
            name: "Old archived name",
            date: "2026-12-24",
            sourceUrl: "https://www.start.gg/old-url",
            vodPlaylistId: "PLKeptPlaylist",
            photoSection: "basement-brawl-13",
          }),
        ],
      },
      feed: feedFixture({ tournament: { startAt: utcSeconds("2026-12-17T23:30:00Z") } }),
      nowSeconds: NOW_SECONDS,
      photoSectionIds: ["basement-brawl-13"],
    });

    assert.equal(model.rows.length, 1);
    assert.equal(model.rows[0].name, "Basement Brawl #14 (TEST EDITION)", "freshest feed name wins");
    assert.equal(
      model.rows[0].sourceUrl,
      "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
    );
    assert.equal(model.rows[0].hasVod, true, "the verified playlist survives the refresh");
    assert.equal(model.rows[0].hasPhotos, true);
  });

  it("resolves detail links and rejects unknown ids", () => {
    const base = { archive: { version: 1, entries: [archiveEntry()] }, feed: null, nowSeconds: NOW_SECONDS };

    assert.equal(buildEventModel(base).detail, null, "no selection, no detail");
    assert.equal(
      buildEventModel({ ...base, selectedId: "basement-brawl-11" }).detail.id,
      "basement-brawl-11",
    );
    assert.equal(
      buildEventModel({ ...base, selectedId: "no-such-event" }).detail,
      null,
      "unknown ids fail honestly instead of guessing",
    );
    assert.equal(buildEventModel({ ...base, selectedId: "" }).detail, null);
  });

  it("resolves a detail link for the upcoming feed event", () => {
    const model = buildEventModel({
      archive: null,
      feed: feedFixture(),
      nowSeconds: NOW_SECONDS,
      selectedId: "basement-brawl-14-test-edition",
    });

    assert.equal(model.rows.length, 0);
    assert.ok(model.detail, "the detail view can still open the current event");
    assert.equal(model.detail.hasResults, true);
  });

  it("sorts rows newest first and labels undated entries TBA", () => {
    const model = buildEventModel({
      archive: {
        version: 1,
        entries: [
          archiveEntry({ id: "old", name: "Old", date: "2026-01-01" }),
          archiveEntry({ id: "tba", name: "TBA", date: null }),
          archiveEntry({ id: "new", name: "New", date: "2026-12-03" }),
        ],
      },
      feed: null,
      nowSeconds: NOW_SECONDS,
    });

    assert.deepEqual(
      model.rows.map((row) => row.id),
      ["new", "old", "tba"],
    );
    assert.equal(model.rows[2].dateLabel, "TBA");
  });

  it("tolerates absent, empty and malformed data", () => {
    for (const input of [
      {},
      { feed: null, archive: null, nowSeconds: NOW_SECONDS },
      { feed: "garbage", archive: "garbage", nowSeconds: NOW_SECONDS },
      { feed: 42, archive: { entries: "nope" }, nowSeconds: NOW_SECONDS },
      { feed: feedFixture(), archive: { version: 1, entries: [null, 42, "x"] }, nowSeconds: NOW_SECONDS },
    ]) {
      const model = buildEventModel(input);

      assert.deepEqual(model.rows, []);
      assert.equal(model.detail, null);

      if (input.feed == null || input.feed === "garbage" || input.feed === 42) {
        assert.equal(model.featured, null);
        assert.equal(model.featuredUpcoming, false);
      }
    }
  });

  it("defaults the clock when none is supplied without throwing", () => {
    const model = buildEventModel({ feed: feedFixture(), archive: null });

    assert.equal(typeof model.featuredUpcoming, "boolean");
  });
});

describe("youtube playlist links", () => {
  it("builds playlist URLs only for safe ids", () => {
    assert.equal(
      youtubePlaylistUrl("PLHp_VskDIbds"),
      "https://www.youtube.com/playlist?list=PLHp_VskDIbds",
    );

    for (const bad of [null, "", "bad id", "x".repeat(65), "https://evil.example/?list=x", 42]) {
      assert.equal(youtubePlaylistUrl(bad), null, `expected null for ${String(bad)}`);
    }
  });
});

describe("shipped public/archive.json", () => {
  async function shipped(name) {
    return JSON.parse(await readFile(resolve(PROJECT_ROOT, "public", name), "utf8"));
  }

  it("validates and stays sorted with unique ids", async () => {
    const archive = await shipped("archive.json");

    assert.deepEqual(validateArchive(archive), []);

    const ids = archive.entries.map((entry) => entry.id);

    assert.equal(new Set(ids).size, ids.length, "ids are unique");

    const dated = archive.entries.map((entry) => entry.date).filter((date) => date !== null);

    assert.deepEqual(dated, [...dated].sort().reverse(), "dated entries run newest first");
  });

  it("keeps every Basement Brawl 13 field traceable to checked-in data", async () => {
    const archive = await shipped("archive.json");
    const events = await shipped("events.json");
    const videos = await shipped("videos.json");
    const entry = archive.entries.find(
      (candidate) => candidate.id === "basement-brawl-13-caf-edition",
    );

    assert.ok(entry, "Basement Brawl 13 stays archived by its verified slug");
    assert.equal(entry.name, "Basement Brawl #13 (CAFÉ EDITION)");
    assert.equal(
      entry.sourceUrl,
      "https://www.start.gg/tournament/basement-brawl-13-caf-edition/details",
    );
    assert.equal(entry.date, "2026-12-17");
    if (events.tournament.slug === "tournament/basement-brawl-13-caf-edition") {
      assert.equal(entry.name, events.tournament.name);
      assert.equal(entry.sourceUrl, events.sourceUrl);
      assert.equal(entry.date, torontoDateKey(events.tournament.startAt));
    }
    if (videos.playlistId === entry.vodPlaylistId) {
      assert.match(videos.playlistTitle, /#13/);
      assert.equal(new Set(videos.videoIds).size, 12);
      assert.ok(videos.videoIds.includes("Ppqz9ZtUbeE"));
    }

    const meta = await readFile(
      resolve(PROJECT_ROOT, "src/content/photos/basement-brawl-13/metadata.ts"),
      "utf8",
    );

    assert.ok(meta.includes('id: "basement-brawl-13"'));
    assert.ok(meta.includes("December 17, 2026"), "the gallery carries the same date");
  });

  it("keeps the Basement Brawl 12 entry to verified sources only", async () => {
    const archive = await shipped("archive.json");
    const videos = await shipped("videos.json");
    const entry = archive.entries.find((candidate) => candidate.id === "basement-brawl-12");

    assert.ok(entry);
    assert.equal(entry.vodPlaylistId, "PLHp_VskDIbds");
    assert.notEqual(entry.vodPlaylistId, videos.playlistId);
    assert.equal(entry.sourceUrl, "https://www.start.gg/tournament/basement-brawl-12-caf-edition/details", "BB12 event feed from 0c0775e");

    const meta = await readFile(
      resolve(PROJECT_ROOT, "src/content/photos/basement-brawl-12/metadata.ts"),
      "utf8",
    );

    assert.ok(meta.includes(`title: "${entry.name}"`), "the name matches the gallery metadata");
    assert.ok(meta.includes("December 3, 2026"), "the gallery carries the date");
    assert.equal(entry.date, "2026-12-03");
  });

  it("links photo sections to real gallery folders", async () => {
    const archive = await shipped("archive.json");
    const entries = await readdir(resolve(PROJECT_ROOT, "src/content/photos"), {
      withFileTypes: true,
    });
    const galleryIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);

    for (const entry of archive.entries) {
      if (entry.photoSection === null) continue;

      assert.ok(
        galleryIds.includes(entry.photoSection),
        `photo section "${entry.photoSection}" must exist as a gallery folder`,
      );
    }
  });
});

describe("merge-archive CLI", () => {
  it("creates the archive from a valid feed", async () => {
    const sandbox = await sandboxWith(feedFixture());
    const result = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
    ]);

    assert.equal(result.status, "merged");
    assert.equal(result.exitCode, 0);

    const written = JSON.parse(await readFile(sandbox.archiveFile, "utf8"));

    assert.deepEqual(validateArchive(written), []);
    assert.deepEqual(written.entries, [
      {
        id: "basement-brawl-14-test-edition",
        name: "Basement Brawl #14 (TEST EDITION)",
        date: "2026-12-24",
        sourceUrl: "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
        vodPlaylistId: null,
        photoSection: null,
      },
    ]);
    assert.match(result.capture.text(), /added/);
  });

  it("preserves past entries when the feed rotates", async () => {
    const past = [
      archiveEntry({
        id: "basement-brawl-12",
        name: "Basement Brawl 12",
        date: "2026-12-03",
        vodPlaylistId: "PLHp_VskDIbds",
        photoSection: "basement-brawl-12",
      }),
      archiveEntry({
        id: "basement-brawl-13-caf-edition",
        name: "Basement Brawl #13 (CAFÉ EDITION)",
        date: "2026-12-17",
        sourceUrl: "https://www.start.gg/tournament/basement-brawl-13-caf-edition/details",
        photoSection: "basement-brawl-13",
      }),
    ];
    const sandbox = await sandboxWith(feedFixture(), { version: 1, entries: past });

    const result = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
    ]);

    assert.equal(result.exitCode, 0);

    const written = JSON.parse(await readFile(sandbox.archiveFile, "utf8"));

    assert.deepEqual(
      written.entries.map((entry) => entry.id),
      ["basement-brawl-14-test-edition", "basement-brawl-13-caf-edition", "basement-brawl-12"],
      "the new tournament leads and nothing is dropped",
    );
    assert.equal(written.entries[2].vodPlaylistId, "PLHp_VskDIbds");
    assert.match(result.capture.text(), /1 added/);
  });

  it("is idempotent for an unchanged feed", async () => {
    const sandbox = await sandboxWith(feedFixture(), {
      version: 1,
      entries: [
        archiveEntry({
          id: "basement-brawl-14-test-edition",
          name: "Basement Brawl #14 (TEST EDITION)",
          date: "2026-12-24",
          sourceUrl: "https://www.start.gg/tournament/basement-brawl-14-test-edition/details",
          vodPlaylistId: null,
          photoSection: null,
        }),
      ],
    });
    const before = await readFile(sandbox.archiveFile, "utf8");

    const first = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
    ]);
    const second = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
    ]);

    assert.equal(first.exitCode, 0);
    assert.equal(second.status, "no-change");
    assert.equal(second.exitCode, 0);
    assert.equal(await readFile(sandbox.archiveFile, "utf8"), before, "a no-change run writes nothing");
  });

  it("merges imported entries and lets the feed win shared fields", async () => {
    const sandbox = await sandboxWith(feedFixture(), {
      version: 1,
      entries: [
        archiveEntry({ id: "basement-brawl-10", name: "Basement Brawl 10", date: "2026-10-01" }),
      ],
    });
    const importFile = join(sandbox.publicDir, "import.json");

    await writeFile(
      importFile,
      JSON.stringify({
        version: 1,
        entries: [
          archiveEntry({
            id: "basement-brawl-14-test-edition",
            name: "Imported name",
            date: "2026-12-24",
            vodPlaylistId: "PLImportedPlaylist",
          }),
        ],
      }),
      "utf8",
    );

    const result = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
      "--import",
      importFile,
    ]);

    assert.equal(result.exitCode, 0);

    const written = JSON.parse(await readFile(sandbox.archiveFile, "utf8"));

    assert.deepEqual(
      written.entries.map((entry) => entry.id),
      ["basement-brawl-14-test-edition", "basement-brawl-10"],
    );

    const current = written.entries[0];

    assert.equal(current.name, "Basement Brawl #14 (TEST EDITION)", "the feed wins over the import");
    assert.equal(current.vodPlaylistId, "PLImportedPlaylist", "the import's verified extra survives");
  });

  it("fails closed on an unreadable or invalid feed, leaving the archive untouched", async () => {
    const scenarios = [
      { label: "missing feed", feed: feedFixture(), feedArg: "/nonexistent/events.json" },
      { label: "malformed JSON", feed: "{ this is not json" },
      { label: "schema violation", feed: { ...feedFixture(), unexpected: true } },
    ];

    for (const scenario of scenarios) {
      const sandbox = await sandboxWith(scenario.feed, {
        version: 1,
        entries: [archiveEntry()],
      });
      const before = await readFile(sandbox.archiveFile, "utf8");
      const result = await invokeMerge([
        "--feed",
        scenario.feedArg ?? sandbox.eventsFile,
        "--archive",
        sandbox.archiveFile,
      ]);

      assert.equal(result.exitCode, 1, `${scenario.label} must fail`);
      assert.equal(result.status, "failed");
      assert.equal(await readFile(sandbox.archiveFile, "utf8"), before, `${scenario.label}: archive untouched`);
      assert.ok(result.capture.text().length > 0, `${scenario.label}: explains itself`);
    }
  });

  it("fails closed on an invalid existing archive", async () => {
    const sandbox = await sandboxWith(feedFixture(), {
      version: 1,
      entries: [archiveEntry({ id: "dup" }), archiveEntry({ id: "dup", name: "Other" })],
    });
    const before = await readFile(sandbox.archiveFile, "utf8");

    const result = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
    ]);

    assert.equal(result.exitCode, 1);
    assert.match(result.capture.text(), /duplicate id/);
    assert.equal(await readFile(sandbox.archiveFile, "utf8"), before);
  });

  it("fails closed on an invalid import file", async () => {
    const sandbox = await sandboxWith(feedFixture(), { version: 1, entries: [archiveEntry()] });
    const importFile = join(sandbox.publicDir, "import.json");

    await writeFile(importFile, JSON.stringify({ version: 1, entries: [{ id: "Bad Id" }] }), "utf8");

    const before = await readFile(sandbox.archiveFile, "utf8");
    const result = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
      "--import",
      importFile,
    ]);

    assert.equal(result.exitCode, 2, "a bad explicit import is a usage-level failure");
    assert.equal(await readFile(sandbox.archiveFile, "utf8"), before);
  });

  it("supports --dry-run and --out without touching the archive", async () => {
    const sandbox = await sandboxWith(feedFixture(), {
      version: 1,
      entries: [
        archiveEntry({ id: "basement-brawl-10", name: "Basement Brawl 10", date: "2026-10-01" }),
      ],
    });
    const before = await readFile(sandbox.archiveFile, "utf8");
    const outFile = join(sandbox.publicDir, "candidate.json");

    const dry = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
      "--dry-run",
    ]);

    assert.equal(dry.status, "dry-run");
    assert.equal(await readFile(sandbox.archiveFile, "utf8"), before, "dry run writes nothing");

    const written = await invokeMerge([
      "--feed",
      sandbox.eventsFile,
      "--archive",
      sandbox.archiveFile,
      "--out",
      outFile,
    ]);

    assert.equal(written.exitCode, 0);
    assert.equal(await readFile(sandbox.archiveFile, "utf8"), before, "--out leaves the archive alone");

    const candidate = JSON.parse(await readFile(outFile, "utf8"));

    assert.equal(candidate.entries.length, 2);
  });

  it("reports usage errors and help", async () => {
    const unknown = await invokeMerge(["--nope"]);

    assert.equal(unknown.exitCode, 2);
    assert.equal(unknown.status, "usage");

    const missingValue = await invokeMerge(["--feed"]);

    assert.equal(missingValue.exitCode, 2);

    const help = await invokeMerge(["--help"]);

    assert.equal(help.exitCode, 0);
    assert.match(help.capture.text(), /Usage/);
  });

  it("parses options with defaults and absolute paths", () => {
    const defaults = parseMergeArgs([]);

    assert.equal(defaults.feedFile, resolve(PROJECT_ROOT, "public/events.json"));
    assert.equal(defaults.archiveFile, resolve(PROJECT_ROOT, "public/archive.json"));
    assert.equal(defaults.importFile, null);
    assert.equal(defaults.outFile, null);
    assert.equal(defaults.dryRun, false);

    const parsed = parseMergeArgs([
      "--feed",
      "relative/events.json",
      "--archive=archive.json",
      "--import",
      "import.json",
      "--out",
      "out.json",
      "--dry-run",
    ]);

    assert.equal(parsed.feedFile, resolve("relative/events.json"));
    assert.equal(parsed.archiveFile, resolve("archive.json"));
    assert.equal(parsed.importFile, resolve("import.json"));
    assert.equal(parsed.outFile, resolve("out.json"));
    assert.equal(parsed.dryRun, true);

    assert.throws(() => parseMergeArgs(["--feed", "--dry-run"]), /requires a file path/);
    assert.throws(() => parseMergeArgs(["--bogus"]), /Unknown option/);
  });

  it("runs end-to-end as a subprocess", async () => {
    const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });

    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage/);

    const usage = spawnSync(process.execPath, [CLI, "--bogus"], { encoding: "utf8" });

    assert.equal(usage.status, 2);

    // A real merge in a throwaway directory: the repo's public/ is never used.
    const root = await mkdtemp(join(tmpdir(), "kw-w4-cli-"));

    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const feedFile = join(root, "events.json");
    const archiveFile = join(root, "archive.json");

    await writeFile(feedFile, `${JSON.stringify(feedFixture(), null, 2)}\n`, "utf8");
    await writeFile(
      archiveFile,
      JSON.stringify(
        { version: 1, entries: [archiveEntry({ id: "basement-brawl-10", name: "Basement Brawl 10", date: "2026-10-01" })] },
        null,
        2,
      ),
      "utf8",
    );

    const run = spawnSync(
      process.execPath,
      [CLI, "--feed", feedFile, "--archive", archiveFile],
      { encoding: "utf8" },
    );

    assert.equal(run.status, 0, run.stderr);

    const written = JSON.parse(await readFile(archiveFile, "utf8"));

    assert.deepEqual(validateArchive(written), []);
    assert.deepEqual(
      written.entries.map((entry) => entry.id),
      ["basement-brawl-14-test-edition", "basement-brawl-10"],
    );
  });

  it("stays offline and dependency-free", async () => {
    const sources = {
      tool: await readFile(CLI, "utf8"),
      logic: await readFile(resolve(PROJECT_ROOT, "src/events/events.mjs"), "utf8"),
    };

    const importLine =
      /^\s*(?:import|export)\b[^\n]*?\sfrom\s+"([^"]+)"\s*;?\s*$|^\s*\}\s*from\s+"([^"]+)"\s*;?\s*$/;

    for (const [label, text] of Object.entries(sources)) {
      for (const line of text.split("\n")) {
        const match = line.match(importLine);

        if (!match) continue;

        const specifier = match[1] ?? match[2];

        assert.match(
          specifier,
          /^node:[a-z_/]*$|^\.{1,2}\//,
          `${label} imports ${specifier}; keep it dependency-free`,
        );
      }

      assert.equal(text.includes("fetch("), false, `${label}: no runtime fetching`);
      assert.equal(text.includes("process.env"), false, `${label}: no env access`);
      assert.equal(text.includes("import.meta.env"), false, `${label}: no env access`);

      for (const secret of ["STARTGG_TOKEN", "YOUTUBE_API_KEY", "YOUTUBE_CHANNEL_ID"]) {
        assert.equal(text.includes(secret), false, `${label}: no secret names`);
      }
    }

    // The browser-side logic must not pull in node builtins at all.
    assert.equal(/from\s+"node:/.test(sources.logic), false);
  });
});