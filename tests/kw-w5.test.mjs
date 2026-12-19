import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import {
  albumPhotos,
  buildAlbums,
  isImagePath,
  newestFirst,
  photoCaption,
  resolveThumbSrc,
  stepViewerIndex,
  thumbKey,
  thumbnailFileName,
} from "../src/gallery/photos.mjs";
import {
  DEFAULT_EDGE,
  MANIFEST_FILE,
  MAX_EDGE,
  MIN_EDGE,
  decidePhotoAction,
  parsePrepareArgs,
  parseWebpDimensions,
  prepareThumbnails,
  scanAlbums,
} from "../tools/kw-photos/prepare-thumbnails.mjs";

const CLI = resolve(import.meta.dirname, "../tools/kw-photos/prepare-thumbnails.mjs");
const REPO_ROOT = resolve(import.meta.dirname, "..");
const REAL_CONTENT_DIR = join(REPO_ROOT, "src", "content", "photos");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function uint32le(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value, 0);

  return buffer;
}

function uint16le(value) {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value, 0);

  return buffer;
}

/** Synthetic extended (VP8X) WebP with the given canvas size and unique tail. */
function webpVp8xBytes(width, height, tag = "") {
  const vp8x = Buffer.alloc(10);
  vp8x.writeUInt32LE(0, 0);
  vp8x.writeUIntLE(width - 1, 4, 3);
  vp8x.writeUIntLE(height - 1, 7, 3);

  const vp8xChunk = Buffer.concat([
    Buffer.from("VP8X"),
    uint32le(vp8x.length),
    vp8x,
  ]);

  return riffWebp(Buffer.concat([vp8xChunk, Buffer.from(tag)]));
}

/** Synthetic lossy (VP8) WebP: three prefix bytes, start code, 14-bit dims. */
function webpVp8Bytes(width, height, { prefixAtZero = false, tag = "" } = {}) {
  const prefix = prefixAtZero ? Buffer.alloc(0) : Buffer.from([0x10, 0x13, 0x11]);
  const payload = Buffer.concat([
    prefix,
    Buffer.from([0x9d, 0x01, 0x2a]),
    uint16le(width),
    uint16le(height),
    Buffer.from(tag),
  ]);

  return riffWebp(Buffer.concat([Buffer.from("VP8 "), uint32le(payload.length), payload]));
}

/** Synthetic lossless (VP8L) WebP with the packed 14-bit dimensions. */
function webpVp8lBytes(width, height) {
  const packed = (width - 1) | ((height - 1) << 14);
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(packed, 1);

  return riffWebp(Buffer.concat([Buffer.from("VP8L"), uint32le(payload.length), payload]));
}

function riffWebp(body) {
  return Buffer.concat([
    Buffer.from("RIFF"),
    uint32le(4 + body.length),
    Buffer.from("WEBP"),
    body,
  ]);
}

function metadataTs(albumId, files) {
  const photos = files
    .map(
      (file, index) => `    {
      file: "${file}",
      alt: "Alt text for ${file} number ${index + 1}",
      caption: "Caption for ${file}",
    }`,
    )
    .join(",\n");

  return `import type { PhotoSection } from "../types";

const metadata = {
  id: "${albumId}",
  title: "${albumId}",
  description: "January 1, 2026",
  order: 0,
  photos: [
${photos},
  ],
} satisfies PhotoSection;

export default metadata;
`;
}

/**
 * Temporary content tree: two renderable albums, plus decoys (no metadata,
 * symlinked image, non-image file, pre-generated thumbnail) that the helper
 * must ignore.
 */
async function buildContentFixture() {
  const root = await mkdtemp(join(tmpdir(), "kw-w5-"));
  roots.push(root);

  const contentDir = join(root, "content");

  await mkdir(join(contentDir, "bb-13"), { recursive: true });
  await mkdir(join(contentDir, "bb-12"), { recursive: true });
  await mkdir(join(contentDir, "no-metadata"), { recursive: true });

  await writeFile(join(contentDir, "bb-13", "metadata.ts"), metadataTs("bb-13", ["20261217.webp", "group.webp"]));
  await writeFile(join(contentDir, "bb-12", "metadata.ts"), metadataTs("bb-12", ["20261203.webp"]));
  await writeFile(join(contentDir, "no-metadata", "orphan.webp"), webpVp8xBytes(10, 10, "orphan"));

  await writeFile(join(contentDir, "bb-13", "20261217.webp"), webpVp8xBytes(2000, 1330, "a"));
  await writeFile(join(contentDir, "bb-13", "group.webp"), webpVp8Bytes(640, 480, { tag: "b" }));
  await writeFile(join(contentDir, "bb-12", "20261203.webp"), webpVp8xBytes(1536, 1152, "c"));

  // Decoys inside a renderable album: a pre-generated thumbnail (output, not
  // input) and a non-image file.
  await writeFile(join(contentDir, "bb-12", "20261203.thumb.webp"), webpVp8xBytes(4, 3, "stale-thumb"));
  await writeFile(join(contentDir, "bb-12", "notes.txt"), "not an image");

  try {
    await symlink(join(contentDir, "bb-12", "20261203.webp"), join(contentDir, "bb-13", "linked.webp"));
  } catch {
    // Symlinks may be unavailable on some systems; the scan test tolerates it.
  }

  return { root, contentDir };
}

