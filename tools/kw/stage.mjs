#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

export const MIB = 1024 * 1024;

/** Hard project budget for the current highlights library, posters included (contract). */
export const HIGHLIGHTS_BUDGET_BYTES = 96 * MIB;

/** Approximate per-clip target (~7 MB); the stager warns above 9 MB. */
export const CLIP_TARGET_BYTES = 7_000_000;
export const CLIP_TARGET_WARN_BYTES = 9_000_000;

export const DEFAULT_WARN_MIB = 400;
export const DEFAULT_MAX_MIB = 700;
export const MAX_CLIP_SECONDS = 15;

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const ROOT_KEYS = ["version", "event", "clips"];
const EVENT_KEYS = ["id", "name", "date"];
const CLIP_KEYS = [
  "id",
  "players",
  "round",
  "videoId",
  "startSeconds",
  "durationSeconds",
  "mp4",
  "poster",
  "bytes",
];
const PLAYER_KEYS = ["tag", "character"];
const OMISSION_KEYS = ["match", "reason"];
const OMISSION_OPTIONAL_KEYS = ["videoId"];

const MEDIA_TOP_LEVEL_FILES = ["checksums.json", "highlights.json", "omissions.json"];
const MEDIA_TOP_LEVEL_DIRS = ["media"];
const CHECKSUMS_FILE = "checksums.json";
const MANIFEST_FILE = "highlights.json";
const OMISSIONS_FILE = "omissions.json";

const POSTER_EXTENSION_PATTERN = /\.(webp|png|jpg|jpeg)$/i;
const PHOTO_EXTENSIONS = new Set([".avif", ".webp", ".png", ".jpg", ".jpeg"]);
const REQUIRED_DIST_FILES = ["index.html", "CNAME", "privacy/index.html"];

const USAGE = `Usage: node tools/kw/stage.mjs --media <dir> --dist <dir> --out <dir> [options]

Validates a prepared highlights media directory and a clean Vite dist, then
assembles a complete Pages candidate atomically. Offline only: no downloads,
no workflow changes, no commits.

  --media <dir>      prepared media directory (highlights.json, checksums.json,
                     media/highlights/<version>/ assets, optional omissions.json)
  --dist <dir>       clean Vite dist directory (must contain index.html, CNAME
                     and privacy/index.html)
  --out <dir>        parent directory for versioned candidates (created if absent)
  --warn-mib <n>     site-size warning threshold in MiB (default 400)
  --max-mib <n>      site-size hard stop in MiB; refuses to emit (default 700)
  --state-file <f>   photo-growth state file (default <out>/.kw-stage-state.json)
  --json             print the machine-readable report instead of text
  -h, --help         show this help

Exit codes: 0 staged, 1 validation failed, 2 usage error or budget hard stop.
On any failure no candidate is produced and previous candidates are untouched.`;

