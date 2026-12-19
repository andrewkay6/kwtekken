// Spotlight fidelity pass (December 18 KW Ringside design): the visit
// selection and download budget behind the hero player, the shared clip
// cache default-fetch path, the progress-segment jump, the between-events
// panel data, and the structural contract of the home hero, its scoped
// stylesheet and the album / More-matches panels. Offline only (node --test,
// builtins): React cannot render without the pinned Node packages, so the
// JSX/CSS contract is guarded structurally while every piece of real logic
// runs through the actual modules.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import { describeNextUp, isUpcomingStart, latestAlbum } from "../src/home/eventPanel.mjs";
import {
  createClipRotation,
  DISPLAY_LIMIT,
  getClipCache,
  resetClipCache,
  resetVisitSelection,
  selectForVisit,
  validateHighlightsManifest,
} from "../src/home/highlights.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HOME_TSX = join(REPO_ROOT, "src", "home", "Home.tsx");
const HOME_CSS = join(REPO_ROOT, "src", "home", "home.css");
const EVENTS_JSON = join(REPO_ROOT, "public", "events.json");

after(() => {
  // Module-level visit state must not leak between files in the same run.
  resetVisitSelection();
  resetClipCache();
});

// ---------------------------------------------------------------------------
// Synthetic highlights library (contract-shaped, like the w6 fixtures)
// ---------------------------------------------------------------------------

const VERSION = "spotlight";

function syntheticClip(index, prefix = "spot") {
  const id = `${prefix}${String(index).padStart(3, "0")}`;

  return {
    id,
    players: [
      { tag: `Tag ${((index - 1) % 5) + 1}`, character: index % 3 === 0 ? "King" : null },
      { tag: `Tag ${((index + 1) % 5) + 1}`, character: null },
    ],
    round: "Winners Round 1",
    videoId: `spotvid${String(index).padStart(4, "0")}`,
    startSeconds: index * 31.5,
    durationSeconds: 7,
    mp4: `media/highlights/${VERSION}/${id}.mp4`,
    poster: `media/highlights/${VERSION}/${id}.webp`,
    bytes: 750_000,
  };
}

function syntheticManifest(count, prefix = "spot") {
  return {
    version: 1,
    event: { id: "bb-spotlight", name: "Spotlight Library", date: "2026-12-18" },
    clips: Array.from({ length: count }, (_, index) => syntheticClip(index + 1, prefix)),
  };
}

function objectUrlStubs() {
  let created = 0;

  return {
    createObjectURL: () => `blob:spotlight-${(created += 1)}`,
    revokeObjectURL: () => {},
  };
}

function globalFetchStub(sink) {
  return async (input) => {
    sink.push(input);

    return { ok: true, status: 200, blob: async () => ({ byteLength: 1 }) };
  };
}