/** Encoder stub: records calls and writes a small synthetic WebP. */
function stubEncoder() {
  const calls = [];

  const encoder = async ({ sourcePath, thumbPath, width, height, edge, dimensions }) => {
    calls.push({ sourcePath, thumbPath, width, height, edge, dimensions });
    await writeFile(thumbPath, webpVp8xBytes(Math.min(width ?? 4, 8), Math.min(height ?? 3, 8), "thumb"));
  };

  return { calls, encoder };
}

async function readManifest(contentDir) {
  return JSON.parse(await readFile(join(contentDir, MANIFEST_FILE), "utf8"));
}

async function listFiles(dir, relDir = "") {
  const found = [];

  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

    if (entry.isDirectory()) found.push(...(await listFiles(join(dir, entry.name), rel)));
    else found.push(rel);
  }

  return found.sort();
}

async function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function runCli(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 120_000,
  });
}

// ---------------------------------------------------------------------------
// Gallery grouping and ordering
// ---------------------------------------------------------------------------

describe("gallery grouping and ordering", () => {
  const sections = () => [
    { id: "bb-4", title: "Basement Brawl 4", order: 8, photos: [{ file: "a.webp", alt: "a" }] },
    { id: "bb-13", title: "Basement Brawl 13", order: 0, photos: [{ file: "m.webp", alt: "m" }] },
    { id: "archive", title: "Community Archive", order: 20, photos: [{ file: "z.webp", alt: "z" }] },
    { id: "bb-12", title: "Basement Brawl 12", order: 1, photos: [{ file: "l.webp", alt: "l" }] },
  ];

  it("orders albums newest-first and keeps every album", () => {
    const albums = buildAlbums(sections());

    assert.deepEqual(
      albums.map((album) => album.id),
      ["bb-13", "bb-12", "bb-4", "archive"],
    );
    assert.equal(albums.length, 4);
  });

  it("sorts stably on ties and pushes missing/invalid orders last", () => {
    const ordered = newestFirst([
      { id: "b", order: 2 },
      { id: "no-order" },
      { id: "a", order: 2 },
      { id: "bad", order: Number.NaN },
      { id: "first", order: 0 },
    ]);

    assert.deepEqual(
      ordered.map((section) => section.id),
      ["first", "b", "a", "no-order", "bad"],
    );
  });

  it("does not mutate the input and tolerates empty or invalid input", () => {
    const input = sections();
    const snapshot = JSON.stringify(input);

    newestFirst(input);
    buildAlbums(input);

    assert.equal(JSON.stringify(input), snapshot);
    assert.deepEqual(newestFirst([]), []);
    assert.deepEqual(newestFirst(null), []);
    assert.deepEqual(newestFirst("nope"), []);
    assert.deepEqual(buildAlbums(undefined), []);
  });

  it("builds album summaries with cover and count", () => {
    const albums = buildAlbums([
      {
        id: "bb-13",
        title: "Basement Brawl 13",
        description: "December 17, 2026",
        order: 0,
        photos: [
          { file: "one.webp", alt: "one" },
          { file: "two.webp", alt: "two" },
        ],
      },
      { id: "empty", title: "Empty album", order: 1, photos: [] },
    ]);

    assert.equal(albums.length, 2, "every album is kept, even without photos");

    const [newest, older] = albums;

    assert.equal(newest.count, 2);
    assert.equal(newest.cover.file, "one.webp");
    assert.equal(newest.description, "December 17, 2026");
    assert.equal(older.count, 0);
    assert.equal(older.cover, null);
  });

  it("degrades missing titles and photo lists safely", () => {
    const [album] = buildAlbums([{ id: "x", order: 0 }]);

    assert.equal(album.title, "Untitled album");
    assert.equal(album.count, 0);
    assert.equal(album.cover, null);
  });

  it("scopes the viewer list to one album, newest-first across albums otherwise", () => {
    const input = sections();

    assert.deepEqual(
      albumPhotos(input, "bb-13").map((photo) => photo.file),
      ["m.webp"],
    );
    assert.deepEqual(
      albumPhotos(input, null).map((photo) => photo.file),
      ["m.webp", "l.webp", "a.webp", "z.webp"],
    );
    assert.deepEqual(albumPhotos(input, "unknown-album"), []);
    assert.deepEqual(albumPhotos(null, "bb-13"), []);
  });

  it("returns copies so callers cannot reorder the shared sections", () => {
    const input = sections();
    const scoped = albumPhotos(input, "bb-13");

    scoped.push({ file: "injected.webp", alt: "injected" });

    assert.equal(albumPhotos(input, "bb-13").length, 1);
  });
});

// ---------------------------------------------------------------------------
// Viewer navigation
// ---------------------------------------------------------------------------

