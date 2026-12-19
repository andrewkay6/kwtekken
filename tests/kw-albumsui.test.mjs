// Offline coverage for the Event Photos mosaic fidelity pass. Everything runs
// on Node built-ins (node:test + node:assert) against the real repo files:
// the responsive span logic in src/gallery/photos.mjs, the checked-in album
// data it lays out, the viewer navigation contract, and the structural pins
// on Photos.tsx / photos.css that keep the design (3 columns / 22px gaps /
// 320px top row at 1440, 1 column / 12px gaps / 201px + 164px at 390, 6vw
// gutters) from regressing.

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

import {
  albumPhotos,
  buildAlbums,
  mosaicSpans,
  newestFirst,
  stepViewerIndex,
} from "../src/gallery/photos.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GALLERY_DIR = join(REPO_ROOT, "src", "gallery");
const CONTENT_DIR = join(REPO_ROOT, "src", "content", "photos");

const COMPONENT_PATH = join(GALLERY_DIR, "Photos.tsx");
const STYLES_PATH = join(GALLERY_DIR, "photos.css");
const DECL_PATH = join(GALLERY_DIR, "photos.d.mts");

const ALBUM_IDS = [
  "basement-brawl-13",
  "basement-brawl-12",
  "basement-brawl-11",
  "basement-brawl-10",
  "basement-brawl-9",
  "basement-brawl-8",
  "basement-brawl-7",
  "basement-brawl-5",
  "basement-brawl-4",
  "community-archive",
];

let albumsCache = null;

/**
 * Loads the checked-in album metadata the same way src/content/photos/index.ts
 * does at build time: every album folder with a metadata.ts. The metadata
 * files are plain object literals with one `satisfies` clause and a type-only
 * import; strip the TS surface and evaluate.
 */
async function loadCheckedInAlbums() {
  if (albumsCache) return albumsCache;

  const entries = await readdir(CONTENT_DIR, { withFileTypes: true });
  const albums = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    let source;

    try {
      source = await readFile(join(CONTENT_DIR, entry.name, "metadata.ts"), "utf8");
    } catch {
      continue; // no metadata → not a renderable album
    }

    const stripped = source
      .replace(/^\s*import\s[^\n]*\n/gm, "")
      .replace(/\s+satisfies\s+PhotoSection\b/g, "")
      .replace(/export\s+default\s+metadata\s*;?/g, "");
    const metadata = runInNewContext(
      `(function () {\n${stripped}\nreturn metadata;\n})()`,
      Object.create(null),
    );

    assert.equal(metadata.id, entry.name, `folder and metadata id must match for ${entry.name}`);
    albums.push(metadata);
  }

  albumsCache = albums;

  return albums;
}

// ---------------------------------------------------------------------------
// Responsive mosaic span logic
// ---------------------------------------------------------------------------

