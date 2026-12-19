#!/usr/bin/env node
// Incremental local thumbnail preparation for the KW Tekken photo galleries.
//
// Scans the checked-in photo content tree (src/content/photos by default),
// derives a bounded-size WebP thumbnail for every photo, and records a
// deterministic manifest (thumbnails.json) keyed by the SHA-256 of each
// source file's content. Unchanged photos are skipped on later runs, so the
// helper stays cheap as the archive grows.
//
// Offline only: no network, no CDN, no npm dependencies. Encoding uses a
// locally installed tool when one is available (cwebp first, then
// ImageMagick); when no encoder exists the run fails with an actionable
// report instead of guessing. Tests inject a stub encoder, so the whole
// pipeline is exercisable without any image tooling.
//
// Usage: node tools/kw-photos/prepare-thumbnails.mjs [options]

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { isImagePath, thumbnailFileName } from "../../src/gallery/photos.mjs";

/** Default thumbnail long edge in pixels; bounded by MIN_EDGE/MAX_EDGE. */
export const DEFAULT_EDGE = 800;
export const MIN_EDGE = 64;
export const MAX_EDGE = 2048;

/** Per-thumb byte threshold that triggers a size-accounting warning. */
export const DEFAULT_WARN_BYTES = 200_000;

/** WebP encode quality for thumbnails. */
export const THUMB_QUALITY = 80;

export const MANIFEST_FILE = "thumbnails.json";
export const MANIFEST_VERSION = 1;

/** Album folders and photo file names must stay plain and URL-safe. */
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const THUMB_MARKER_PATTERN = /\.thumb\.(avif|webp|png|jpe?g)$/i;

export const USAGE = `Usage: node tools/kw-photos/prepare-thumbnails.mjs [options]

Prepares bounded-size WebP thumbnails for the photo galleries, incrementally.
Offline only: no network, no CDN, no dependencies. Needs a local encoder
(cwebp or ImageMagick) whenever something must be (re)generated; already
prepared photos are skipped without one.

  --content <dir>    photo content tree (default src/content/photos; each
                     album is a folder with a metadata.ts and image files)
  --out <dir>        where thumbnails and the manifest go (default: --content;
                     thumbnails mirror the album folders)
  --edge <px>        thumbnail long edge, ${MIN_EDGE}-${MAX_EDGE} (default ${DEFAULT_EDGE})
  --warn-bytes <n>   warn when a thumbnail exceeds n bytes (default ${DEFAULT_WARN_BYTES})
  --dry-run          report the plan without writing anything
  --json             print the machine-readable report instead of text
  -h, --help         show this help

Exit codes: 0 prepared (or nothing to do), 1 failed or no encoder available,
2 usage error. On failure the manifest is only written for photos that did
succeed, so the next run retries the rest.`;

function isDirectExecution(importMetaUrl, entry = process.argv[1]) {
  if (!entry) return false;

  try {
    return pathToFileURL(resolve(entry)).href === importMetaUrl;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// WebP header parsing (VP8X / VP8 / VP8L), no dependencies
// ---------------------------------------------------------------------------

function readAscii(bytes, offset, length) {
  let out = "";

  for (let index = offset; index < offset + length && index < bytes.length; index += 1) {
    out += String.fromCharCode(bytes[index]);
  }

  return out;
}

function readUIntLE(bytes, offset, byteLength) {
  let value = 0;

  for (let index = offset + byteLength - 1; index >= offset; index -= 1) {
    value = value * 256 + bytes[index];
  }

  return value;
}

function indexOfSequence(bytes, sequence) {
  for (let start = 0; start + sequence.length <= bytes.length; start += 1) {
    let matched = true;

    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (bytes[start + offset] !== sequence[offset]) {
        matched = false;
        break;
      }
    }

    if (matched) return start;
  }

  return -1;
}

function saneDimensions(width, height) {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 1 &&
    width <= 65536 &&
    height >= 1 &&
    height <= 65536
  );
}

/**
 * Pixel dimensions of a WebP file, or null when the file is not a readable
 * WebP. Handles the extended (VP8X), lossy (VP8) and lossless (VP8L) forms.
 */