describe("viewer navigation", () => {
  it("steps forward and backward with wrap-around", () => {
    assert.equal(stepViewerIndex(0, 1, 5), 1);
    assert.equal(stepViewerIndex(4, 1, 5), 0, "forward wraps to the first photo");
    assert.equal(stepViewerIndex(0, -1, 5), 4, "backward wraps to the last photo");
    assert.equal(stepViewerIndex(2, -1, 5), 1);
    assert.equal(stepViewerIndex(4, 3, 5), 2, "multi-step wraps too");
  });

  it("handles single-photo and degenerate lists", () => {
    assert.equal(stepViewerIndex(0, 1, 1), 0);
    assert.equal(stepViewerIndex(0, -1, 1), 0);
    assert.equal(stepViewerIndex(0, 1, 0), -1);
    assert.equal(stepViewerIndex(0, 1, -3), -1);
    assert.equal(stepViewerIndex(0, 1, Number.NaN), -1);
  });

  it("normalises out-of-range indexes instead of producing bad ones", () => {
    assert.equal(stepViewerIndex(7, 0, 5), 2);
    assert.equal(stepViewerIndex(-1, 1, 5), 0);
    assert.equal(stepViewerIndex(Number.NaN, 1, 5), 1);
  });

  it("prefers captions and falls back to alt text", () => {
    assert.equal(photoCaption({ caption: "Real caption", alt: "Alt" }), "Real caption");
    assert.equal(photoCaption({ caption: "   ", alt: "Alt" }), "Alt");
    assert.equal(photoCaption({ alt: "Alt only" }), "Alt only");
    assert.equal(photoCaption({}), "");
    assert.equal(photoCaption(null), "");
    assert.equal(photoCaption("not a photo"), "");
  });
});

// ---------------------------------------------------------------------------
// Thumbnail resolution and missing-thumbnail behaviour
// ---------------------------------------------------------------------------

describe("thumbnail naming and resolution", () => {
  it("names thumbnails by inserting .thumb before the extension", () => {
    assert.equal(thumbnailFileName("dsc_0105.webp"), "dsc_0105.thumb.webp");
    assert.equal(thumbnailFileName("20261217.jpeg"), "20261217.thumb.jpeg");
    assert.equal(thumbnailFileName("photo.PNG"), "photo.thumb.PNG");
    assert.equal(thumbnailFileName("no-extension"), null);
    assert.equal(thumbnailFileName(""), null);
    assert.equal(thumbnailFileName(null), null);
    assert.equal(thumbnailFileName(".hidden"), null);
  });

  it("keys thumbnails by album and file", () => {
    assert.equal(thumbKey("bb-13", "group.webp"), "bb-13/group.thumb.webp");
    assert.equal(thumbKey("", "group.webp"), null);
    assert.equal(thumbKey("bb-13", "no-extension"), null);
  });

  it("recognises photo extensions case-insensitively", () => {
    for (const name of ["a.webp", "a.avif", "a.png", "a.jpg", "a.JPEG", "a.WebP"]) {
      assert.equal(isImagePath(name), true, name);
    }

    for (const name of ["notes.txt", "metadata.ts", "a.webp.txt", "", null, 42]) {
      assert.equal(isImagePath(name), false, String(name));
    }
  });

  it("resolves prepared thumbnails from the map", () => {
    const thumbMap = { "bb-13/group.thumb.webp": "/assets/group-abc.webp" };

    assert.equal(resolveThumbSrc(thumbMap, "bb-13", "group.webp"), "/assets/group-abc.webp");
  });

  it("returns null when a thumbnail is missing so callers fall back to the full-size WebP", () => {
    const thumbMap = { "bb-13/group.thumb.webp": "/assets/group-abc.webp" };

    // Helper never ran: empty map.
    assert.equal(resolveThumbSrc({}, "bb-13", "group.webp"), null);
    // Album has no prepared thumbnails.
    assert.equal(resolveThumbSrc(thumbMap, "bb-12", "20261203.webp"), null);
    // Photo is absent from a partially prepared album.
    assert.equal(resolveThumbSrc(thumbMap, "bb-13", "20261217.webp"), null);
    // Degenerate inputs.
    assert.equal(resolveThumbSrc(null, "bb-13", "group.webp"), null);
    assert.equal(resolveThumbSrc("nope", "bb-13", "group.webp"), null);
    assert.equal(resolveThumbSrc({ "bb-13/group.thumb.webp": "" }, "bb-13", "group.webp"), null);
  });
});

// ---------------------------------------------------------------------------
// WebP header parsing
// ---------------------------------------------------------------------------