describe("mosaic span logic", () => {
  it("spans the lead card two wide and closes the last row only when it fits", () => {
    // The checked-in archive: 10 albums on 3 columns → no trailing gap.
    assert.deepEqual(mosaicSpans(10), [2, 1, 1, 1, 1, 1, 1, 1, 1, 2]);

    // Counts whose lead span already fills the rows keep every card at 1.
    assert.deepEqual(mosaicSpans(8), [2, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(mosaicSpans(11), [2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);

    // A one-column shortfall widens the last card to exactly fill the row.
    assert.deepEqual(mosaicSpans(9), [2, 1, 1, 1, 1, 1, 1, 1, 3]);
    assert.deepEqual(mosaicSpans(7), [2, 1, 1, 1, 1, 1, 2]);
    assert.deepEqual(mosaicSpans(4), [2, 1, 1, 2]);
    assert.deepEqual(mosaicSpans(3), [2, 1, 3]);
    assert.deepEqual(mosaicSpans(2), [2, 1]);

    // A lone album fills its row rather than leaving two empty columns.
    assert.deepEqual(mosaicSpans(1), [3]);
  });

  it("never leaves a trailing gap for any count or column width", () => {
    for (let columns = 1; columns <= 5; columns += 1) {
      for (let count = 1; count <= 60; count += 1) {
        const spans = mosaicSpans(count, columns);

        assert.equal(spans.length, count, `count ${count} returns one span per card`);

        for (const span of spans) {
          assert.ok(span >= 1 && span <= columns, `span ${span} fits ${columns} columns`);
        }

        if (count === 1) {
          assert.equal(spans[0], columns, "a lone album fills its row");
        } else {
          assert.equal(spans[0], Math.min(2, columns), "the lead card is the wide hero");
        }
        assert.equal(
          spans.reduce((sum, span) => sum + span, 0) % columns,
          0,
          `${count} cards on ${columns} columns tile exactly`,
        );
      }
    }
  });

  it("collapses to single-column spans on the phone layout", () => {
    assert.deepEqual(mosaicSpans(10, 1), Array.from({ length: 10 }, () => 1));
    assert.deepEqual(mosaicSpans(1, 1), [1]);
  });

  it("sanitizes the lead span and degrades absent or malformed input safely", () => {
    // A lead wider than the grid is clamped; a nonsensical lead falls back.
    // A lead-3 hero on ten cards already tiles 12 units exactly, so the last
    // card stays at 1.
    assert.deepEqual(mosaicSpans(10, 3, 9), [3, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(mosaicSpans(10, 3, 0), mosaicSpans(10));
    assert.deepEqual(mosaicSpans(10, 3, Number.NaN), mosaicSpans(10));

    assert.deepEqual(mosaicSpans(0), []);
    assert.deepEqual(mosaicSpans(-4), []);
    assert.deepEqual(mosaicSpans(null), []);
    assert.deepEqual(mosaicSpans(undefined), []);
    assert.deepEqual(mosaicSpans(2.5), []);
    assert.deepEqual(mosaicSpans("10"), []);
    assert.deepEqual(mosaicSpans(10, 0), []);
    assert.deepEqual(mosaicSpans(10, -2), []);
    assert.deepEqual(mosaicSpans(10, 1.5), []);
  });
});

// ---------------------------------------------------------------------------
// The checked-in archive (real data)
// ---------------------------------------------------------------------------

describe("checked-in albums", () => {
  it("keeps all ten current albums, newest first, with real counts", async () => {
    const albums = await loadCheckedInAlbums();
    const ids = albums.map((album) => album.id).sort();

    assert.deepEqual(ids, [...ALBUM_IDS].sort(), "every current album remains");

    const ordered = newestFirst(albums);

    assert.equal(ordered[0].id, "basement-brawl-13", "order 0 is the newest album");

    const summaries = buildAlbums(ordered);

    assert.equal(summaries.length, 10);

    let photoTotal = 0;

    for (const summary of summaries) {
      assert.match(summary.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, "ids are safe deep-link element ids");
      assert.ok(summary.count >= 1, `${summary.id} carries real photos`);
      assert.ok(summary.cover !== null, `${summary.id} has a cover`);
      photoTotal += summary.count;
    }

    assert.ok(photoTotal >= summaries.length, "the totals line has real numbers to show");

    // The archive lays out as the design's gap-free three-column mosaic.
    const spans = mosaicSpans(summaries.length);

    assert.deepEqual(spans, [2, 1, 1, 1, 1, 1, 1, 1, 1, 2]);
  });

  it("scopes the viewer list per album and degrades safely", async () => {
    const ordered = newestFirst(await loadCheckedInAlbums());

    const scoped = albumPhotos(ordered, "basement-brawl-12");

    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].file, "20261203.webp");
    assert.deepEqual(albumPhotos(ordered, "no-such-album"), []);
    assert.equal(
      albumPhotos(ordered).length,
      ordered.reduce((total, album) => total + album.photos.length, 0),
      "a null album id lists every photo newest-first",
    );
  });
});

// ---------------------------------------------------------------------------
// Viewer navigation (existing behaviour, regression guard)
// ---------------------------------------------------------------------------

describe("viewer navigation", () => {
  it("pages with wrap-around and tolerates empty or invalid input", () => {
    assert.equal(stepViewerIndex(0, -1, 5), 4, "left from the first photo wraps");
    assert.equal(stepViewerIndex(4, 1, 5), 0, "right from the last photo wraps");
    assert.equal(stepViewerIndex(2, 0, 5), 2, "a zero step stays put");
    assert.equal(stepViewerIndex(2, 7, 5), 4, "oversized steps wrap");
    assert.equal(stepViewerIndex(0, 1, 1), 0, "a single photo never moves");
    assert.equal(stepViewerIndex(0, 1, 0), -1, "an empty list refuses to navigate");
    assert.equal(stepViewerIndex("x", 1, 5), 1, "an invalid index falls back to 0");
  });
});

// ---------------------------------------------------------------------------
// Structural pins: component + stylesheet
// ---------------------------------------------------------------------------

describe("Photos component pins", () => {
  it("renders the Event Photos heading with the red accent and dynamic totals", async () => {
    const source = await readFile(COMPONENT_PATH, "utf8");

    assert.match(source, /export default function Photos\(\{ id = null \}/);
    assert.match(source, /import \{ photoSections \} from "\.\.\/content\/photos"/);
    assert.match(source, /import \{[^}]*buildAlbums[^}]*\} from "\.\/photos\.mjs"/);
    assert.match(source, /Event\{" "\}/, "the heading reads Event Photos");
    assert.match(
      source,
      /className="photos-title-accent">Photos</,
      "the word Photos carries the red accent",
    );
    assert.match(source, /className="photos-totals"/, "album and photo totals render alongside");
    assert.match(source, /albums\.length/);
    assert.match(source, /photoTotal/);
  });

  it("lays the mosaic out through mosaicSpans and keeps the cards text-panel free", async () => {
    const source = await readFile(COMPONENT_PATH, "utf8");

    assert.match(source, /mosaicSpans\(albums\.length\)/, "spans come from the logic module");
    assert.match(source, /album-card--span-/, "spans become grid classes");
    assert.doesNotMatch(source, /album-info|album-date|album-description/, "no text panels below the images");
    assert.doesNotMatch(source, /album\.description/, "titles and dates are not duplicated below covers");
    assert.match(source, /album-overlay/, "title, count and chevron ride on the image");
    assert.match(source, /resolveThumbSrc\(thumbMap/, "prepared thumbnails resolve with a fallback");
  });

  it("lazy-loads imagery and never fetches data or reads env at runtime", async () => {
    const source = await readFile(COMPONENT_PATH, "utf8");

    assert.equal(source.includes("fetch("), false, "no runtime data fetch");
    assert.equal(source.includes("import.meta.env"), false, "no env access");
    assert.match(source, /loading="lazy"/);
    assert.match(source, /decoding="async"/);
  });

  it("renders an accessible fullscreen viewer", async () => {
    const source = await readFile(COMPONENT_PATH, "utf8");

    assert.match(source, /role="dialog"/);
    assert.match(source, /aria-modal="true"/);
    assert.match(source, /"Escape"/);
    assert.match(source, /"ArrowRight"/);
    assert.match(source, /"ArrowLeft"/);
    assert.match(source, /onTouchStart/);
    assert.match(source, /onTouchEnd/);
    assert.match(source, /aria-live="polite"/);
    assert.match(source, /viewer-thumbs/);
    assert.match(source, /aria-current/);
  });

  it("declares the mosaic logic for TypeScript consumers", async () => {
    const decl = await readFile(DECL_PATH, "utf8");

    assert.match(decl, /export declare function mosaicSpans/);
  });
});

describe("photos.css design pins", () => {
  it("pins the desktop mosaic: three columns, 22px gaps, 320px top row at 1440", async () => {
    const css = await readFile(STYLES_PATH, "utf8");

    assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
    assert.match(css, /gap: 22px/);

    const hero = css.match(/--album-hero: clamp\((\d+)px, ([\d.]+)vw/);

    assert.ok(hero, "the hero row height is a fluid clamp");
    assert.equal(Math.round((parseFloat(hero[2]) / 100) * 1440), 320, "320px at 1440");

    const row = css.match(/--album-row: clamp\((\d+)px, ([\d.]+)vw/);

    assert.ok(row, "the row height is a fluid clamp");
    assert.equal(Math.round((parseFloat(row[2]) / 100) * 1440), 245, "~245px at 1440");
    assert.match(css, /nth-child\(-n \+ 2\)/, "the first two cards own the top row");
    assert.match(css, /\.album-card:first-child \.album-cover/, "the hero crop sits high");
  });

  it("pins the phone mosaic: one column, 12px gaps, 20px gutters, 201/164px at 390", async () => {
    const css = await readFile(STYLES_PATH, "utf8");

    assert.match(css, /@media \(max-width: 700px\)/);
    assert.match(css, /padding: 36px 20px 56px/, "20px gutters on phones");
    assert.match(css, /grid-template-columns: 1fr/);
    assert.match(css, /gap: 12px/);
    assert.match(css, /grid-column: auto/, "mosaic spans collapse on one column");

    const mobile = css.slice(css.indexOf("@media (max-width: 700px)"));

    // The design resets its desktop two-tall pairing on phones: only the
    // lead card may keep the hero height (full.css: first-child 201px, the
    // rest 164px). Without this reset the unscoped nth-child(-n + 2) rule
    // would leave card 2 at the hero height on phones.
    assert.match(
      mobile,
      /\.album-grid > \.album-card:nth-child\(n \+ 2\) \{\s*height: var\(--album-row\);\s*\}/,
      "only the lead card keeps the hero height on phones",
    );

    const hero = mobile.match(/--album-hero: clamp\((\d+)px, ([\d.]+)vw, (\d+)px\)/);

    assert.ok(hero, "the phone hero height is a fluid clamp");
    assert.equal(Math.round((parseFloat(hero[2]) / 100) * 390), 201, "201px at 390");
    assert.equal(Number(hero[3]), 201, "capped at the 390 reference");

    const row = mobile.match(/--album-row: clamp\((\d+)px, ([\d.]+)vw, (\d+)px\)/);

    assert.ok(row, "the phone row height is a fluid clamp");
    assert.equal(Math.round((parseFloat(row[2]) / 100) * 390), 164, "164px at 390");
    assert.equal(Number(row[3]), 164, "capped at the 390 reference");
  });

  it("uses the design gutters, palette and gradient, with no external URLs", async () => {
    const css = await readFile(STYLES_PATH, "utf8");

    assert.match(
      css,
      /padding: 48px var\(--pad, clamp\(20px, 6vw, 120px\)\) 72px/,
      "6vw gutters on desktop via the shell token",
    );
    assert.match(css, /color: var\(--red, #ff474f\)/, "the red accent");
    assert.match(css, /linear-gradient\(transparent 35%, #08080aeb\)/, "readable lower gradient");
    assert.match(css, /\.photo-viewer \{[^}]*background: #08080a/, "opaque near-black viewer");
    assert.match(
      css,
      /\.viewer-counter \{[^}]*margin-right: 30px/,
      "the design's 30px viewer counter spacing",
    );
    assert.equal(/url\(file:/i.test(css), false, "no file URLs");
    assert.equal(/@import/.test(css), false, "no external imports");
    assert.equal(/url\(https?:/.test(css), false, "no network resources");
  });
});