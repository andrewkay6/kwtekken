#!/usr/bin/env node
// Offline archive maintenance for the KW Tekken events page.
//
// Merges the checked-in events feed into the local event archive
// (public/archive.json) so past entries survive feed rotation: when the
// feed moves to the next Basement Brawl, the previous tournament stays
// archivable instead of vanishing. The tool is dependency-free Node, never
// touches the network, never reads credentials and never runs in the browser.
//
// It fails closed: an invalid feed, archive or import file aborts the run
// and leaves every existing file byte-for-byte untouched.
//
// Usage:
//   node tools/kw-events/merge-archive.mjs [--feed <file>] [--archive <file>]
//                                          [--import <file>] [--out <file>]
//                                          [--dry-run]
//
// Defaults: --feed public/events.json, --archive public/archive.json,
// --out the archive file. --import adds operator-confirmed entries for older
// events (verified links only — the tool never invents ids or URLs itself).

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { isDirectExecution } from "../../scripts/lib/cli.mjs";
import {
  hasMeaningfulChange,
  readJsonFile,
  writeJsonAtomic,
} from "../../scripts/lib/io.mjs";
import { EVENTS_OUT_FILE, PUBLIC_DIR } from "../../scripts/lib/paths.mjs";
import { validateEventFeed } from "../../scripts/lib/schema.mjs";
import {
  ARCHIVE_VERSION,
  archiveEntryFromFeed,
  mergeArchiveEntries,
  normalizeArchiveEntry,
  sortEntriesByDateDesc,
  validateArchive,
} from "../../src/events/events.mjs";

const nodeFs = { mkdir, readFile, rename, rm, writeFile };

const USAGE = `Usage: node tools/kw-events/merge-archive.mjs [options]

Merges the events feed into the local event archive, preserving past
entries. Offline only: no network, no credentials, atomic writes.

Options:
  --feed <file>     events feed to merge from (default: public/events.json)
  --archive <file>  archive to update (default: public/archive.json;
                    a missing archive starts empty)
  --import <file>   extra archive document with verified older entries
  --out <file>      write somewhere other than the archive file
  --dry-run         report what would change without writing
  -h, --help        show this help

Exit codes: 0 merged/unchanged, 1 validation failed (files untouched),
2 usage error.`;