export function parseWebpDimensions(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null;
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WEBP") return null;

  const riffSize = readUIntLE(bytes, 4, 4);
  const end = Math.min(bytes.length, 12 + riffSize);
  let pos = 12;

  while (pos + 8 <= end) {
    const tag = readAscii(bytes, pos, 4);
    const chunkSize = readUIntLE(bytes, pos + 4, 4);
    const dataStart = pos + 8;
    const dataEnd = Math.min(dataStart + chunkSize, bytes.length);

    if (tag === "VP8X") {
      if (dataStart + 10 > bytes.length) return null;

      const width = readUIntLE(bytes, dataStart + 4, 3) + 1;
      const height = readUIntLE(bytes, dataStart + 7, 3) + 1;

      return saneDimensions(width, height) ? { width, height } : null;
    }

    if (tag === "VP8 ") {
      const payload = bytes.subarray(dataStart, dataEnd);
      // The lossy frame carries a 0x9d 0x01 0x2a start code ahead of the
      // 14-bit width/height fields; some encoders prepend a few bytes.
      const start = indexOfSequence(payload, [0x9d, 0x01, 0x2a]);

      if (start === -1 || start + 7 > payload.length) return null;

      const width = readUIntLE(payload, start + 3, 2) & 0x3fff;
      const height = readUIntLE(payload, start + 5, 2) & 0x3fff;

      return saneDimensions(width, height) ? { width, height } : null;
    }

    if (tag === "VP8L") {
      const payload = bytes.subarray(dataStart, dataEnd);

      if (payload.length < 5 || payload[0] !== 0x2f) return null;

      const packed = readUIntLE(payload, 1, 4);
      const width = (packed & 0x3fff) + 1;
      const height = ((packed >>> 14) & 0x3fff) + 1;

      return saneDimensions(width, height) ? { width, height } : null;
    }

    pos = dataStart + chunkSize + (chunkSize % 2);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Content scanning
// ---------------------------------------------------------------------------

/**
 * Albums in the content tree: directories that carry a metadata.ts (the site
 * only renders those) and at least one image file. Symlinks, unsafe names and
 * previously generated thumbnails are never treated as inputs.
 */
export async function scanAlbums(contentDir) {
  const entries = await readdir(contentDir, { withFileTypes: true });
  const albums = [];
  const warnings = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;

    if (!SAFE_NAME_PATTERN.test(entry.name)) {
      warnings.push(`skipping folder "${entry.name}": name is not plain and URL-safe`);
      continue;
    }

    const albumDir = join(contentDir, entry.name);

    try {
      await lstat(join(albumDir, "metadata.ts"));
    } catch {
      warnings.push(
        `skipping folder "${entry.name}": no metadata.ts, so the site does not render it`,
      );
      continue;
    }

    const files = [];

    for (const child of (await readdir(albumDir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (!isImagePath(child.name) || THUMB_MARKER_PATTERN.test(child.name)) continue;

      if (!SAFE_NAME_PATTERN.test(child.name)) {
        warnings.push(`skipping "${entry.name}/${child.name}": name is not plain and URL-safe`);
        continue;
      }

      if (child.isSymbolicLink()) {
        warnings.push(`skipping "${entry.name}/${child.name}": symlinks are never followed`);
        continue;
      }

      if (!child.isFile()) continue;

      files.push(child.name);
    }

    albums.push({ id: entry.name, dir: albumDir, files });
  }

  return { albums, warnings };
}

// ---------------------------------------------------------------------------
// Manifest (content keys + size accounting)
// ---------------------------------------------------------------------------

function emptyManifest() {
  return { version: MANIFEST_VERSION, edge: DEFAULT_EDGE, photos: {} };
}

function isManifestEntry(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof value.album === "string" &&
    typeof value.file === "string" &&
    typeof value.thumb === "string" &&
    typeof value.sourceSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.sourceSha256) &&
    Number.isInteger(value.thumbBytes) &&
    Number.isInteger(value.edge)
  );
}

/**
 * Load thumbnails.json. A missing manifest starts empty; a corrupt one is
 * ignored with a warning (everything regenerates), never fatal.
 */
export async function loadManifest(manifestPath) {
  let raw;

  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { manifest: emptyManifest(), warnings: [] };
    }

    throw error;
  }

  let parsed;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      manifest: emptyManifest(),
      warnings: [`${MANIFEST_FILE} is corrupt; regenerating every thumbnail`],
    };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== MANIFEST_VERSION ||
    !parsed.photos ||
    typeof parsed.photos !== "object" ||
    Array.isArray(parsed.photos)
  ) {
    return {
      manifest: emptyManifest(),
      warnings: [`${MANIFEST_FILE} has an unexpected shape; regenerating every thumbnail`],
    };
  }

  const photos = {};
  let dropped = 0;

  for (const [key, entry] of Object.entries(parsed.photos)) {
    if (isManifestEntry(entry)) photos[key] = entry;
    else dropped += 1;
  }

  const warnings = [];

  if (dropped > 0) warnings.push(`${MANIFEST_FILE}: dropped ${dropped} malformed entr${dropped === 1 ? "y" : "ies"}`);

  return { manifest: { version: MANIFEST_VERSION, edge: parsed.edge, photos }, warnings };
}