// ---------------------------------------------------------------------------
// CSS helpers
// ---------------------------------------------------------------------------

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Brace-matched @media blocks: condition plus [start, end) span. */
function mediaRanges(css) {
  const ranges = [];
  const pattern = /@media\s*([^{]+)\{/g;
  let match;

  while ((match = pattern.exec(css)) !== null) {
    let depth = 1;
    let index = match.index + match[0].length;

    while (index < css.length && depth > 0) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
      index += 1;
    }

    ranges.push({ condition: match[1].trim(), start: match.index, end: index });
  }

  return ranges;
}

// ---------------------------------------------------------------------------
// Visit selection and the four-clip budget across navigation
// ---------------------------------------------------------------------------

describe("visit selection and the four-clip budget across navigation", () => {
  it("caps the visit at four distinct clips and keeps them stable while navigating", () => {
    resetVisitSelection();

    const validated = validateHighlightsManifest(syntheticManifest(11));

    assert.equal(validated.ok, true);

    const first = selectForVisit(validated.clips).map((clip) => clip.id);

    assert.equal(first.length, DISPLAY_LIMIT);
    assert.equal(new Set(first).size, DISPLAY_LIMIT);

    // home -> events -> home must not reshuffle the visit.
    for (let pass = 0; pass < 3; pass += 1) {
      assert.deepEqual(
        selectForVisit(validated.clips).map((clip) => clip.id),
        first,
      );
    }

    resetVisitSelection();
  });

  it("reshuffles for a genuinely new library", () => {
    resetVisitSelection();

    const other = validateHighlightsManifest(syntheticManifest(11, "other"));
    const selection = selectForVisit(other.clips);

    assert.equal(selection.length, DISPLAY_LIMIT);
    assert.ok(selection.every((clip) => clip.id.startsWith("other")));

    resetVisitSelection();
  });

  it("plays a whole library smaller than four without padding", () => {
    resetVisitSelection();

    const small = validateHighlightsManifest(syntheticManifest(3));

    assert.equal(selectForVisit(small.clips).length, 3);

    resetVisitSelection();
  });

  it("downloads at most four clips across loops, segment jumps and tab switches", async () => {
    resetVisitSelection();
    resetClipCache();

    const validated = validateHighlightsManifest(syntheticManifest(11));
    const selection = selectForVisit(validated.clips);
    const rotation = createClipRotation(selection.length);
    const requested = [];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = globalFetchStub(requested);

    try {
      // The production call shape: no fetchImpl injected — the real default
      // fetch path is what the browser exercises.
      const cache = getClipCache(objectUrlStubs());

      // Two full loops of the same four, plus segment jumps and a tab-switch
      // re-get of the first clip.
      for (let pass = 0; pass < 2; pass += 1) {
        for (const clip of selection) {
          assert.equal(rotation.jumpTo(selection.indexOf(clip)), true);
          await cache.get(clip);
        }

        rotation.playNext(); // wrap past the end like the looped player
      }

      assert.equal(rotation.jumpTo(2), true);
      await cache.get(selection[2]);
      assert.equal(rotation.jumpTo(0), true);
      await cache.get(selection[0]);

      const mp4s = requested.filter((input) => input.endsWith(".mp4"));
      const posters = requested.filter((input) => input.endsWith(".webp"));

      assert.equal(mp4s.length, 4, "one mp4 fetch per selected clip, never re-downloaded");
      assert.equal(new Set(mp4s).size, 4);
      assert.equal(posters.length, 4);
      assert.equal(cache.size, 4);

      for (const clip of validated.clips) {
        if (selection.some((picked) => picked.id === clip.id)) continue;

        assert.equal(requested.includes(clip.mp4), false, `no prefetch of ${clip.id}`);
        assert.equal(requested.includes(clip.poster), false);
      }

      cache.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      resetClipCache();
    }
  });
});

// ---------------------------------------------------------------------------
// Shared clip cache default fetch
// ---------------------------------------------------------------------------

describe("shared clip cache default fetch", () => {
  const CLIP = {
    id: "spotlight-default",
    mp4: "media/highlights/spotlight/default.mp4",
    poster: "media/highlights/spotlight/default.webp",
  };

  it("getClipCache() performs the real default request through global fetch", async () => {
    resetClipCache();

    const requested = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = globalFetchStub(requested);

    try {
      const cache = getClipCache(objectUrlStubs());
      const entry = await cache.get(CLIP);

      assert.deepEqual(requested, [CLIP.mp4, CLIP.poster], "mp4 then poster via the global fetch");
      assert.ok(entry.mp4Url.startsWith("blob:spotlight-"));
      assert.ok(entry.posterUrl.startsWith("blob:spotlight-"));

      // Looping back serves the cache — no re-download.
      const repeat = await cache.get(CLIP);

      assert.equal(repeat, entry);
      assert.deepEqual(requested, [CLIP.mp4, CLIP.poster]);

      cache.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      resetClipCache();
    }
  });

  it("resolves globalThis.fetch at request time, not at cache creation", async () => {
    resetClipCache();

    const requested = [];
    const originalFetch = globalThis.fetch;

    try {
      // The cache is created while fetch is missing entirely…
      globalThis.fetch = undefined;

      const cache = getClipCache(objectUrlStubs());

      await assert.rejects(() => cache.get(CLIP), /fetch is unavailable/);

      // …and it still performs the real default request once fetch appears.
      globalThis.fetch = globalFetchStub(requested);

      const entry = await cache.get(CLIP);

      assert.deepEqual(requested, [CLIP.mp4, CLIP.poster]);
      assert.ok(entry.mp4Url.length > 0);

      cache.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      resetClipCache();
    }
  });
});

// ---------------------------------------------------------------------------
// Progress-segment rotation jumps
// ---------------------------------------------------------------------------

describe("progress-segment rotation jumps", () => {
  it("jumpTo drives the segments: valid moves, guards and exhaustion", () => {
    const rotation = createClipRotation(4);

    assert.equal(rotation.jumpTo(2), true);
    assert.equal(rotation.index, 2);
    assert.equal(rotation.jumpTo(2), true, "the same segment is a no-op success");
    assert.equal(rotation.jumpTo(4), false, "out of range");
    assert.equal(rotation.jumpTo(-1), false);
    assert.equal(rotation.jumpTo(1.5), false, "non-integer");

    rotation.markFailed();
    assert.equal(rotation.index, 3, "a failed clip is skipped forward");
    assert.equal(rotation.jumpTo(2), false, "failed clips stay unplayable");
    assert.equal(rotation.jumpTo(0), true);

    rotation.markFailed();
    assert.equal(rotation.exhausted, true, "two consecutive failures exhaust the visit");
    assert.equal(rotation.jumpTo(0), false);
  });
});

// ---------------------------------------------------------------------------
// Between-events panel data (real checked-in event)
// ---------------------------------------------------------------------------

describe("between-events panel data (real checked-in event)", () => {
  it("shows the upcoming event with the Toronto clock, then the newest album", async () => {
    const events = JSON.parse(await readFile(EVENTS_JSON, "utf8"));
    const startAt = events.tournament.startAt;
    const input = {
      tournament: events.tournament,
      sourceUrl: events.sourceUrl,
      albums: [
        { id: "basement-brawl-13", title: "Basement Brawl 13", order: 0 },
        { id: "older-album", title: "Older Album", order: 9 },
      ],
    };

    const upcoming = describeNextUp({ ...input, nowMs: (startAt - 60) * 1000 });

    assert.equal(upcoming.kind, "event");
    assert.equal(upcoming.name, events.tournament.name);
    assert.match(upcoming.clock, /^\d{1,2}:\d{2} [AP]M$/, "12-hour Toronto clock");
    assert.ok(
      upcoming.registerUrl.startsWith("https://www.start.gg/"),
      "the registration link stays the verified start.gg URL",
    );

    const after = describeNextUp({ ...input, nowMs: (startAt + 60) * 1000 });

    assert.equal(after.kind, "album");
    assert.equal(after.album.id, "basement-brawl-13", "the newest album is the fallback");
  });

  it("picks the newest album by order with stable ties", () => {
    assert.equal(latestAlbum([{ id: "b", order: 3 }, { id: "a", order: 1 }]).id, "a");
    assert.equal(latestAlbum([{ id: "b", order: 1 }, { id: "a", order: 1 }]).id, "b");
    assert.equal(latestAlbum([]), null);
    assert.equal(latestAlbum(null), null);
  });

  it("treats the start instant as no longer upcoming", () => {
    const startAt = 1_800_000_000;

    assert.equal(isUpcomingStart(startAt, startAt * 1000), false);
    assert.equal(isUpcomingStart(startAt, startAt * 1000 - 1), true);
  });
});

// ---------------------------------------------------------------------------
// Home hero structure (December 18 fidelity)
// ---------------------------------------------------------------------------

describe("home hero structure (December 18 fidelity)", () => {
  let sources = null;

  async function readSources() {
    if (!sources) {
      const [home, css] = await Promise.all([readFile(HOME_TSX, "utf8"), readFile(HOME_CSS, "utf8")]);

      sources = { home, css };
    }

    return sources;
  }

  it("imports the scoped stylesheet and keeps one lazy inline player", async () => {
    const { home } = await readSources();

    assert.match(home, /import "\.\/home\.css";/);
    assert.equal((home.match(/<video\b/g) ?? []).length, 1, "desktop and mobile share one stream");
    assert.match(home, /preload="none"/, "media is never fetched before it is wanted");
    assert.match(home, /role="status"/, "the loading state is a live region");
  });

  it("renders the YouTube iframe only as the fallback", async () => {
    const { home } = await readSources();

    assert.equal((home.match(/<iframe/g) ?? []).length, 1, "exactly one iframe, fallback only");
    assert.match(home, /youtube-nocookie\.com/);

    const guard = home.indexOf('phase === "fallback"');
    const iframe = home.indexOf("<iframe");

    assert.ok(guard !== -1 && iframe > guard, "the iframe sits inside the fallback branch");
  });

  it("stacks the white KW and red TEKKEN brand over the fade", async () => {
    const { home, css } = await readSources();

    assert.ok(home.includes('<span className="sr-only">KW Tekken</span>'));
    assert.ok(home.includes('className="home-title-kw"'));
    assert.ok(home.includes('className="home-title-tekken"'));
    assert.match(css, /home-title svg \{\s*display: block/);
    assert.match(css, /main\.page-home \.home-title-kw \{\s*color: var\(--text\)/);
    assert.match(css, /main\.page-home \.home-title-tekken \{\s*color: var\(--red\)/);
  });

  it("drives the hero backdrop from the selected poster, desktop only", async () => {
    const { home, css } = await readSources();

    assert.match(home, /--kw-backdrop/);
    assert.match(
      home,
      /entry\.posterUrl/,
      "the backdrop reuses the poster the player already fetched — no separate request",
    );

    const stripped = stripComments(css);
    const uses = [...stripped.matchAll(/var\(--kw-backdrop/g)].map((match) => match.index);
    const ranges = mediaRanges(stripped);

    assert.ok(uses.length >= 1, "the backdrop stack consumes the custom property");

    for (const index of uses) {
      const enclosing = ranges.filter((range) => index >= range.start && index < range.end);

      assert.equal(enclosing.length, 1, "the backdrop is applied inside exactly one media block");
      assert.match(
        enclosing[0].condition,
        /min-width: 701px/,
        "desktop-only — a phone never requests the backdrop",
      );
    }

    assert.match(css, /linear-gradient\(90deg, #100e14b5, #100d14bb 30%, #0b0b0efc 51%\)/);
    assert.match(css, /var\(--kw-backdrop, none\) left center \/ 1510px auto no-repeat/);
  });

  it("keeps only the pause and sound circles with skip controls for prev/next", async () => {
    const { home, css } = await readSources();

    assert.match(home, /home-skip home-skip-prev/);
    assert.match(home, /home-skip home-skip-next/);
    assert.match(home, /aria-label="Previous highlight"/);
    assert.match(home, /aria-label="Next highlight"/);
    assert.match(home, /onKeyDown=\{handleFrameKeyDown\}/);
    assert.match(home, /ArrowRight/);
    assert.match(home, /ArrowLeft/);
    assert.match(home, /onTouchStart=\{handleTouchStart\}/);
    assert.match(home, /onTouchEnd=\{handleTouchEnd\}/);
    assert.match(
      css,
      /main\.page-home \.home-skip \{[^}]*clip-path: inset\(50%\)/,
      "the skip controls stay out of sight until focused",
    );
    assert.match(css, /main\.page-home \.home-skip:focus-visible \{[^}]*clip-path: none/);
  });

  it("makes the progress segments interactive with the actual selection count", async () => {
    const { home, css } = await readSources();

    assert.match(home, /highlights\.selection\.map\(\(clip, index\)/);
    assert.match(home, /jumpToClip\(index\)/);
    assert.match(
      home,
      /aria-label=\{`Highlight \$\{index \+ 1\} of \$\{highlights\.selection\.length\}/,
    );
    assert.match(home, /aria-current=\{index === activeIndex \? "true" : undefined\}/);
    assert.match(css, /main\.page-home \.home-bar \{[^}]*cursor: pointer/);
    assert.doesNotMatch(home, /length: 4/, "the segment count is never hardcoded");
  });

  it("hides the character text and separates tags with the italic red vs", async () => {
    const { home, css } = await readSources();

    assert.match(home, /className="sr-only"/);
    assert.match(home, /player\.character/);
    assert.match(home, /className="home-vs">vs</);
    assert.match(
      css,
      /main\.page-home \.home-vs \{[^}]*color: var\(--red\)[^}]*font-style: italic/,
    );
  });

  it("orders the caption event then round and links the full match", async () => {
    const { home } = await readSources();

    assert.match(home, /\[highlights\.eventName, clip\.round\]/);
    assert.match(home, /home-youtube-glyph/);
    assert.match(home, /Watch full match/);
    assert.match(home, /watchMatchUrl\(activeClip\.videoId\)/);
  });

  it("scopes every home rule under the page shell", async () => {
    const { css } = await readSources();
    const stripped = stripComments(css);
    let scoped = 0;

    for (const match of stripped.matchAll(/([^{}]+)\{/g)) {
      const selector = match[1].trim();

      if (!selector || selector.startsWith("@")) continue;

      if (selector.includes(".home-")) {
        scoped += 1;
        assert.ok(selector.includes("page-home"), `unscoped selector: ${selector}`);
      }
    }

    assert.ok(scoped > 20, "the stylesheet really covers the home surface");
  });

  it("matches the desktop Ringside proportions", async () => {
    const { css } = await readSources();

    assert.match(css, /min-height: 604px/, "the hero stands about 604 tall at 1440");
    assert.match(css, /grid-template-columns: 450px 780px/, "the 450/780 columns at 1440");
    assert.match(css, /justify-content: space-between/);
    assert.match(css, /margin-top: 46px/, "the player top inset");
    assert.match(css, /padding: 0 var\(--pad\)/, "6vw gutters at 1440 via the shell token");
    assert.match(css, /bottom: 29px/, "the control row");
    assert.match(css, /bottom: 14px/, "the segment row");
    assert.match(css, /height: 4px/, "thin desktop segments");
  });

  it("keeps 20px phone gutters and never duplicates the match list", async () => {
    const { css } = await readSources();

    assert.match(css, /@media \(max-width: 700px\)/);
    assert.match(css, /main\.page-home \.home-lower \{[^}]*padding: 0 20px/);
    assert.match(css, /main\.page-home \.home-meta \{[^}]*margin: 0 20px/);
    assert.match(css, /main\.page-home \.home-matches \{[^}]*display: none/, "no duplicate mobile list");
    assert.match(css, /main\.page-home \.home-brand \{[^}]*display: none/);
  });

  it("shows the newest album as a real cover card between events", async () => {
    const { home, css } = await readSources();

    assert.match(home, /Event photos/);
    assert.match(home, /All albums/);
    assert.match(home, /home-album-card/);
    assert.match(home, /home-album-chevron/);
    assert.match(home, /albumCover\.alt/, "the real photo alt text");
    assert.match(home, /albumCountLabel/);
    assert.doesNotMatch(home, /View album/, "a cover card replaces the text button");
    assert.match(css, /main\.page-home \.home-album-card::after \{[^}]*linear-gradient/);
    assert.match(css, /main\.page-home \.home-album-card img \{[^}]*aspect-ratio: 16 \/ 9/);
  });

  it("links More matches to the real full match listing", async () => {
    const { home, css } = await readSources();

    assert.match(home, /More matches/);
    assert.match(home, /youtubePlaylistUrl\(playlistId\)/, "the verified playlist, never an invented id");
    assert.match(home, /home-all-matches/);
    assert.match(home, /home-match-play/);
    assert.match(home, /home-match-figure/);

    const figure = home.indexOf("home-match-figure");
    const info = home.indexOf("home-match-info");

    assert.ok(figure !== -1 && info > figure, "players and round sit below the thumb");
    assert.match(home, /watchMatchUrl\(clip\.videoId\)/);
    assert.match(css, /main\.page-home \.home-match-figure \{[^}]*aspect-ratio: 16 \/ 9/);
    assert.match(
      css,
      /main\.page-home \.home-match-info \{[^}]*margin-top: 14px[^}]*position: static/,
    );
  });

  it("keeps the brand actions and the upcoming event flow", async () => {
    const { home } = await readSources();

    assert.match(
      home,
      /className="button primary home-watch-event"[\s\S]{0,220}?<PlayIcon \/>/,
      "the play icon on Watch full event",
    );
    assert.match(home, /TWITCH_URL/);
    assert.match(
      home,
      /className="home-vods-link"[\s\S]{0,220}?All VODs[\s\S]{0,120}?<ArrowIcon \/>/,
      "the light All VODs arrow",
    );
    assert.match(home, /YOUTUBE_URL/);
    assert.match(home, /Next event/);
    assert.match(home, /nextUp\.registerUrl/);
    assert.match(home, /Register on start\.gg/);
  });
});