export function parseMergeArgs(argv = []) {
  const options = {
    feedFile: EVENTS_OUT_FILE,
    archiveFile: resolve(PUBLIC_DIR, "archive.json"),
    importFile: null,
    outFile: null,
    dryRun: false,
  };

  const resolveValue = (value) => {
    if (!value || value.startsWith("--")) {
      throw new Error("option requires a file path");
    }

    return resolve(value);
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);

    if (arg === "--feed") {
      options.feedFile = resolveValue(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--feed=")) {
      options.feedFile = resolveValue(arg.slice("--feed=".length));
    } else if (arg === "--archive") {
      options.archiveFile = resolveValue(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--archive=")) {
      options.archiveFile = resolveValue(arg.slice("--archive=".length));
    } else if (arg === "--import") {
      options.importFile = resolveValue(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--import=")) {
      options.importFile = resolveValue(arg.slice("--import=".length));
    } else if (arg === "--out") {
      options.outFile = resolveValue(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--out=")) {
      options.outFile = resolveValue(arg.slice("--out=".length));
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

/**
 * Reads one JSON document and validates it against `validate`. Returns
 * { data } or { problems } — never throws for file/JSON problems.
 */
async function readValidatedJson(filePath, validate, { fs, label }) {
  const read = await readJsonFile(filePath, { fs });

  if (read.error) {
    return { problems: [`${label} unreadable: ${read.error.message}`] };
  }

  if (read.data === null) {
    return { problems: [`${label} not found: ${filePath}`] };
  }

  const problems = validate(read.data);

  return problems.length ? { problems } : { data: read.data };
}

export async function runMergeArchive({
  feedFile,
  archiveFile,
  importFile = null,
  outFile = null,
  dryRun = false,
  fs = nodeFs,
  log = () => {},
  warn = () => {},
  error = () => {},
} = {}) {
  const target = resolve(outFile ?? archiveFile);

  // 1. The feed must be valid; a broken feed can never corrupt the archive.
  const feed = await readValidatedJson(feedFile, validateEventFeed, {
    fs,
    label: "events feed",
  });

  if (feed.problems) {
    for (const problem of feed.problems) error(`feed: ${problem}`);

    return { status: "failed", exitCode: 1, entries: 0 };
  }

  // 2. An existing archive must validate or the run fails closed.
  const archiveRead = await readJsonFile(archiveFile, { fs });

  if (archiveRead.error) {
    error(`archive unreadable: ${archiveRead.error.message}`);

    return { status: "failed", exitCode: 1, entries: 0 };
  }

  let existing = { version: ARCHIVE_VERSION, entries: [] };
  const archiveExisted = archiveRead.data !== null;

  if (archiveExisted) {
    const issues = validateArchive(archiveRead.data);

    if (issues.length) {
      for (const issue of issues) error(`archive: ${issue}`);
      error("archive left untouched");

      return { status: "failed", exitCode: 1, entries: 0 };
    }

    existing = archiveRead.data;
  }

  // 3. An optional import must validate with the same strictness.
  let imported = [];

  if (importFile) {
    const importedDoc = await readValidatedJson(importFile, validateArchive, {
      fs,
      label: "import file",
    });

    if (importedDoc.problems) {
      for (const problem of importedDoc.problems) error(`import: ${problem}`);

      return { status: "failed", exitCode: 2, entries: 0 };
    }

    imported = importedDoc.data.entries;
  }

  // 4. Merge: existing first, then operator imports, then the feed. Later
  //    sources win per field, so a feed refresh updates the current entry
  //    without wiping verified VOD/photo links recorded earlier.
  const feedEntry = archiveEntryFromFeed(feed.data);
  const merged = sortEntriesByDateDesc(
    mergeArchiveEntries([existing.entries, imported, feedEntry ? [feedEntry] : []]),
  ).map((entry) => normalizeArchiveEntry(entry));

  const mergedDoc = { version: ARCHIVE_VERSION, entries: merged };
  const selfCheck = validateArchive(mergedDoc);

  if (selfCheck.length) {
    for (const issue of selfCheck) error(`merge result: ${issue}`);

    return { status: "failed", exitCode: 1, entries: 0 };
  }

  // 5. Change detection: a refresh that changed nothing real writes nothing.
  if (archiveExisted && !hasMeaningfulChange(existing, mergedDoc)) {
    log(`archive unchanged (${merged.length} entries): ${target}`);

    return { status: "no-change", exitCode: 0, entries: merged.length };
  }

  if (!archiveExisted && merged.length === 0) {
    log("nothing to archive yet: the feed has no archivable tournament");

    return { status: "no-change", exitCode: 0, entries: 0 };
  }

  const existingById = new Map(
    existing.entries.map((entry) => [entry && entry.id, entry]),
  );
  let added = 0;
  let updated = 0;

  for (const entry of merged) {
    const previous = existingById.get(entry.id);

    if (!previous) added += 1;
    else if (hasMeaningfulChange(previous, entry)) updated += 1;
  }

  const summary = `${merged.length} entries (${added} added, ${updated} updated)`;

  if (feedEntry) {
    log(`feed entry: ${feedEntry.id} (${feedEntry.date ?? "date TBA"})`);
  } else {
    log("feed entry: none (feed has no archivable tournament)");
  }

  if (dryRun) {
    log(`dry run: would write ${target} — ${summary}`);

    return { status: "dry-run", exitCode: 0, entries: merged.length };
  }

  try {
    await writeJsonAtomic(target, mergedDoc, { fs });
  } catch (writeError) {
    error(`write failed: ${writeError.message}`);

    return { status: "failed", exitCode: 1, entries: 0 };
  }

  log(`archive: ${summary}`);
  log(`wrote ${target}`);

  return { status: "merged", exitCode: 0, entries: merged.length };
}

export async function main({
  argv = process.argv.slice(2),
  fs = nodeFs,
  ...rest
} = {}) {
  const loggers = { log: console.log, warn: console.warn, error: console.error, ...rest };

  if (argv.includes("--help") || argv.includes("-h")) {
    loggers.log(USAGE);

    return { status: "help", exitCode: 0 };
  }

  let options;

  try {
    options = parseMergeArgs(argv);
  } catch (parseError) {
    loggers.error(`${parseError.message}\n\n${USAGE}`);

    return { status: "usage", exitCode: 2 };
  }

  return runMergeArchive({ ...options, fs, ...loggers });
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  process.exitCode = (await main()).exitCode;
}