function serializeManifest(manifest) {
  const photos = {};

  for (const key of Object.keys(manifest.photos).sort()) photos[key] = manifest.photos[key];

  return `${JSON.stringify({ version: MANIFEST_VERSION, edge: manifest.edge, photos }, null, 2)}\n`;
}

/**
 * Incremental decision for one photo. "skip" requires the recorded entry to
 * match the current content key, the requested edge and the thumbnail's real
 * size; anything else (new photo, changed source, changed edge, missing or
 * resized thumbnail) regenerates.
 */
export function decidePhotoAction({ entry, edge, thumbExists, thumbSize, sourceSha256 }) {
  if (!thumbExists) return "create";
  if (!entry) return "create";
  if (!Number.isInteger(edge) || entry.edge !== edge) return "regenerate";
  if (entry.sourceSha256 !== sourceSha256) return "regenerate";

  if (Number.isInteger(thumbSize) && entry.thumbBytes !== thumbSize) return "regenerate";

  return "skip";
}

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------

const ENCODER_CANDIDATES = [
  { name: "cwebp", command: "cwebp" },
  { name: "magick", command: "magick" },
  { name: "convert", command: "convert" },
];

/** First locally installed encoder, or null. Never reaches the network. */
export function detectEncoder() {
  for (const candidate of ENCODER_CANDIDATES) {
    try {
      const result = spawnSync(candidate.command, ["-version"], {
        encoding: "utf8",
        timeout: 10_000,
      });

      if (result && result.status === 0) return { name: candidate.name, command: candidate.command };
    } catch {
      // Keep probing the remaining candidates.
    }
  }

  return null;
}

/**
 * Default encoder: shells out to the detected local tool. `width`/`height`
 * are the exact aspect-preserving target when the source dimensions are
 * known; otherwise the edge bounds the long side via the tool's auto mode.
 */