describe("webp dimension parsing", () => {
  it("reads extended (VP8X) canvases", () => {
    assert.deepEqual(parseWebpDimensions(webpVp8xBytes(2000, 1330, "x")), { width: 2000, height: 1330 });
    assert.deepEqual(parseWebpDimensions(webpVp8xBytes(1, 1)), { width: 1, height: 1 });
  });

  it("reads lossy (VP8) frames with or without a prefix before the start code", () => {
    assert.deepEqual(parseWebpDimensions(webpVp8Bytes(1800, 1196, { tag: "y" })), {
      width: 1800,
      height: 1196,
    });
    assert.deepEqual(parseWebpDimensions(webpVp8Bytes(640, 480, { prefixAtZero: true })), {
      width: 640,
      height: 480,
    });
  });

  it("reads lossless (VP8L) frames", () => {
    assert.deepEqual(parseWebpDimensions(webpVp8lBytes(1536, 1152)), { width: 1536, height: 1152 });
  });

  it("rejects non-WebP, truncated and zero-dimension input", () => {
    assert.equal(parseWebpDimensions(Buffer.from("not a webp at all")), null);
    assert.equal(parseWebpDimensions(Buffer.alloc(0)), null);
    assert.equal(parseWebpDimensions(webpVp8xBytes(100, 100).subarray(0, 16)), null);
    assert.equal(parseWebpDimensions(riffWebp(Buffer.from("XXXX"))), null, "unknown chunks yield nothing");

    const zeroWidth = webpVp8Bytes(0, 100);

    assert.equal(parseWebpDimensions(zeroWidth), null, "zero dimensions are not sane");
  });

  it("parses every checked-in gallery photo (real-data regression)", async () => {
    const albums = await readdir(REAL_CONTENT_DIR, { withFileTypes: true });
    let checked = 0;

    for (const album of albums) {
      if (!album.isDirectory()) continue;

      for (const entry of await readdir(join(REAL_CONTENT_DIR, album.name))) {
        if (!/\.webp$/i.test(entry)) continue;

        const dimensions = parseWebpDimensions(await readFile(join(REAL_CONTENT_DIR, album.name, entry)));

        assert.ok(dimensions, `${album.name}/${entry} should parse`);
        assert.ok(dimensions.width >= 1 && dimensions.height >= 1);
        checked += 1;
      }
    }

    assert.ok(checked >= 50, `expected the checked-in archive, saw ${checked} photos`);
  });
});

// ---------------------------------------------------------------------------
// Thumbnail preparation helper
// ---------------------------------------------------------------------------