function isDirectExecution(importMetaUrl, entry = process.argv[1]) {
  if (!entry) return false;

  try {
    return pathToFileURL(resolve(entry)).href === importMetaUrl;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isInside(child, parent) {
  const rel = relative(parent, child);

  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Plain-text rule from the contract: non-blank, no control chars, no URLs/schemes. */
function plainTextProblem(value, label) {
  if (typeof value !== "string") return `${label} must be a string`;
  if (!value || value.trim() !== value) return `${label} must be non-blank with no surrounding whitespace`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return `${label} must not contain control characters`;
  if (value.includes("://")) return `${label} must be plain text (no URLs or schemes)`;

  return null;
}

function checkExactKeys(value, allowed, label, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${label} must be an object`);

    return false;
  }

  const keys = Object.keys(value);

  for (const key of keys) {
    if (!allowed.includes(key)) errors.push(`${label}: unexpected key "${key}"`);
  }

  for (const key of allowed) {
    if (!keys.includes(key)) errors.push(`${label}: missing key "${key}"`);
  }

  return true;
}

/**
 * Parses a manifest asset path. It must be a site-relative path under
 * media/highlights/<version>/ with plain safe segments: no schemes, queries,
 * traversal, backslashes or absolute paths.
 */
function parseHighlightPath(value, kind) {
  const label = `highlights.json ${kind}`;

  if (typeof value !== "string") return { problem: `${label} must be a string` };
  if (value.startsWith("/") || value.includes("\\") || value.includes(":") || value.includes("?") || value.includes("#")) {
    return { problem: `${label} must be a relative site path (no scheme, query, backslash or absolute path): ${value}` };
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

/** Pure structural validation of the highlights.json contract. */
export function validateManifest(manifest) {
  const errors = [];
  const clips = [];

  if (!isPlainObject(manifest)) {
    return { errors: ["highlights.json must be a JSON object"], clips };
  }

  checkExactKeys(manifest, ROOT_KEYS, "highlights.json", errors);

  if (manifest.version !== undefined && (!Number.isInteger(manifest.version) || manifest.version < 1)) {
    errors.push("highlights.json version must be an integer >= 1");
  }

  if (manifest.event !== undefined) {
    if (checkExactKeys(manifest.event, EVENT_KEYS, "event", errors)) {
      const idProblem = plainTextProblem(manifest.event.id, "event.id");
      const nameProblem = plainTextProblem(manifest.event.name, "event.name");

      if (idProblem) errors.push(idProblem);
      if (nameProblem) errors.push(nameProblem);

      const date = manifest.event.date;

      if (typeof date !== "string" || !DATE_PATTERN.test(date) || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
        errors.push("event.date must be a real calendar date formatted YYYY-MM-DD");
      }
    }
  }

  if (manifest.clips === undefined) {
    // Missing key already reported by checkExactKeys.
  } else if (!Array.isArray(manifest.clips) || manifest.clips.length === 0) {
    errors.push("clips must be a non-empty array (one clip per eligible match, no six-clip cap)");
  } else {
    const seenIds = new Set();
    const seenVideoIds = new Set();

    manifest.clips.forEach((clip, index) => {
      const label = `clips[${index}]`;

      if (!checkExactKeys(clip, CLIP_KEYS, label, errors)) return;

      const idProblem = plainTextProblem(clip.id, `${label}.id`);

      if (idProblem) errors.push(idProblem);
      else if (seenIds.has(clip.id)) errors.push(`${label}.id duplicates an earlier clip id`);
      else seenIds.add(clip.id);

      if (typeof clip.videoId !== "string" || !VIDEO_ID_PATTERN.test(clip.videoId)) {
        errors.push(`${label}.videoId must be a verified 11-character YouTube-safe id (A-Z a-z 0-9 - _), got ${JSON.stringify(clip.videoId)}`);
      } else if (seenVideoIds.has(clip.videoId)) errors.push(`${label}.videoId duplicates an earlier clip videoId`);
      else seenVideoIds.add(clip.videoId);

      if (!Array.isArray(clip.players) || clip.players.length !== 2) {
        errors.push(`${label}.players must be exactly two players`);
      } else {
        clip.players.forEach((player, playerIndex) => {
          const playerLabel = `${label}.players[${playerIndex}]`;

          if (!checkExactKeys(player, PLAYER_KEYS, playerLabel, errors)) return;

          const tagProblem = plainTextProblem(player.tag, `${playerLabel}.tag`);

          if (tagProblem) errors.push(tagProblem);

          if (player.character !== null) {
            const characterProblem = plainTextProblem(player.character, `${playerLabel}.character`);

            if (characterProblem) errors.push(characterProblem);
          }
        });
      }

      const roundProblem = plainTextProblem(clip.round, `${label}.round`);

      if (roundProblem) errors.push(roundProblem);

      if (typeof clip.startSeconds !== "number" || !Number.isFinite(clip.startSeconds) || clip.startSeconds < 0) {
        errors.push(`${label}.startSeconds must be a finite number >= 0 (relative to the linked public match video)`);
      }

      if (
        typeof clip.durationSeconds !== "number" ||
        !Number.isFinite(clip.durationSeconds) ||
        clip.durationSeconds <= 0 ||
        clip.durationSeconds > MAX_CLIP_SECONDS
      ) {
        errors.push(`${label}.durationSeconds must be > 0 and <= ${MAX_CLIP_SECONDS} (short excerpts, never a full broadcast)`);
      }

      if (!Number.isInteger(clip.bytes) || clip.bytes <= 0) {
        errors.push(`${label}.bytes must be a positive integer`);
      }

      const mp4 = parseHighlightPath(clip.mp4, "mp4");
      const poster = parseHighlightPath(clip.poster, "poster");

      if (mp4.problem) errors.push(mp4.problem);
      if (poster.problem) errors.push(poster.problem);

      if (typeof clip.mp4 === "string" && typeof clip.poster === "string") {
        clips.push({
          index,
          id: clip.id,
          videoId: clip.videoId,
          startSeconds: clip.startSeconds,
          bytes: clip.bytes,
          mp4: clip.mp4,
          poster: clip.poster,
          segment: mp4.segment ?? poster.segment ?? null,
        });
      }
    });
  }

  return { errors, clips };
}

function extensionOf(rel) {
  const index = rel.lastIndexOf(".");

  return index === -1 ? "" : rel.slice(index).toLowerCase();
}

function relativeKeyProblem(rel) {
  if (typeof rel !== "string" || rel === "") return "checksum keys must be non-empty relative paths";
  if (rel.startsWith("/") || rel.includes("\\") || rel.includes(":") || rel.includes("?") || rel.includes("#")) {
    return `checksum key must be a relative path without scheme, query or backslash: ${rel}`;
  }

  for (const segment of rel.split("/")) {
    if (!SAFE_SEGMENT_PATTERN.test(segment)) return `checksum key has an unsafe path segment: ${rel}`;
  }

  return null;
}

async function sha256File(abs) {
  const hash = createHash("sha256");

  await pipeline(createReadStream(abs), hash);

  return hash.digest("hex");
}

async function headBuffer(abs, length) {
  const handle = await open(abs, "r");

  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);

    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function looksLikeMp4(buffer) {
  return buffer.length >= 8 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
}

function posterMagicProblem(buffer, extension) {
  if (extension === ".webp") {
    const ok = buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";

    return ok ? null : "poster has .webp extension but no RIFF/WEBP header";
  }

  if (extension === ".png") {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    return buffer.subarray(0, 8).equals(signature) ? null : "poster has .png extension but no PNG signature";
  }

  const ok = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

  return ok ? null : "poster has a .jpg/.jpeg extension but no JPEG SOI marker";
}

async function walkTree(root) {
  const files = [];
  const errors = [];

  async function walk(relDir, absDir) {
    let entries;

    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch (error) {
      errors.push(`cannot read ${relDir || "."}: ${error.message}`);

      return;
    }

    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = join(absDir, entry.name);

      if (entry.isSymbolicLink()) errors.push(`symlink not allowed: ${rel}`);
      else if (entry.isDirectory()) await walk(rel, abs);
      else if (entry.isFile()) {
        const info = await stat(abs);

        files.push({ rel, abs, size: info.size });
      } else errors.push(`unsupported entry type (not a regular file or directory): ${rel}`);
    }
  }

  await walk("", root);

  return { files, errors };
}

/**
 * Validates the prepared media directory fail-closed: layout, checksums.json
 * coverage and hashes, the highlights.json contract, clip assets (MP4 format,
 * poster type, byte sizes), duplicate originals, omission records and the
 * 96 MiB library budget.
 */
export async function validatePreparedMedia(mediaDir) {
  const errors = [];
  const warnings = [];
  const root = resolve(mediaDir);

  let rootInfo;

  try {
    rootInfo = await lstat(root);
  } catch {
    return { errors: [`media directory not found: ${root}`], warnings, files: [], manifest: null, clips: [], segment: null };
  }

  if (rootInfo.isSymbolicLink()) return { errors: [`media path must not be a symlink: ${root}`], warnings, files: [], manifest: null, clips: [], segment: null };
  if (!rootInfo.isDirectory()) return { errors: [`media path is not a directory: ${root}`], warnings, files: [], manifest: null, clips: [], segment: null };

  const { files, errors: walkErrors } = await walkTree(root);

  errors.push(...walkErrors);

  const byRel = new Map(files.map((file) => [file.rel, file]));

  for (const file of files) {
    const segments = file.rel.split("/");

    if (segments.length === 1) {
      if (!MEDIA_TOP_LEVEL_FILES.includes(file.rel)) errors.push(`unexpected file in prepared media directory: ${file.rel}`);

      continue;
    }

    if (segments.length !== 4 || segments[0] !== "media" || segments[1] !== "highlights" || !SAFE_SEGMENT_PATTERN.test(segments[2])) {
      errors.push(`unexpected path in prepared media directory (expected a top-level json or media/highlights/<version>/<file>): ${file.rel}`);
    }
  }

  const segmentsSeen = new Set(files.filter((file) => file.rel.startsWith("media/highlights/")).map((file) => file.rel.split("/")[2]));

  if (files.some((file) => file.rel.startsWith("media/")) && segmentsSeen.size > 1) {
    errors.push(`media/highlights/ must hold a single version directory, found: ${[...segmentsSeen].sort().join(", ")}`);
  }

  if (!byRel.has(MANIFEST_FILE)) errors.push(`missing required file: ${MANIFEST_FILE}`);

  if (!byRel.has(CHECKSUMS_FILE)) {
    errors.push(`missing required file: ${CHECKSUMS_FILE} (must map every other file to its lowercase SHA256)`);
  } else {
    const { data: checksums, error: checksumError } = await readJsonFile(join(root, CHECKSUMS_FILE));

    if (checksumError) errors.push(`checksums.json is not valid JSON: ${checksumError.message}`);
    else if (!isPlainObject(checksums)) errors.push("checksums.json must be a JSON object mapping filenames to SHA256");
    else {
      for (const [rel, digest] of Object.entries(checksums)) {
        const keyProblem = relativeKeyProblem(rel);

        if (keyProblem) errors.push(keyProblem);
        else if (rel === CHECKSUMS_FILE) errors.push("checksums.json must not list itself");
        else if (typeof digest !== "string" || !SHA256_PATTERN.test(digest)) {
          errors.push(`checksums.json: ${rel} must map to a lowercase SHA256 hex digest`);
        } else if (!byRel.has(rel)) errors.push(`checksums.json lists a file that is absent: ${rel}`);
      }

      for (const file of files) {
        if (file.rel !== CHECKSUMS_FILE && !Object.prototype.hasOwnProperty.call(checksums, file.rel)) {
          errors.push(`orphan file not covered by checksums.json: ${file.rel}`);
        }
      }

      const byDigest = new Map();

      for (const [rel, digest] of Object.entries(checksums)) {
        const file = byRel.get(rel);

        if (!file || typeof digest !== "string" || !SHA256_PATTERN.test(digest)) continue;

        const actual = await sha256File(file.abs);

        if (actual !== digest) errors.push(`checksum mismatch for ${rel}: expected ${digest}, got ${actual}`);

        if (!byDigest.has(actual)) byDigest.set(actual, []);
        byDigest.get(actual).push(rel);
      }

      for (const [digest, rels] of byDigest) {
        if (rels.length > 1) errors.push(`duplicate original: ${rels.join(" and ")} share SHA256 ${digest}`);
      }
    }
  }

  let manifest = null;
  let clips = [];

  if (byRel.has(MANIFEST_FILE)) {
    const { data, error } = await readJsonFile(join(root, MANIFEST_FILE));

    if (error) errors.push(`highlights.json is not valid JSON: ${error.message}`);
    else {
      manifest = data;

      const validated = validateManifest(data);

      errors.push(...validated.errors);
      clips = validated.clips;

      const segmentCount = new Set(clips.map((clip) => clip.segment).filter(Boolean));

      if (segmentCount.size > 1) {
        errors.push(`all clips must live under one media/highlights/<version>/ directory, found: ${[...segmentCount].sort().join(", ")}`);
      }

      const mp4Counts = new Map();
      const posterCounts = new Map();
      const referenced = new Set();

      for (const clip of clips) {
        for (const kind of ["mp4", "poster"]) {
          const rel = clip[kind];
          const counts = kind === "mp4" ? mp4Counts : posterCounts;

          counts.set(rel, (counts.get(rel) ?? 0) + 1);
          referenced.add(rel);
        }
      }

      for (const [rel, count] of mp4Counts) {
        if (count > 1) errors.push(`clip mp4 reused by ${count} clips (each match clip needs its own file): ${rel}`);
      }

      for (const [rel, count] of posterCounts) {
        if (count > 1) errors.push(`clip poster reused by ${count} clips: ${rel}`);
      }

      let highlightsBytes = 0;

      for (const clip of clips) {
        const mp4File = byRel.get(clip.mp4);

        if (!mp4File) errors.push(`missing clip mp4: ${clip.mp4}`);
        else {
          if (Number.isInteger(clip.bytes) && clip.bytes !== mp4File.size) {
            errors.push(`clips[${clip.index}].bytes (${clip.bytes}) does not match the actual mp4 size (${mp4File.size}) for ${clip.mp4}`);
          }

          const head = await headBuffer(mp4File.abs, 16);

          if (!looksLikeMp4(head)) errors.push(`${clip.mp4} is not an ISO-BMFF MP4 (missing ftyp box at offset 4)`);

          if (typeof clip.bytes === "number" && clip.bytes > CLIP_TARGET_WARN_BYTES) {
            warnings.push(`clip ${clip.id} is ${clip.bytes} bytes, far above the ~${Math.round(CLIP_TARGET_BYTES / 1_000_000)} MB target; prefer simpler gameplay or re-encode`);
          }
        }

        const posterFile = byRel.get(clip.poster);

        if (!posterFile) errors.push(`missing clip poster: ${clip.poster}`);
        else {
          const extension = extensionOf(clip.poster);
          const head = await headBuffer(posterFile.abs, 16);
          const problem = posterMagicProblem(head, extension);

          if (problem) errors.push(`${clip.poster}: ${problem}`);

          if (mp4File) highlightsBytes += mp4File.size + posterFile.size;
        }
      }

      for (const file of files) {
        if (file.rel.startsWith("media/highlights/") && !referenced.has(file.rel)) {
          errors.push(`staged asset not referenced by any clip: ${file.rel}`);
        }
      }

      if (highlightsBytes > HIGHLIGHTS_BUDGET_BYTES) {
        errors.push(`highlights library is ${highlightsBytes} bytes, over the ${HIGHLIGHTS_BUDGET_BYTES}-byte (${HIGHLIGHTS_BUDGET_BYTES / MIB} MiB) project budget including posters`);
      }
    }
  }

  if (byRel.has(OMISSIONS_FILE)) {
    const { data, error } = await readJsonFile(join(root, OMISSIONS_FILE));

    if (error) errors.push(`omissions.json is not valid JSON: ${error.message}`);
    else if (!Array.isArray(data)) errors.push("omissions.json must be a JSON array of omission records");
    else {
      const clipVideoIds = new Set(clips.map((clip) => clip.videoId).filter(Boolean));

      data.forEach((record, index) => {
        const label = `omissions.json[${index}]`;

        if (!isPlainObject(record)) {
          errors.push(`${label} must be an object`);

          return;
        }

        const keys = Object.keys(record);

        for (const key of keys) {
          if (!OMISSION_KEYS.includes(key) && !OMISSION_OPTIONAL_KEYS.includes(key)) errors.push(`${label}: unexpected key "${key}"`);
        }

        for (const key of OMISSION_KEYS) {
          if (!keys.includes(key)) errors.push(`${label}: missing key "${key}" (record the reason for every omission)`);
          else {
            const problem = plainTextProblem(record[key], `${label}.${key}`);

            if (problem) errors.push(problem);
          }
        }

        if (record.videoId !== undefined) {
          if (typeof record.videoId !== "string" || !VIDEO_ID_PATTERN.test(record.videoId)) {
            errors.push(`${label}.videoId must be an 11-character YouTube-safe id`);
          } else if (clipVideoIds.has(record.videoId)) {
            errors.push(`${label}.videoId is also in the clip library: ${record.videoId}`);
          }
        }
      });
    }
  }

  const segment = segmentsSeen.size === 1 ? [...segmentsSeen][0] : null;

  return { errors, warnings, files, manifest, clips, segment };
}

/** Validates the clean Vite dist: no symlinks, required site files present. */
export async function validateDistDirectory(distDir) {
  const errors = [];
  const root = resolve(distDir);

  let rootInfo;

  try {
    rootInfo = await lstat(root);
  } catch {
    return { errors: [`dist directory not found: ${root}`], files: [], distBytes: 0, photoBytes: 0 };
  }

  if (rootInfo.isSymbolicLink()) return { errors: [`dist path must not be a symlink: ${root}`], files: [], distBytes: 0, photoBytes: 0 };
  if (!rootInfo.isDirectory()) return { errors: [`dist path is not a directory: ${root}`], files: [], distBytes: 0, photoBytes: 0 };

  const { files, errors: walkErrors } = await walkTree(root);

  errors.push(...walkErrors);

  const byRel = new Set(files.map((file) => file.rel));

  for (const required of REQUIRED_DIST_FILES) {
    if (!byRel.has(required)) errors.push(`dist is missing required site file: ${required} (CNAME and privacy must be preserved)`);
  }

  const distBytes = files.reduce((total, file) => total + file.size, 0);
  const photoBytes = files.filter((file) => PHOTO_EXTENSIONS.has(extensionOf(file.rel))).reduce((total, file) => total + file.size, 0);

  return { errors, files, distBytes, photoBytes };
}

async function readJsonFile(abs) {
  let raw;

  try {
    raw = await readFile(abs, "utf8");
  } catch (error) {
    return { data: null, error };
  }

  try {
    return { data: JSON.parse(raw), error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export function parseStageArgs(argv = []) {
  const options = {
    mediaDir: null,
    distDir: null,
    outDir: null,
    warnMib: DEFAULT_WARN_MIB,
    maxMib: DEFAULT_MAX_MIB,
    stateFile: null,
    json: false,
    help: false,
  };

  const requireNumber = (name, value) => {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number of MiB`);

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
    else if (name === "--media") options.mediaDir = resolve(valueFor());
    else if (name === "--dist") options.distDir = resolve(valueFor());
    else if (name === "--out") options.outDir = resolve(valueFor());
    else if (name === "--state-file") options.stateFile = resolve(valueFor());
    else if (name === "--warn-mib") options.warnMib = requireNumber(name, valueFor());
    else if (name === "--max-mib") options.maxMib = requireNumber(name, valueFor());
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (options.maxMib < options.warnMib) throw new Error("--max-mib must be >= --warn-mib");

  return options;
}

function formatBytes(bytes) {
  return `${bytes} bytes (${(bytes / MIB).toFixed(2)} MiB)`;
}

function formatGrowth(growth) {
  if (growth === null) return "no previous staging recorded";
  if (growth === 0) return "unchanged";

  return `${growth > 0 ? "+" : ""}${growth} bytes`;
}

async function copyVerified(from, to) {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);

  const [source, target] = await Promise.all([stat(from), stat(to)]);

  if (source.size !== target.size) throw new Error(`copy size mismatch while staging ${relative(dirname(to), to)}`);
}

function stamp(now) {
  return now.toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
}

/**
 * Copies the dist tree plus the verified highlights assets into a temp
 * directory inside --out and renames it into place, so a failure can never
 * leave a half-written candidate and previous candidates stay untouched.
 */
async function assembleCandidate({ mediaDir, distFiles, stagedFiles, manifestAbs, outDir, segment, now }) {
  await mkdir(outDir, { recursive: true });

  const name = `${segment}-${stamp(now())}-${randomBytes(3).toString("hex")}`;
  const candidate = join(outDir, name);

  if (await exists(candidate)) throw new Error(`candidate name already exists: ${candidate}`);

  const tmp = await mkdtemp(join(outDir, ".stage-"));

  try {
    for (const file of distFiles) await copyVerified(file.abs, join(tmp, file.rel));
    for (const file of stagedFiles) await copyVerified(file.abs, join(tmp, file.rel));
    await copyVerified(manifestAbs, join(tmp, MANIFEST_FILE));

    await rename(tmp, candidate);
  } catch (error) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});

    throw error;
  }

  return candidate;
}