export function makeCliEncoder(encoderInfo = detectEncoder()) {
  if (!encoderInfo) return null;

  return async function encodeWithCli({ sourcePath, thumbPath, width, height, edge }) {
    const args =
      encoderInfo.name === "cwebp"
        ? Number.isInteger(width) && Number.isInteger(height)
          ? ["-quiet", "-q", String(THUMB_QUALITY), "-resize", String(width), String(height), sourcePath, "-o", thumbPath]
          : ["-quiet", "-q", String(THUMB_QUALITY), "-resize", "0", String(edge), sourcePath, "-o", thumbPath]
        : [sourcePath, "-resize", Number.isInteger(width) && Number.isInteger(height) ? `${width}x${height}` : `x${edge}`, thumbPath];

    const result = spawnSync(encoderInfo.command, args, {
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    });

    if (!result || result.status !== 0) {
      const detail = result?.stderr?.trim() || result?.error?.message || `exit ${result?.status}`;

      throw new Error(`${encoderInfo.command} failed: ${detail}`);
    }
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function targetDimensions(dimensions, edge) {
  if (!dimensions) return { width: null, height: null };

  const longEdge = Math.max(dimensions.width, dimensions.height);

  if (longEdge <= edge) return { width: dimensions.width, height: dimensions.height };

  const scale = edge / longEdge;

  return {
    width: Math.max(1, Math.round(dimensions.width * scale)),
    height: Math.max(1, Math.round(dimensions.height * scale)),
  };
}

async function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const NO_ENCODER_ERROR =
  "No WebP encoder found. Install one of these and re-run:\n" +
  "  - webp (provides cwebp):  e.g. sudo apt install webp  /  brew install webp\n" +
  "  - ImageMagick:            e.g. sudo apt install imagemagick  /  brew install imagemagick\n" +
  "Nothing was modified; --dry-run shows the plan without an encoder.";

/**
 * Prepare thumbnails for every photo in the content tree, in two passes:
 * plan (read sources, apply content keys, decide create/regenerate/skip)
 * then execute (copy or encode, record, write the manifest). Nothing is
 * written when no encoder is available and something needs generating.
 * Returns `{ status, exitCode, report }`; `status` is "ok" (exit 0) when
 * everything needed succeeded, "no-encoder" or "failed" (exit 1) otherwise.
 * Pass `encoder: null` to force the no-encoder path (tests), or a stub
 * function to run the pipeline without image tooling.
 */
export async function prepareThumbnails({
  contentDir,
  outDir = contentDir,
  edge = DEFAULT_EDGE,
  warnBytes = DEFAULT_WARN_BYTES,
  dryRun = false,
  encoder,
} = {}) {
  const report = {
    dryRun: Boolean(dryRun),
    contentDir,
    outDir,
    edge,
    warnBytes,
    albums: 0,
    photos: 0,
    encoder: null,
    created: [],
    regenerated: [],
    skipped: 0,
    failed: [],
    warnings: [],
    bytes: { sources: 0, thumbs: 0, saved: 0 },
    largest: [],
    manifestWritten: false,
  };

  if (!contentDir || !isAbsolute(contentDir)) {
    throw new Error("contentDir must be an absolute path");
  }

  if (!Number.isInteger(edge) || edge < MIN_EDGE || edge > MAX_EDGE) {
    throw new Error(`edge must be an integer between ${MIN_EDGE} and ${MAX_EDGE}`);
  }

  let contentStat;

  try {
    contentStat = await stat(contentDir);
  } catch {
    throw new Error(`content directory not found: ${contentDir}`);
  }

  if (!contentStat.isDirectory()) throw new Error(`content path is not a directory: ${contentDir}`);

  const { albums, warnings } = await scanAlbums(contentDir);

  report.albums = albums.length;
  report.warnings.push(...warnings);

  const manifestPath = join(outDir, MANIFEST_FILE);
  const { manifest, warnings: manifestWarnings } = await loadManifest(manifestPath);

  report.warnings.push(...manifestWarnings);
  manifest.edge = edge;

  const detected = encoder === undefined ? detectEncoder() : null;
  const resolvedEncoder =
    encoder !== undefined ? encoder : detected ? makeCliEncoder(detected) : null;

  report.encoder =
    encoder !== undefined ? (encoder === null ? null : "injected") : detected ? detected.name : null;

  // Pass 1: plan. Read every source, apply the content key, and decide what
  // (if anything) has to be generated. No writes happen in this pass.
  const plan = [];
  let sourceReadFailures = 0;

  for (const album of albums) {
    for (const file of album.files) {
      report.photos += 1;

      const key = `${album.id}/${file}`;
      const sourcePath = join(album.dir, file);
      const thumbName = thumbnailFileName(file);
      const thumbDir = outDir === contentDir ? album.dir : join(outDir, album.id);
      const thumbPath = join(thumbDir, thumbName ?? `${file}.thumb`);
      const entry = manifest.photos[key] ?? null;

      let sourceBytes;
      let sourceSha256;

      try {
        sourceBytes = await readFile(sourcePath);
        sourceSha256 = await sha256Bytes(sourceBytes);
      } catch (error) {
        sourceReadFailures += 1;
        report.failed.push({ album: album.id, file, reason: `cannot read source: ${error.message}` });
        continue;
      }

      report.bytes.sources += sourceBytes.length;

      let thumbSize = null;

      try {
        thumbSize = (await stat(thumbPath)).size;
      } catch {
        thumbSize = null;
      }

      const action = decidePhotoAction({
        entry,
        edge,
        thumbExists: thumbSize !== null,
        thumbSize,
        sourceSha256,
      });

      if (action === "skip") {
        report.skipped += 1;
        continue;
      }

      const isWebp = /\.webp$/i.test(file);
      const dimensions = isWebp ? parseWebpDimensions(sourceBytes) : null;

      if (!dimensions) {
        report.warnings.push(
          isWebp
            ? `${key}: could not parse WebP dimensions; encoding with an auto-sized resize`
            : `${key}: ${file.slice(file.lastIndexOf(".") + 1)} dimensions unknown; encoding with an auto-sized resize`,
        );
      }

      plan.push({
        key,
        album: album.id,
        file,
        thumb: thumbName,
        thumbPath,
        thumbDir,
        action,
        sourcePath,
        sourceBytes,
        sourceSha256,
        dimensions,
        target: targetDimensions(dimensions, edge),
      });
    }
  }

  if (plan.length > 0 && resolvedEncoder === null) {
    // Sources at or below the edge bound are copied without an encoder; only
    // a plan that actually needs encoding blocks here (dry runs never write).
    const needsEncoding = plan.some(
      (item) =>
        !(
          /\.webp$/i.test(item.file) &&
          item.dimensions !== null &&
          Math.max(item.dimensions.width, item.dimensions.height) <= edge
        ),
    );

    if (!dryRun && needsEncoding) {
      return { status: "no-encoder", exitCode: 1, report: { ...report, error: NO_ENCODER_ERROR } };
    }
  }

  // Pass 2: execute.
  if (!dryRun) {
    for (const item of plan) {
      try {
        await mkdir(item.thumbDir, { recursive: true });

        const copyShortcut =
          /\.webp$/i.test(item.file) &&
          item.dimensions !== null &&
          Math.max(item.dimensions.width, item.dimensions.height) <= edge;

        if (copyShortcut) {
          await copyFile(item.sourcePath, item.thumbPath);
        } else {
          await resolvedEncoder({
            sourcePath: item.sourcePath,
            thumbPath: item.thumbPath,
            width: item.target.width,
            height: item.target.height,
            edge,
            dimensions: item.dimensions,
          });
        }

        const thumbBytes = await readFile(item.thumbPath);

        if (thumbBytes.length === 0) throw new Error("encoder produced an empty file");

        manifest.photos[item.key] = {
          album: item.album,
          file: item.file,
          thumb: item.thumb,
          edge,
          width: item.dimensions ? item.dimensions.width : null,
          height: item.dimensions ? item.dimensions.height : null,
          thumbWidth: item.target.width,
          thumbHeight: item.target.height,
          sourceBytes: item.sourceBytes.length,
          sourceSha256: item.sourceSha256,
          thumbBytes: thumbBytes.length,
          thumbSha256: await sha256Bytes(thumbBytes),
        };

        if (thumbBytes.length > warnBytes) {
          report.warnings.push(
            `${item.key}: thumbnail is ${thumbBytes.length} bytes (above the ${warnBytes} byte warning threshold)`,
          );
        }

        const summary = { album: item.album, file: item.file, thumb: item.thumb, bytes: thumbBytes.length };

        if (item.action === "create") report.created.push(summary);
        else report.regenerated.push(summary);
      } catch (error) {
        report.failed.push({ album: item.album, file: item.file, reason: error.message });
      }
    }
  } else {
    for (const item of plan) {
      const planned = { album: item.album, file: item.file, thumb: item.thumb, action: item.action };

      if (item.action === "create") report.created.push(planned);
      else report.regenerated.push(planned);
    }
  }

  for (const entry of Object.values(manifest.photos)) {
    report.bytes.thumbs += entry.thumbBytes;
  }

  report.bytes.saved = Math.max(0, report.bytes.sources - report.bytes.thumbs);

  report.largest = Object.values(manifest.photos)
    .map((entry) => ({ path: `${entry.album}/${entry.thumb}`, bytes: entry.thumbBytes }))
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
    .slice(0, 5);

  const manifestDirty = !dryRun && (report.created.length > 0 || report.regenerated.length > 0);

  if (manifestDirty) {
    try {
      await writeFile(manifestPath, serializeManifest(manifest), "utf8");
      report.manifestWritten = true;
    } catch (error) {
      report.failed.push({ album: null, file: MANIFEST_FILE, reason: `cannot write manifest: ${error.message}` });
    }
  }

  if (report.failed.length > 0 || sourceReadFailures > 0) {
    return { status: "failed", exitCode: 1, report };
  }

  return { status: "ok", exitCode: 0, report };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parsePrepareArgs(argv = []) {
  const options = {
    contentDir: resolve("src/content/photos"),
    outDir: null,
    edge: DEFAULT_EDGE,
    warnBytes: DEFAULT_WARN_BYTES,
    dryRun: false,
    json: false,
    help: false,
  };

  const requireInteger = (name, value, { min, max } = {}) => {
    const parsed = Number(value);

    if (!Number.isInteger(parsed)) throw new Error(`${name} must be an integer`);
    if (min !== undefined && max !== undefined && (parsed < min || parsed > max)) {
      throw new Error(`${name} must be between ${min} and ${max}`);
    }
    if (min !== undefined && parsed < min) throw new Error(`${name} must be >= ${min}`);
    if (max !== undefined && parsed > max) throw new Error(`${name} must be <= ${max}`);

    return parsed;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const inlineValue = equals === -1 ? null : arg.slice(equals + 1);

    const valueFor = () => {
      if (inlineValue !== null) {
        if (inlineValue === "") throw new Error(`${name} requires a value`);

        return inlineValue;
      }

      const value = argv[index + 1];

      if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);

      index += 1;

      return value;
    };

    if (name === "--help" || name === "-h") options.help = true;
    else if (name === "--json") options.json = true;
    else if (name === "--dry-run") options.dryRun = true;
    else if (name === "--content") options.contentDir = resolve(valueFor());
    else if (name === "--out") options.outDir = resolve(valueFor());
    else if (name === "--edge") options.edge = requireInteger(name, valueFor(), { min: MIN_EDGE, max: MAX_EDGE });
    else if (name === "--warn-bytes") options.warnBytes = requireInteger(name, valueFor(), { min: 1 });
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (options.outDir === null) options.outDir = options.contentDir;

  return options;
}

function formatBytes(bytes) {
  return `${bytes} bytes (${(bytes / (1024 * 1024)).toFixed(2)} MiB)`;
}

function printReport(report, log, warn) {
  const mode = report.dryRun ? "dry run" : "thumbnails";

  log(`KW photo ${mode}: ${report.albums} album(s), ${report.photos} photo(s) - edge ${report.edge}px`);
  log(`  content:  ${report.contentDir}`);
  log(`  out:      ${report.outDir}`);
  log(`  encoder:  ${report.encoder ?? "none detected"}`);
  log(
    `  created:  ${report.created.length}, regenerated: ${report.regenerated.length}, skipped: ${report.skipped}, failed: ${report.failed.length}`,
  );
  log(
    `  bytes:    sources ${formatBytes(report.bytes.sources)} -> thumbnails ${formatBytes(report.bytes.thumbs)} (saved ${formatBytes(report.bytes.saved)})`,
  );

  if (report.manifestWritten) log(`  manifest: ${join(report.outDir, MANIFEST_FILE)} written`);

  if (report.largest.length > 0) {
    log("  largest thumbnails:");

    for (const contributor of report.largest) {
      log(`    ${String(contributor.bytes).padStart(10)}  ${contributor.path}`);
    }
  }

  for (const failure of report.failed) {
    warn(`  failed: ${failure.album ? `${failure.album}/${failure.file}` : failure.file}: ${failure.reason}`);
  }

  for (const message of report.warnings) warn(`  warning: ${message}`);
}

export async function main({ argv = process.argv.slice(2), log = console.log, warn = console.warn, error = console.error } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) {
    log(USAGE);

    return { status: "help", exitCode: 0 };
  }

  let options;

  try {
    options = parsePrepareArgs(argv);
  } catch (err) {
    error(`${err.message}\n\n${USAGE}`);

    return { status: "failed", exitCode: 2 };
  }

  let result;

  try {
    result = await prepareThumbnails(options);
  } catch (err) {
    error(`${err.message}\n\n${USAGE}`);

    return { status: "failed", exitCode: 2 };
  }

  if (options.json) log(JSON.stringify(result.report, null, 2));
  else printReport(result.report, log, warn);

  if (result.status === "no-encoder") error(result.report.error);

  return { status: result.status, exitCode: result.exitCode };
}

if (isDirectExecution(import.meta.url)) {
  process.exitCode = (await main()).exitCode;
}