describe("thumbnail preparation helper", () => {
  it("scans renderable albums and skips decoys with warnings", async () => {
    const { contentDir } = await buildContentFixture();
    const { albums, warnings } = await scanAlbums(contentDir);

    assert.deepEqual(
      albums.map((album) => album.id),
      ["bb-12", "bb-13"],
    );
    assert.deepEqual(albums[0].files, ["20261203.webp"], "thumbnails and non-images are not inputs");
    assert.deepEqual(albums[1].files, ["20261217.webp", "group.webp"], "symlinked images are skipped");
    assert.ok(warnings.some((warning) => warning.includes("no-metadata")));
    assert.ok(warnings.some((warning) => warning.includes("linked.webp")));
  });

  it("decides create/regenerate/skip from content keys and bounds", () => {
    const base = {
      edge: 800,
      thumbExists: true,
      thumbSize: 100,
      sourceSha256: "a".repeat(64),
    };
    const entry = { edge: 800, sourceSha256: "a".repeat(64), thumbBytes: 100 };

    assert.equal(decidePhotoAction({ ...base, entry: null }), "create");
    assert.equal(decidePhotoAction({ ...base, thumbExists: false, thumbSize: null, entry }), "create");
    assert.equal(decidePhotoAction({ ...base, entry }), "skip");
    assert.equal(
      decidePhotoAction({ ...base, entry, sourceSha256: "b".repeat(64) }),
      "regenerate",
      "changed source content regenerates",
    );
    assert.equal(
      decidePhotoAction({ ...base, entry: { ...entry, edge: 640 } }),
      "regenerate",
      "a different requested edge regenerates",
    );
    assert.equal(
      decidePhotoAction({ ...base, entry, thumbSize: 999 }),
      "regenerate",
      "a resized or replaced thumbnail regenerates",
    );
  });

  it("creates thumbnails, writes the manifest and records size accounting", async () => {
    const { contentDir } = await buildContentFixture();
    const { calls, encoder } = stubEncoder();

    const { status, exitCode, report } = await prepareThumbnails({
      contentDir,
      encoder,
      edge: 800,
    });

    assert.equal(status, "ok");
    assert.equal(exitCode, 0);
    assert.equal(report.albums, 2);
    assert.equal(report.photos, 3);
    assert.equal(report.created.length, 3);
    assert.equal(report.regenerated.length, 0);
    assert.equal(report.skipped, 0);

    for (const album of ["bb-13", "bb-12"]) {
      for (const file of album === "bb-13" ? ["20261217.webp", "group.webp"] : ["20261203.webp"]) {
        const thumb = join(contentDir, album, file.replace(/\.webp$/i, ".thumb.webp"));
        const info = await stat(thumb);

        assert.ok(info.size > 0, `${album}/${file} thumbnail exists`);
      }
    }

    const manifest = await readManifest(contentDir);

    assert.equal(manifest.version, 1);
    assert.equal(manifest.edge, 800);
    assert.deepEqual(Object.keys(manifest.photos).sort(), [
      "bb-12/20261203.webp",
      "bb-13/20261217.webp",
      "bb-13/group.webp",
    ]);

    const large = manifest.photos["bb-13/20261217.webp"];

    assert.equal(large.width, 2000);
    assert.equal(large.height, 1330);
    assert.equal(large.thumbWidth, 800, "long edge is bounded by the requested edge");
    assert.equal(large.thumbHeight, 532, "aspect ratio is preserved");
    assert.equal(large.sourceSha256, await sha256(await readFile(join(contentDir, "bb-13", "20261217.webp"))));
    assert.match(large.thumbSha256, /^[a-f0-9]{64}$/);
    assert.ok(large.sourceBytes > 0);
    assert.equal(report.largest.length, 3);

    // Size accounting must match the manifest and the real files, computed
    // independently of the report itself.
    let sourceTotal = 0;
    let thumbTotal = 0;

    for (const [key, entry] of Object.entries(manifest.photos)) {
      sourceTotal += (await stat(join(contentDir, key))).size;
      thumbTotal += entry.thumbBytes;

      const onDisk = await stat(join(contentDir, entry.album, entry.thumb));

      assert.equal(onDisk.size, entry.thumbBytes, `${key} manifest byte count matches disk`);
    }

    assert.equal(report.bytes.sources, sourceTotal);
    assert.equal(report.bytes.thumbs, thumbTotal);
    assert.equal(report.bytes.saved, Math.max(0, sourceTotal - thumbTotal));

    // The large source went through the encoder with bounded target dims.
    const largeCall = calls.find((call) => call.sourcePath.endsWith("20261217.webp"));

    assert.ok(largeCall);
    assert.equal(largeCall.width, 800);
    assert.equal(largeCall.height, 532);
  });

  it("copies small sources instead of re-encoding them", async () => {
    const { contentDir } = await buildContentFixture();
    const { calls, encoder } = stubEncoder();

    // group.webp is 640x480, below the default 800 edge.
    await prepareThumbnails({ contentDir, encoder, edge: 800 });

    const groupCall = calls.find((call) => call.sourcePath.endsWith("group.webp"));

    assert.equal(groupCall, undefined, "small sources never reach the encoder");

    const source = await readFile(join(contentDir, "bb-13", "group.webp"));
    const thumb = await readFile(join(contentDir, "bb-13", "group.thumb.webp"));

    assert.deepEqual(thumb, source, "small thumbnails are byte-identical copies");
  });

  it("skips unchanged photos on the next run and leaves the manifest untouched", async () => {
    const { contentDir } = await buildContentFixture();
    const { calls, encoder } = stubEncoder();

    await prepareThumbnails({ contentDir, encoder });

    const manifestBefore = await readFile(join(contentDir, MANIFEST_FILE), "utf8");
    calls.length = 0;

    const { status, report } = await prepareThumbnails({ contentDir, encoder });

    assert.equal(status, "ok");
    assert.equal(report.created.length, 0);
    assert.equal(report.regenerated.length, 0);
    assert.equal(report.skipped, 3);
    assert.equal(calls.length, 0, "the encoder is not invoked when nothing changed");
    assert.equal(report.manifestWritten, false, "an all-skip run rewrites nothing");
    assert.equal(await readFile(join(contentDir, MANIFEST_FILE), "utf8"), manifestBefore);
  });

  it("regenerates only photos whose content key changed", async () => {
    const { contentDir } = await buildContentFixture();
    const { calls, encoder } = stubEncoder();

    await prepareThumbnails({ contentDir, encoder });

    // Simulate a re-exported photo: same name, different bytes, still above
    // the edge bound so the encoder runs again.
    await writeFile(join(contentDir, "bb-13", "group.webp"), webpVp8Bytes(900, 600, { tag: "new" }));
    calls.length = 0;

    const { status, report } = await prepareThumbnails({ contentDir, encoder });

    assert.equal(status, "ok");
    assert.equal(report.skipped, 2);
    assert.deepEqual(
      report.regenerated.map((item) => `${item.album}/${item.file}`),
      ["bb-13/group.webp"],
    );
    assert.equal(calls.length, 1, "only the stale photo is encoded again");

    const manifest = await readManifest(contentDir);

    assert.equal(
      manifest.photos["bb-13/group.webp"].sourceSha256,
      await sha256(await readFile(join(contentDir, "bb-13", "group.webp"))),
      "the content key tracks the new bytes",
    );
    assert.equal(manifest.photos["bb-13/group.webp"].thumbWidth, 800);
    assert.equal(manifest.photos["bb-13/group.webp"].thumbHeight, 533);
  });

  it("reports a plan and writes nothing in dry-run mode", async () => {
    const { contentDir } = await buildContentFixture();
    const before = (await listFiles(contentDir)).sort();

    const { status, report } = await prepareThumbnails({
      contentDir,
      encoder: stubEncoder().encoder,
      dryRun: true,
    });

    assert.equal(status, "ok");
    assert.equal(report.dryRun, true);
    assert.equal(report.created.length, 3);
    assert.equal(report.manifestWritten, false);
    assert.deepEqual((await listFiles(contentDir)).sort(), before, "dry run touches no files");
  });

  it("fails with an actionable report when no encoder is available and writes nothing", async () => {
    const { contentDir } = await buildContentFixture();
    const before = (await listFiles(contentDir)).sort();

    const { status, exitCode, report } = await prepareThumbnails({
      contentDir,
      encoder: null,
    });

    assert.equal(status, "no-encoder");
    assert.equal(exitCode, 1);
    assert.match(report.error, /No WebP encoder found/);
    assert.match(report.error, /cwebp/);
    assert.match(report.error, /ImageMagick/);
    assert.match(report.error, /Nothing was modified/);
    assert.deepEqual((await listFiles(contentDir)).sort(), before);
  });

  it("still skips prepared photos without an encoder", async () => {
    const { contentDir } = await buildContentFixture();

    await prepareThumbnails({ contentDir, encoder: stubEncoder().encoder });

    const { status, report } = await prepareThumbnails({ contentDir, encoder: null });

    assert.equal(status, "ok");
    assert.equal(report.skipped, 3);
    assert.equal(report.encoder, null);
  });

  it("collects encoder failures without corrupting the manifest", async () => {
    const { contentDir } = await buildContentFixture();

    const failing = async ({ thumbPath }) => {
      await writeFile(thumbPath, Buffer.alloc(0));
    };

    // Edge 64 puts every fixture photo above the copy shortcut, so all three
    // must go through the failing encoder.
    const { status, exitCode, report } = await prepareThumbnails({
      contentDir,
      encoder: failing,
      edge: 64,
    });

    assert.equal(status, "failed");
    assert.equal(exitCode, 1);
    assert.equal(report.failed.length, 3);
    assert.match(report.failed[0].reason, /empty file/);
    assert.equal(report.manifestWritten, false);

    let manifestExists = true;

    try {
      await stat(join(contentDir, MANIFEST_FILE));
    } catch {
      manifestExists = false;
    }

    assert.equal(manifestExists, false, "a fully failed run writes no manifest");
  });

  it("keeps successful results when a later photo fails and retries the rest next run", async () => {
    const { contentDir } = await buildContentFixture();

    await prepareThumbnails({ contentDir, encoder: stubEncoder().encoder });

    // Re-export two photos, then make the encoder fail only for group.webp.
    await writeFile(join(contentDir, "bb-13", "20261217.webp"), webpVp8xBytes(2001, 1330, "changed"));
    await writeFile(join(contentDir, "bb-13", "group.webp"), webpVp8Bytes(900, 600, { tag: "new" }));

    const flaky = async (options) => {
      if (options.sourcePath.endsWith("group.webp")) throw new Error("simulated encoder crash");
      await writeFile(options.thumbPath, webpVp8xBytes(4, 3, "thumb"));
    };

    const partial = await prepareThumbnails({ contentDir, encoder: flaky });

    assert.equal(partial.status, "failed");
    assert.equal(partial.report.failed.length, 1);
    assert.match(partial.report.failed[0].reason, /simulated encoder crash/);
    assert.deepEqual(
      partial.report.regenerated.map((item) => `${item.album}/${item.file}`),
      ["bb-13/20261217.webp"],
      "the other re-exported photo still succeeds",
    );

    // The successful record is kept; the failed photo keeps its stale entry.
    const partialManifest = await readManifest(contentDir);

    assert.equal(partialManifest.photos["bb-13/20261217.webp"].width, 2001);
    assert.notEqual(
      partialManifest.photos["bb-13/group.webp"].sourceSha256,
      await sha256(await readFile(join(contentDir, "bb-13", "group.webp"))),
      "a failed photo is never recorded as fresh",
    );

    // Next run: the failed photo is retried (stale content key) and succeeds.
    const retry = await prepareThumbnails({ contentDir, encoder: stubEncoder().encoder });

    assert.equal(retry.status, "ok");
    assert.equal(retry.report.failed.length, 0);
    assert.deepEqual(
      retry.report.regenerated.map((item) => `${item.album}/${item.file}`),
      ["bb-13/group.webp"],
    );
    assert.equal(retry.report.skipped, 2);

    const manifest = await readManifest(contentDir);

    assert.equal(Object.keys(manifest.photos).length, 3);
    assert.equal(
      manifest.photos["bb-13/group.webp"].sourceSha256,
      await sha256(await readFile(join(contentDir, "bb-13", "group.webp"))),
    );
  });

  it("warns and rebuilds everything when the manifest is corrupt", async () => {
    const { contentDir } = await buildContentFixture();

    await prepareThumbnails({ contentDir, encoder: stubEncoder().encoder });
    await writeFile(join(contentDir, MANIFEST_FILE), "{ not json");

    const { status, report } = await prepareThumbnails({
      contentDir,
      encoder: stubEncoder().encoder,
    });

    assert.equal(status, "ok");
    assert.ok(report.warnings.some((warning) => warning.includes("corrupt")));
    assert.equal(report.created.length, 3, "a corrupt manifest regenerates every thumbnail");
  });

  it("handles unknown-dimension sources with an auto-sized resize warning", async () => {
    const { contentDir } = await buildContentFixture();

    await writeFile(join(contentDir, "bb-12", "scan.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const { calls, encoder } = stubEncoder();
    const { status, report } = await prepareThumbnails({ contentDir, encoder });

    assert.equal(status, "ok");
    assert.ok(report.warnings.some((warning) => warning.includes("png dimensions unknown")));

    const pngCall = calls.find((call) => call.sourcePath.endsWith("scan.png"));

    assert.ok(pngCall, "non-WebP sources still go through the encoder");
    assert.equal(pngCall.width, null);
    assert.equal(pngCall.height, null);
  });

  it("validates the edge bound and never writes outside content/out", async () => {
    const { root, contentDir } = await buildContentFixture();

    await assert.rejects(
      () => prepareThumbnails({ contentDir, edge: MIN_EDGE - 1, encoder: stubEncoder().encoder }),
      /between 64 and 2048/,
    );
    await assert.rejects(
      () => prepareThumbnails({ contentDir, edge: MAX_EDGE + 1, encoder: stubEncoder().encoder }),
      /between 64 and 2048/,
    );
    await assert.rejects(
      () => prepareThumbnails({ contentDir, edge: 800.5, encoder: stubEncoder().encoder }),
      /integer/,
    );
    await assert.rejects(
      () => prepareThumbnails({ contentDir: join(root, "missing"), encoder: stubEncoder().encoder }),
      /not found/,
    );

    // A successful run stays inside the content tree.
    const { status } = await prepareThumbnails({
      contentDir,
      encoder: stubEncoder().encoder,
      edge: 640,
    });

    assert.equal(status, "ok");

    const stray = (await listFiles(root)).filter(
      (file) => !file.startsWith("content/") && file !== ".keep",
    );

    assert.deepEqual(stray, [], "nothing is written outside the content tree");

    const metadataUntouched = await readFile(join(contentDir, "bb-13", "metadata.ts"), "utf8");

    assert.equal(metadataUntouched, metadataTs("bb-13", ["20261217.webp", "group.webp"]));
  });

  it("mirrors album folders when --out differs from --content", async () => {
    const { root, contentDir } = await buildContentFixture();
    const outDir = join(root, "prepared-thumbs");

    const { status } = await prepareThumbnails({
      contentDir,
      outDir,
      encoder: stubEncoder().encoder,
    });

    assert.equal(status, "ok");

    const manifest = await readManifest(outDir);

    assert.deepEqual(Object.keys(manifest.photos).sort(), [
      "bb-12/20261203.webp",
      "bb-13/20261217.webp",
      "bb-13/group.webp",
    ]);

    const thumb = await stat(join(outDir, "bb-13", "20261217.thumb.webp"));

    assert.ok(thumb.size > 0);

    const sourceThumb = await stat(join(contentDir, "bb-13", "20261217.thumb.webp")).catch(() => null);

    assert.equal(sourceThumb, null, "sources stay untouched when out is elsewhere");
  });

  it("tolerates an empty content tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "kw-w5-empty-"));
    roots.push(root);

    const emptyDir = join(root, "empty");
    await mkdir(emptyDir);

    const { status, report } = await prepareThumbnails({
      contentDir: emptyDir,
      encoder: stubEncoder().encoder,
    });

    assert.equal(status, "ok");
    assert.equal(report.albums, 0);
    assert.equal(report.photos, 0);
  });
});

// ---------------------------------------------------------------------------
// CLI surface
// ---------------------------------------------------------------------------

describe("thumbnail CLI", () => {
  it("parses options with defaults and bounded integers", () => {
    const defaults = parsePrepareArgs([]);

    assert.equal(defaults.edge, DEFAULT_EDGE);
    assert.equal(defaults.outDir, defaults.contentDir);
    assert.equal(defaults.dryRun, false);
    assert.equal(defaults.json, false);

    const parsed = parsePrepareArgs([
      "--content", "/tmp/photos",
      "--out=/tmp/out",
      "--edge", "640",
      "--warn-bytes", "1000",
      "--dry-run",
      "--json",
    ]);

    assert.equal(parsed.contentDir, "/tmp/photos");
    assert.equal(parsed.outDir, "/tmp/out");
    assert.equal(parsed.edge, 640);
    assert.equal(parsed.warnBytes, 1000);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.json, true);

    assert.throws(() => parsePrepareArgs(["--edge", "10"]), /between/);
    assert.throws(() => parsePrepareArgs(["--edge", "99999"]), /between/);
    assert.throws(() => parsePrepareArgs(["--edge", "abc"]), /integer/);
    assert.throws(() => parsePrepareArgs(["--bogus"]), /Unknown option/);
    assert.throws(() => parsePrepareArgs(["--edge"]), /requires a value/);
  });

  it("end-to-end: prepares with a fake cwebp on PATH, then skips on the second run", async () => {
    const { root, contentDir } = await buildContentFixture();

    // A stand-in cwebp: answers -version and writes a small synthetic WebP
    // to the -o target, so the real detection path runs without image tools.
    const binDir = join(root, "bin");
    await mkdir(binDir);

    const fakeCwebp = join(binDir, "cwebp");
    await writeFile(
      fakeCwebp,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("-version")) {
  console.log("cwebp version 1.3.0 (kw-w5 fake)");
  process.exit(0);
}
const outIndex = args.indexOf("-o");
const out = outIndex >= 0 ? args[outIndex + 1] : args[args.length - 1];
const width = 64;
const height = 48;
const vp8x = Buffer.alloc(10);
vp8x.writeUIntLE(width - 1, 4, 3);
vp8x.writeUIntLE(height - 1, 7, 3);
const chunk = Buffer.concat([Buffer.from("VP8X"), Buffer.from([10, 0, 0, 0]), vp8x]);
const body = Buffer.concat([chunk, Buffer.from("fake")]);
const buffer = Buffer.concat([
  Buffer.from("RIFF"),
  (() => { const b = Buffer.alloc(4); b.writeUInt32LE(4 + body.length, 0); return b; })(),
  Buffer.from("WEBP"),
  body,
]);
require("fs").writeFileSync(out, buffer);
`,
    );
    await chmod(fakeCwebp, 0o755);

    const first = runCli(["--content", contentDir, "--json"], {
      env: { PATH: `${binDir}:${process.env.PATH}` },
    });

    assert.equal(first.status, 0, first.stderr);

    const firstReport = JSON.parse(first.stdout);

    assert.equal(firstReport.encoder, "cwebp");
    assert.equal(firstReport.created.length, 3);

    const manifest = await readManifest(contentDir);

    assert.deepEqual(Object.keys(manifest.photos).sort(), [
      "bb-12/20261203.webp",
      "bb-13/20261217.webp",
      "bb-13/group.webp",
    ]);

    const second = runCli(["--content", contentDir, "--json"], {
      env: { PATH: `${binDir}:${process.env.PATH}` },
    });

    assert.equal(second.status, 0, second.stderr);

    const secondReport = JSON.parse(second.stdout);

    assert.equal(secondReport.skipped, 3);
    assert.equal(secondReport.created.length, 0);
    assert.equal(secondReport.manifestWritten, false);
  });

  it("end-to-end: exits 1 with encoder guidance when PATH has no encoder", async () => {
    const { contentDir } = await buildContentFixture();

    const result = runCli(["--content", contentDir], { env: { PATH: "/nonexistent-kw-w5" } });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /No WebP encoder found/);
    assert.match(result.stderr, /cwebp/);
  });

  it("end-to-end: exit codes for usage errors, help and dry runs", async () => {
    const help = runCli(["--help"]);

    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node tools\/kw-photos\/prepare-thumbnails.mjs/);

    const badEdge = runCli(["--edge", "10"]);

    assert.equal(badEdge.status, 2);
    assert.match(badEdge.stderr, /between/);

    const missingDir = runCli(["--content", "/nonexistent-kw-w5-content"]);

    assert.equal(missingDir.status, 2);
    assert.match(missingDir.stderr, /not found/);

    const { contentDir } = await buildContentFixture();
    const dryRun = runCli(["--content", contentDir, "--dry-run", "--json"], {
      env: { PATH: "/nonexistent-kw-w5" },
    });

    assert.equal(dryRun.status, 0, "a dry run needs no encoder");

    const dryReport = JSON.parse(dryRun.stdout);

    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.created.length, 3);
  });
});

// ---------------------------------------------------------------------------
// Photos component contract (structural guards; behaviour lives in photos.mjs)
// ---------------------------------------------------------------------------

describe("Photos component contract", () => {
  const componentPath = join(REPO_ROOT, "src", "gallery", "Photos.tsx");

  it("is a default-exported component taking an optional album id", async () => {
    const source = await readFile(componentPath, "utf8");

    assert.match(source, /export default function Photos\(\{ id = null \}/);
    assert.match(source, /import \{ photoSections \} from "\.\.\/content\/photos"/);
    assert.match(source, /import \{[^}]*buildAlbums[^}]*\} from "\.\/photos\.mjs"/);
  });

  it("lazy-loads grid images and never fetches data or reads env at runtime", async () => {
    const source = await readFile(componentPath, "utf8");

    assert.equal(source.includes("fetch("), false, "no runtime data fetch");
    assert.equal(source.includes("import.meta.env"), false, "no env access");
    assert.match(source, /loading="lazy"/);
    assert.match(source, /decoding="async"/);
  });

  it("renders an accessible fullscreen viewer", async () => {
    const source = await readFile(componentPath, "utf8");

    assert.match(source, /role="dialog"/);
    assert.match(source, /aria-modal="true"/);
    assert.match(source, /"Escape"/);
    assert.match(source, /"ArrowRight"/);
    assert.match(source, /"ArrowLeft"/);
    assert.match(source, /onTouchStart/);
    assert.match(source, /onTouchEnd/);
    assert.match(source, /aria-live="polite"/);
    assert.match(source, /viewer-thumbs/);
  });
});