async function exists(path) {
  try {
    await lstat(path);

    return true;
  } catch {
    return false;
  }
}

/** Reads the informational photo-growth state; returns { state, problem }. */
async function readState(stateFile) {
  let raw;

  try {
    raw = await readFile(stateFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: null, problem: null };

    return { state: null, problem: `state file unreadable: ${error.message}` };
  }

  try {
    const data = JSON.parse(raw);

    return isPlainObject(data) ? { state: data, problem: null } : { state: null, problem: "state file is not a JSON object" };
  } catch {
    return { state: null, problem: "state file is not valid JSON" };
  }
}

async function writeState(stateFile, state) {
  const tmp = `${stateFile}.tmp`;

  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, stateFile);
}

/**
 * Full staging run: validate inputs, enforce budgets, assemble the candidate
 * and update the photo-growth state. Never throws for validation failures;
 * returns { exitCode, report } instead (1 validation, 2 hard stop).
 */
export async function stageSite({
  mediaDir,
  distDir,
  outDir,
  warnMib = DEFAULT_WARN_MIB,
  maxMib = DEFAULT_MAX_MIB,
  stateFile = null,
  json = false,
  log = () => {},
  warn = () => {},
  error = () => {},
} = {}) {
  const errors = [];
  const warnings = [];

  if (!mediaDir || !distDir || !outDir) {
    const message = "--media, --dist and --out are all required";

    error(message);

    return { status: "failed", exitCode: 1, report: { status: "failed", errors: [message] } };
  }

  const mediaRoot = resolve(mediaDir);
  const distRoot = resolve(distDir);
  const outRoot = resolve(outDir);
  const resolvedStateFile = resolve(stateFile ?? join(outRoot, ".kw-stage-state.json"));

  if (mediaRoot === distRoot || mediaRoot === outRoot || distRoot === outRoot) errors.push("--media, --dist and --out must be three distinct directories");
  else if (isInside(outRoot, mediaRoot) || isInside(outRoot, distRoot)) errors.push("--out must not be inside the media or dist directory");
  else if (isInside(mediaRoot, outRoot) || isInside(distRoot, outRoot)) errors.push("the media and dist directories must not be inside --out");

  let media = { errors: [], warnings: [], files: [], manifest: null, clips: [], segment: null };
  let dist = { errors: [], files: [], distBytes: 0, photoBytes: 0 };

  if (errors.length === 0) {
    media = await validatePreparedMedia(mediaRoot);
    dist = await validateDistDirectory(distRoot);
    errors.push(...media.errors, ...dist.errors);
    warnings.push(...media.warnings);
  }

  let stagedFiles = [];
  let highlightsBytes = 0;

  if (errors.length === 0 && media.segment) {
    stagedFiles = media.files.filter((file) => file.rel.startsWith(`media/highlights/${media.segment}/`));

    const distRels = new Set(dist.files.map((file) => file.rel));

    for (const file of stagedFiles) {
      if (distRels.has(file.rel)) errors.push(`collision: dist already contains ${file.rel}`);
    }

    if (distRels.has(MANIFEST_FILE)) errors.push(`collision: dist already contains ${MANIFEST_FILE}`);

    highlightsBytes = stagedFiles.reduce((total, file) => total + file.size, 0);
  }

  const manifestBytes = media.manifest ? (media.files.find((file) => file.rel === MANIFEST_FILE)?.size ?? 0) : 0;
  const candidateBytes = dist.distBytes + highlightsBytes + manifestBytes;
  const warnBytes = Math.floor(warnMib * MIB);
  const maxBytes = Math.floor(maxMib * MIB);
  let hardStop = false;

  if (errors.length === 0 && candidateBytes >= maxBytes) {
    errors.push(`site hard stop: candidate would be ${formatBytes(candidateBytes)}, at or above the ${maxMib} MiB limit (re-stage with a smaller library or raise --max-mib deliberately)`);
    hardStop = true;
  }

  if (errors.length === 0 && candidateBytes >= warnBytes) {
    warnings.push(`site size warning: candidate is ${formatBytes(candidateBytes)}, at or above the ${warnMib} MiB warning threshold`);
  }

  let photoGrowthBytes = null;

  if (errors.length === 0) {
    const { state, problem } = await readState(resolvedStateFile);

    if (problem) warnings.push(`ignoring photo-growth state (${problem})`);
    else if (state && typeof state.photoBytes === "number") photoGrowthBytes = dist.photoBytes - state.photoBytes;
  }

  const contributors = [
    ...dist.files.map((file) => ({ path: file.rel, bytes: file.size })),
    ...stagedFiles.map((file) => ({ path: file.rel, bytes: file.size })),
    ...(manifestBytes > 0 ? [{ path: MANIFEST_FILE, bytes: manifestBytes }] : []),
  ]
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
    .slice(0, 5);

  const report = {
    status: errors.length > 0 ? (hardStop ? "hard-stop" : "failed") : "staged",
    event: media.manifest?.event ?? null,
    version: media.manifest?.version ?? null,
    segment: media.segment,
    clipCount: media.clips.length,
    links: media.clips
      .filter((clip) => typeof clip.videoId === "string" && VIDEO_ID_PATTERN.test(clip.videoId) && Number.isFinite(clip.startSeconds))
      .map((clip) => ({ id: clip.id, url: `https://www.youtube.com/watch?v=${clip.videoId}&t=${Math.floor(clip.startSeconds)}` })),
    totals: {
      candidateBytes,
      distBytes: dist.distBytes,
      highlightsBytes,
      manifestBytes,
      photoBytes: dist.photoBytes,
      photoGrowthBytes,
      warnBytes,
      maxBytes,
      highlightsBudgetBytes: HIGHLIGHTS_BUDGET_BYTES,
    },
    topContributors: contributors,
    warnings,
    errors,
    candidate: null,
  };

  if (errors.length > 0) {
    if (json) log(JSON.stringify(report, null, 2));
    else {
      error(`Staging failed with ${errors.length} problem(s):`);

      for (const message of errors) error(`  - ${message}`);

      for (const message of warnings) warn(`  - ${message}`);

      error("No candidate was produced; previous candidates and the state file are untouched.");
    }

    return { status: report.status, exitCode: hardStop ? 2 : 1, report };
  }

  let candidate;

  try {
    candidate = await assembleCandidate({
      mediaDir: mediaRoot,
      distFiles: dist.files,
      stagedFiles,
      manifestAbs: join(mediaRoot, MANIFEST_FILE),
      outDir: outRoot,
      segment: media.segment,
      now: () => new Date(),
    });
  } catch (err) {
    error(`Assembly failed: ${err.message}`);
    error("No candidate was produced; previous candidates and the state file are untouched.");

    return { status: "failed", exitCode: 1, report: { ...report, status: "failed", errors: [err.message] } };
  }

  report.candidate = candidate;

  try {
    await writeState(resolvedStateFile, {
      at: new Date().toISOString(),
      candidate,
      totalBytes: candidateBytes,
      photoBytes: dist.photoBytes,
    });
  } catch (err) {
    warnings.push(`candidate staged but the photo-growth state file could not be written: ${err.message}`);
    warn(`  - ${warnings.at(-1)}`);
  }

  if (json) log(JSON.stringify(report, null, 2));
  else {
    log(`KW Pages staging: ${report.event ? `${report.event.id} (${report.event.name})` : "event"} — ${report.clipCount} clip(s), version dir ${media.segment}`);
    log(`  media:      ${mediaRoot}`);
    log(`  dist:       ${distRoot} — ${dist.files.length} file(s), ${formatBytes(dist.distBytes)}`);
    log(`  candidate:  ${candidate}`);
    log(`  totals:     candidate ${formatBytes(candidateBytes)} (dist ${dist.distBytes} + highlights ${highlightsBytes} + manifest ${manifestBytes})`);
    log(`  budgets:    highlights ${formatBytes(highlightsBytes)} / ${HIGHLIGHTS_BUDGET_BYTES} bytes; site vs warn ${warnBytes} / stop ${maxBytes} bytes`);
    log(`  photos:     gallery ${formatBytes(dist.photoBytes)}; growth since last stage: ${formatGrowth(photoGrowthBytes)}`);
    log("  largest contributors:");

    for (const contributor of contributors) log(`    ${String(contributor.bytes).padStart(10)}  ${contributor.path}`);

    for (const message of warnings) warn(`  warning: ${message}`);

    log(`Staged candidate: ${candidate}`);
  }

  return { status: "staged", exitCode: 0, report };
}

export async function main({ argv = process.argv.slice(2), ...rest } = {}) {
  const loggers = { log: console.log, warn: console.warn, error: console.error, ...rest };

  if (argv.includes("--help") || argv.includes("-h")) {
    loggers.log(USAGE);

    return { status: "help", exitCode: 0 };
  }

  let options;

  try {
    options = parseStageArgs(argv);
  } catch (err) {
    loggers.error(`${err.message}\n\n${USAGE}`);

    return { status: "failed", exitCode: 2 };
  }

  return stageSite({ ...options, ...loggers });
}

if (isDirectExecution(import.meta.url)) {
  process.exitCode = (await main()).exitCode;
}