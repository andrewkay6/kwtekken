import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import {
  CLIP_TARGET_WARN_BYTES,
  MIB,
  parseStageArgs,
  stageSite,
} from "../tools/kw/stage.mjs";

const CLI = resolve(import.meta.dirname, "../tools/kw/stage.mjs");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Minimal ISO-BMFF shaped buffer: valid size box + "ftyp" brand, unique tail. */
function mp4Bytes(tag) {
  const buffer = Buffer.alloc(32);

  buffer.writeUInt32BE(24, 0);
  buffer.write("ftyp", 4);
  buffer.write("isom", 8);
  buffer.write(tag, 16);

  return buffer;
}

/** Minimal RIFF/WEBP shaped buffer with a unique tail. */
function webpBytes(tag) {
  const buffer = Buffer.alloc(24);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WEBP", 8);
  buffer.write(tag, 16);

  return buffer;
}

/** 11 YouTube-safe characters, unique per index. */
function videoId(index) {
  return `Vid${String(index).padStart(7, "0")}X`;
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

async function sha256(abs) {
  return createHash("sha256")
    .update(await readFile(abs))
    .digest("hex");
}

/**
 * Builds a tiny synthetic prepared media directory + clean dist fixture with
 * correct checksums.json coverage. `mutate` runs after the files are written
 * but before checksums are computed, so tests can shape the inputs.
 */
async function buildFixture({ clipCount = 2, segment = "bb12", posterExtension = "webp", mutate = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), "kw-w2-"));

  roots.push(root);

  const mediaDir = join(root, "prepared");
  const distDir = join(root, "dist");
  const outDir = join(root, "out");
  const segDir = join(mediaDir, "media", "highlights", segment);

  await mkdir(segDir, { recursive: true });
  await mkdir(join(distDir, "assets"), { recursive: true });
  await mkdir(join(distDir, "privacy"), { recursive: true });

  await writeFile(join(distDir, "index.html"), "<!doctype html><title>KW Tekken</title>");
  await writeFile(join(distDir, "CNAME"), "kwtekken.ca\n");
  await writeFile(join(distDir, "privacy/index.html"), "<!doctype html><title>Privacy</title>");
  await writeFile(join(distDir, "assets", "app-abc123.js"), "console.log(\"kw\");");

  for (let i = 0; i < 2; i += 1) {
    await writeFile(join(distDir, "assets", `photo-${i}.webp`), webpBytes(`photo${i}`));
  }

  const clips = [];

  for (let i = 0; i < clipCount; i += 1) {
    const mp4Rel = `media/highlights/${segment}/game-${i}.mp4`;
    const posterRel = `media/highlights/${segment}/game-${i}.${posterExtension}`;
    const mp4 = mp4Bytes(`clip${i}`);

    await writeFile(join(mediaDir, mp4Rel), mp4);
    await writeFile(join(mediaDir, posterRel), webpBytes(`poster${i}`));

    clips.push({
      id: `game-${i}`,
      players: [
        { tag: `Player${i}A`, character: "Asuka" },
        { tag: `Player${i}B`, character: null },
      ],
      round: "Winners Final",
      videoId: videoId(i),
      startSeconds: 10 + i * 2.5,
      durationSeconds: 6,
      mp4: mp4Rel,
      poster: posterRel,
      bytes: mp4.length,
    });
  }

  const manifest = {
    version: 1,
    event: { id: "bb12", name: "Basement Brawl 12", date: "2026-12-05" },
    clips,
  };

  await writeManifest(mediaDir, manifest);

  if (mutate) await mutate({ root, mediaDir, distDir, outDir, segDir, manifest, clips });

  await writeChecksums(mediaDir);

  return { root, mediaDir, distDir, outDir, segDir, manifest, clips };
}

function writeManifest(mediaDir, manifest) {
  return writeFile(join(mediaDir, "highlights.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function writeChecksums(mediaDir) {
  const checksums = {};

  for (const rel of await listFiles(mediaDir)) {
    if (rel === "checksums.json") continue;

    checksums[rel] = await sha256(join(mediaDir, rel));
  }

  await writeFile(join(mediaDir, "checksums.json"), `${JSON.stringify(checksums, null, 2)}\n`);
}

/** Mutates the manifest on disk and refreshes its checksum so only the intended error fires. */
async function remutateManifest(fixture, mutateManifest) {
  mutateManifest(fixture.manifest);
  await writeManifest(fixture.mediaDir, fixture.manifest);

  const checksumsPath = join(fixture.mediaDir, "checksums.json");
  const checksums = JSON.parse(await readFile(checksumsPath, "utf8"));

  checksums["highlights.json"] = await sha256(join(fixture.mediaDir, "highlights.json"));

  await writeFile(checksumsPath, `${JSON.stringify(checksums, null, 2)}\n`);
}

async function runStage(fixture, options = {}) {
  const lines = [];
  const record = (stream) => (message) => lines.push(`${stream}: ${message}`);

  const result = await stageSite({
    mediaDir: fixture.mediaDir,
    distDir: fixture.distDir,
    outDir: fixture.outDir,
    log: record("log"),
    warn: record("warn"),
    error: record("err"),
    ...options,
  });

  return { ...result, lines: lines.join("\n") };
}

async function candidatesOf(fixture) {
  const entries = await readdir(fixture.outDir).catch(() => []);

  return entries.filter((name) => !name.startsWith(".")).sort();
}

function errorText(result) {
  return result.report.errors.join("\n");
}

function warningText(result) {
  return result.report.warnings.join("\n");
}

describe("stage: candidate assembly", () => {
  it("stages a complete Pages candidate and preserves CNAME and privacy", async () => {
    const fixture = await buildFixture();
    const result = await runStage(fixture);

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.status, "staged");

    const candidate = result.report.candidate;

    assert.match(await readFile(join(candidate, "index.html"), "utf8"), /KW Tekken/);
    assert.equal(await readFile(join(candidate, "CNAME"), "utf8"), "kwtekken.ca\n");
    assert.ok((await readFile(join(candidate, "privacy/index.html"), "utf8")).length > 0);
    assert.ok((await readFile(join(candidate, "assets", "app-abc123.js"), "utf8")).length > 0);

    for (const clip of fixture.clips) {
      assert.deepEqual(
        await readFile(join(candidate, clip.mp4)),
        await readFile(join(fixture.mediaDir, clip.mp4)),
      );
      assert.ok((await stat(join(candidate, clip.poster))).isFile());
    }

    assert.deepEqual(JSON.parse(await readFile(join(candidate, "highlights.json"), "utf8")), fixture.manifest);

    // checksums.json is a build-time record and must not ship
    await assert.rejects(() => readFile(join(candidate, "checksums.json")));

    let expectedBytes = 0;

    for (const rel of await listFiles(candidate)) expectedBytes += (await stat(join(candidate, rel))).size;

    assert.equal(result.report.totals.candidateBytes, expectedBytes);
    assert.equal(result.report.totals.distBytes, expectedBytes - result.report.totals.highlightsBytes - result.report.totals.manifestBytes);
  });

  it("generates YouTube links from the video id and floored offset", async () => {
    const fixture = await buildFixture();
    const result = await runStage(fixture);

    assert.equal(result.exitCode, 0);
    // clip 0 starts at 10, clip 1 at 12.5 -> floored offsets 10 and 12
    assert.deepEqual(result.report.links[0], { id: "game-0", url: `https://www.youtube.com/watch?v=${videoId(0)}&t=10` });
    assert.deepEqual(result.report.links[1], { id: "game-1", url: `https://www.youtube.com/watch?v=${videoId(1)}&t=12` });
  });

  it("accepts an 11-clip BB12 library with no six-clip cap", async () => {
    const fixture = await buildFixture({ clipCount: 11 });
    const result = await runStage(fixture);

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.clipCount, 11);

    const staged = await listFiles(join(result.report.candidate, "media", "highlights", "bb12"));

    assert.equal(staged.length, 22); // 11 mp4 + 11 posters
    assert.deepEqual(result.report.links.map((link) => link.id).length, 11);
  });

  it("stages a small library and a four-clip library; four is a display limit only", async () => {
    const single = await buildFixture({ clipCount: 1 });
    const singleResult = await runStage(single);

    assert.equal(singleResult.exitCode, 0);
    assert.equal(singleResult.report.clipCount, 1);

    const four = await buildFixture({ clipCount: 4 });
    const fourResult = await runStage(four);

    assert.equal(fourResult.exitCode, 0);
    assert.equal(fourResult.report.clipCount, 4);
  });

  it("produces a fresh uniquely-named candidate on every staging", async () => {
    const fixture = await buildFixture();
    const first = await runStage(fixture);
    const second = await runStage(fixture);

    assert.equal(first.exitCode, 0);
    assert.equal(second.exitCode, 0);
    assert.notEqual(first.report.candidate, second.report.candidate);
    assert.equal((await candidatesOf(fixture)).length, 2);
  });
});

describe("stage: checksums, orphans and private files", () => {
  it("fails on mismatched bytes and emits no candidate", async () => {
    const fixture = await buildFixture();

    await writeFile(join(fixture.segDir, "game-0.mp4"), mp4Bytes("tampered"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /checksum mismatch for media\/highlights\/bb12\/game-0\.mp4/);
    assert.equal(result.report.candidate, null);
    assert.deepEqual(await candidatesOf(fixture), []);
  });

  it("fails on an orphan file checksums.json does not cover", async () => {
    const fixture = await buildFixture();

    await writeFile(join(fixture.segDir, "extra.mp4"), mp4Bytes("extra"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /orphan file not covered by checksums\.json: media\/highlights\/bb12\/extra\.mp4/);
    assert.match(errorText(result), /not referenced by any clip/);
  });

  it("fails on unexpected private files in the prepared directory", async () => {
    const fixture = await buildFixture();

    await writeFile(join(fixture.mediaDir, "private-notes.txt"), "do not ship");

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /unexpected file in prepared media directory: private-notes\.txt/);
  });

  it("fails when a listed file is absent", async () => {
    const fixture = await buildFixture();

    await rm(join(fixture.segDir, "game-0.webp"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /lists a file that is absent/);
  });

  it("fails when checksums.json lists itself", async () => {
    const fixture = await buildFixture();
    const checksumsPath = join(fixture.mediaDir, "checksums.json");
    const checksums = JSON.parse(await readFile(checksumsPath, "utf8"));

    checksums["checksums.json"] = "a".repeat(64);

    await writeFile(checksumsPath, JSON.stringify(checksums));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /must not list itself/);
  });

  it("fails on an uppercase digest", async () => {
    const fixture = await buildFixture();
    const checksumsPath = join(fixture.mediaDir, "checksums.json");
    const checksums = JSON.parse(await readFile(checksumsPath, "utf8"));

    checksums["highlights.json"] = checksums["highlights.json"].toUpperCase();

    await writeFile(checksumsPath, JSON.stringify(checksums));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /lowercase SHA256/);
  });

  it("fails when checksums.json is missing", async () => {
    const fixture = await buildFixture();

    await rm(join(fixture.mediaDir, "checksums.json"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /missing required file: checksums\.json/);
  });

  it("fails when highlights.json is missing", async () => {
    const fixture = await buildFixture();

    await rm(join(fixture.mediaDir, "highlights.json"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /missing required file: highlights\.json/);
  });
});

describe("stage: manifest contract", () => {
  it("rejects an empty clip library", async () => {
    const fixture = await buildFixture();

    await remutateManifest(fixture, (manifest) => {
      manifest.clips = [];
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /non-empty array/);
  });

  it("rejects duplicate clip ids and duplicate video ids", async () => {
    const byId = await buildFixture();

    await remutateManifest(byId, (manifest) => {
      manifest.clips[1].id = manifest.clips[0].id;
    });

    const idResult = await runStage(byId);

    assert.equal(idResult.exitCode, 1);
    assert.match(errorText(idResult), /clips\[1\]\.id duplicates an earlier clip id/);

    const byVideo = await buildFixture();

    await remutateManifest(byVideo, (manifest) => {
      manifest.clips[1].videoId = manifest.clips[0].videoId;
    });

    const videoResult = await runStage(byVideo);

    assert.equal(videoResult.exitCode, 1);
    assert.match(errorText(videoResult), /clips\[1\]\.videoId duplicates an earlier clip videoId/);
  });

  it("rejects durations over 15 seconds and negative offsets", async () => {
    const tooLong = await buildFixture();

    await remutateManifest(tooLong, (manifest) => {
      manifest.clips[0].durationSeconds = 16;
    });

    const longResult = await runStage(tooLong);

    assert.equal(longResult.exitCode, 1);
    assert.match(errorText(longResult), /durationSeconds must be > 0 and <= 15/);

    const negative = await buildFixture();

    await remutateManifest(negative, (manifest) => {
      manifest.clips[0].startSeconds = -1;
    });

    const negativeResult = await runStage(negative);

    assert.equal(negativeResult.exitCode, 1);
    assert.match(errorText(negativeResult), /startSeconds must be a finite number >= 0/);
  });

  it("rejects unverified video ids", async () => {
    for (const bad of ["short", "Bad!dvid123", "Vid0000000XY"]) {
      const fixture = await buildFixture();

      await remutateManifest(fixture, (manifest) => {
        manifest.clips[0].videoId = bad;
      });

      const result = await runStage(fixture);

      assert.equal(result.exitCode, 1, bad);
      assert.match(errorText(result), /11-character YouTube-safe id/, bad);
    }
  });

  it("rejects malformed player records", async () => {
    const onePlayer = await buildFixture();

    await remutateManifest(onePlayer, (manifest) => {
      manifest.clips[0].players = [manifest.clips[0].players[0]];
    });

    const oneResult = await runStage(onePlayer);

    assert.equal(oneResult.exitCode, 1);
    assert.match(errorText(oneResult), /players must be exactly two players/);

    const blankTag = await buildFixture();

    await remutateManifest(blankTag, (manifest) => {
      manifest.clips[0].players[1].tag = "  ";
    });

    const tagResult = await runStage(blankTag);

    assert.equal(tagResult.exitCode, 1);
    assert.match(tagResult.report.errors.join("\n"), /non-blank/);

    const emptyCharacter = await buildFixture();

    await remutateManifest(emptyCharacter, (manifest) => {
      manifest.clips[0].players[0].character = "";
    });

    const characterResult = await runStage(emptyCharacter);

    assert.equal(characterResult.exitCode, 1);
    assert.match(characterResult.report.errors.join("\n"), /character must be non-blank/);
  });

  it("rejects traversal, absolute, scheme and backslash asset paths", async () => {
    const cases = [
      ["media/highlights/../secret.mp4", /unsafe path segment/],
      ["/media/highlights/bb12/game-0.mp4", /relative site path/],
      ["https://www.youtube.com/watch?v=abc", /relative site path/],
      ["media\\highlights\\bb12\\game-0.mp4", /relative site path/],
    ];

    for (const [badPath, expected] of cases) {
      const fixture = await buildFixture();

      await remutateManifest(fixture, (manifest) => {
        manifest.clips[0].mp4 = badPath;
      });

      const result = await runStage(fixture);

      assert.equal(result.exitCode, 1, badPath);
      assert.match(errorText(result), expected, badPath);
    }
  });

  it("fails when the manifest bytes do not match the mp4 size", async () => {
    const fixture = await buildFixture();

    await remutateManifest(fixture, (manifest) => {
      manifest.clips[0].bytes += 1;
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /does not match the actual mp4 size/);
  });

  it("rejects unknown manifest keys and a non-positive version", async () => {
    const extraKey = await buildFixture();

    await remutateManifest(extraKey, (manifest) => {
      manifest.clips[0].notes = "not in the contract";
    });

    const keyResult = await runStage(extraKey);

    assert.equal(keyResult.exitCode, 1);
    assert.match(keyResult.report.errors.join("\n"), /unexpected key "notes"/);

    const badVersion = await buildFixture();

    await remutateManifest(badVersion, (manifest) => {
      manifest.version = 0;
    });

    const versionResult = await runStage(badVersion);

    assert.equal(versionResult.exitCode, 1);
    assert.match(versionResult.report.errors.join("\n"), /version must be an integer >= 1/);
  });
});

describe("stage: asset formats and duplicates", () => {
  it("rejects a file that is not an ISO-BMFF MP4", async () => {
    const fixture = await buildFixture({
      mutate: async ({ segDir }) => {
        await writeFile(join(segDir, "game-0.mp4"), Buffer.alloc(32, 0x78)); // same size, no ftyp
      },
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /not an ISO-BMFF MP4 \(missing ftyp box at offset 4\)/);
  });

  it("rejects poster type mismatches", async () => {
    const wrongMagic = await buildFixture({ posterExtension: "png" });

    const magicResult = await runStage(wrongMagic);

    assert.equal(magicResult.exitCode, 1);
    assert.match(errorText(magicResult), /no PNG signature/);

    const mp4Poster = await buildFixture({ posterExtension: "mp4" });

    const pathResult = await runStage(mp4Poster);

    assert.equal(pathResult.exitCode, 1);
    assert.match(errorText(pathResult), /poster must point at a \.webp\/\.png\/\.jpg\/\.jpeg poster/);
  });

  it("fails on duplicate originals with identical bytes", async () => {
    const fixture = await buildFixture({
      mutate: async ({ segDir }) => {
        await writeFile(join(segDir, "game-1.mp4"), await readFile(join(segDir, "game-0.mp4")));
      },
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /duplicate original: .*game-0\.mp4 and .*game-1\.mp4 share SHA256/);
  });

  it("fails when two clips share one mp4", async () => {
    const fixture = await buildFixture();

    await remutateManifest(fixture, (manifest) => {
      manifest.clips[1].mp4 = manifest.clips[0].mp4;
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /clip mp4 reused by 2 clips/);
  });
});

describe("stage: budgets", () => {
  it("accepts eleven 720p60 highlights at the nine-second target without warnings", async () => {
    const fixture = await buildFixture({
      clipCount: 11,
      mutate: async ({ manifest, clips, segDir, mediaDir }) => {
        assert.equal(clips.length, 11);
        for (const [index, clip] of clips.entries()) {
          clip.bytes = 7_000_000;
          clip.durationSeconds = 9;
          await truncate(join(segDir, `game-${index}.mp4`), clip.bytes);
        }
        await writeManifest(mediaDir, manifest);
      },
    });
    const result = await runStage(fixture);
    assert.equal(result.exitCode, 0, errorText(result));
    assert.equal(warningText(result), "");
  });

  it("fails when the highlights library exceeds the 96 MiB budget", async () => {
    const fixture = await buildFixture({
      mutate: async ({ manifest, clips, segDir, mediaDir }) => {
        const oversized = 97 * MIB;

        await truncate(join(segDir, "game-0.mp4"), oversized);
        clips[0].bytes = oversized;
        await writeManifest(mediaDir, manifest);
      },
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /over the 100663296-byte \(96 MiB\) project budget/);
  });

  it("warns about a clip far above the ~7 MB target but still stages", async () => {
    const fixture = await buildFixture({
      mutate: async ({ manifest, clips, segDir, mediaDir }) => {
        const oversized = CLIP_TARGET_WARN_BYTES + 1;

        await truncate(join(segDir, "game-0.mp4"), oversized);
        clips[0].bytes = oversized;
        await writeManifest(mediaDir, manifest);
      },
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 0);
    assert.match(warningText(result), /far above the ~7 MB target/);
    assert.ok(result.report.candidate);
  });

  it("hard-stops above --max-mib, keeps prior candidates and leaves no temp dirs", async () => {
    const fixture = await buildFixture();

    await mkdir(join(fixture.outDir, "prior-candidate"), { recursive: true });
    await writeFile(join(fixture.outDir, "prior-candidate", "index.html"), "prior");

    const result = await runStage(fixture, { warnMib: 0.00005, maxMib: 0.0001 });

    assert.equal(result.exitCode, 2);
    assert.equal(result.report.status, "hard-stop");
    assert.match(errorText(result), /site hard stop/);
    assert.equal(result.report.candidate, null);
    assert.equal(await readFile(join(fixture.outDir, "prior-candidate", "index.html"), "utf8"), "prior");
    assert.deepEqual((await readdir(fixture.outDir)).filter((name) => name.startsWith(".stage-")), []);
  });

  it("warns at --warn-mib but still stages", async () => {
    const fixture = await buildFixture();
    const result = await runStage(fixture, { warnMib: 0.00005, maxMib: 1000 });

    assert.equal(result.exitCode, 0);
    assert.match(warningText(result), /site size warning/);
    assert.ok(result.report.candidate);
  });
});

describe("stage: dist validation", () => {
  it("fails when dist lacks required site files", async () => {
    for (const [name, pattern] of [
      ["index.html", /missing required site file: index\.html/],
      ["CNAME", /missing required site file: CNAME/],
      ["privacy/index.html", /missing required site file: privacy\/index\.html/],
    ]) {
      const fixture = await buildFixture();

      await rm(join(fixture.distDir, name));

      const result = await runStage(fixture);

      assert.equal(result.exitCode, 1, name);
      assert.match(errorText(result), pattern, name);
    }
  });

  it("fails when dist is missing entirely", async () => {
    const fixture = await buildFixture();
    const result = await runStage(fixture, { distDir: join(fixture.root, "no-dist") });

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /dist directory not found/);
  });

  it("fails on a collision between dist and staged assets", async () => {
    const fixture = await buildFixture();

    await mkdir(join(fixture.distDir, "media", "highlights", "bb12"), { recursive: true });
    await writeFile(join(fixture.distDir, "media", "highlights", "bb12", "game-0.mp4"), mp4Bytes("collision"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /collision: dist already contains media\/highlights\/bb12\/game-0\.mp4/);
  });

  it("fails on a collision with the manifest path in dist", async () => {
    const fixture = await buildFixture();

    await writeFile(join(fixture.distDir, "highlights.json"), "{}");

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /collision: dist already contains highlights\.json/);
  });

  it("fails on symlinks in the media directory", async () => {
    const fixture = await buildFixture();

    await symlink(join(fixture.segDir, "game-0.mp4"), join(fixture.segDir, "link.mp4"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /symlink not allowed: media\/highlights\/bb12\/link\.mp4/);
  });

  it("fails on symlinks inside dist", async () => {
    const fixture = await buildFixture();

    await symlink(join(fixture.distDir, "index.html"), join(fixture.distDir, "link.html"));

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /symlink not allowed: link\.html/);
  });

  it("refuses output directories nested inside the inputs", async () => {
    const fixture = await buildFixture();
    const result = await runStage(fixture, { outDir: join(fixture.mediaDir, "out") });

    assert.equal(result.exitCode, 1);
    assert.match(errorText(result), /--out must not be inside the media or dist directory/);
  });
});

describe("stage: omissions records", () => {
  it("accepts a valid omissions.json and keeps it out of the candidate", async () => {
    const fixture = await buildFixture({
      mutate: async ({ mediaDir }) => {
        await writeFile(
          join(mediaDir, "omissions.json"),
          `${JSON.stringify([
            { match: "Grand Final", reason: "full broadcast stream only, no individual VOD" },
            { match: "Losers Round 1", reason: "feed went offline", videoId: videoId(9) },
          ])}\n`,
        );
      },
    });

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 0);
    await assert.rejects(() => readFile(join(result.report.candidate, "omissions.json")));
  });

  it("fails when an omission reason is missing or contradicts the library", async () => {
    const missingReason = await buildFixture({
      mutate: async ({ mediaDir }) => {
        await writeFile(join(mediaDir, "omissions.json"), `${JSON.stringify([{ match: "Grand Final" }])}\n`);
      },
    });

    const reasonResult = await runStage(missingReason);

    assert.equal(reasonResult.exitCode, 1);
    assert.match(reasonResult.report.errors.join("\n"), /missing key "reason"/);

    const contradiction = await buildFixture({
      mutate: async ({ mediaDir }) => {
        await writeFile(
          join(mediaDir, "omissions.json"),
          `${JSON.stringify([{ match: "game 0", reason: "oops", videoId: videoId(0) }])}\n`,
        );
      },
    });

    const conflictResult = await runStage(contradiction);

    assert.equal(conflictResult.exitCode, 1);
    assert.match(conflictResult.report.errors.join("\n"), /also in the clip library/);
  });
});

describe("stage: photo growth state", () => {
  it("records photo growth across stagings", async () => {
    const fixture = await buildFixture();
    const first = await runStage(fixture);

    assert.equal(first.exitCode, 0);
    assert.equal(first.report.totals.photoGrowthBytes, null);
    assert.ok(await stat(join(fixture.outDir, ".kw-stage-state.json")));

    const newPhoto = webpBytes("photo2");

    await writeFile(join(fixture.distDir, "assets", "photo-2.webp"), newPhoto);

    const second = await runStage(fixture);

    assert.equal(second.exitCode, 0);
    assert.equal(second.report.totals.photoGrowthBytes, newPhoto.length);

    // renaming the photo away shrinks the gallery on the next run
    await rename(join(fixture.distDir, "assets", "photo-2.webp"), join(fixture.distDir, "assets", "photo-2.bak"));

    const third = await runStage(fixture);

    assert.equal(third.exitCode, 0);
    assert.equal(third.report.totals.photoGrowthBytes, -newPhoto.length);
  });

  it("tolerates a corrupt state file with a warning", async () => {
    const fixture = await buildFixture();

    await mkdir(fixture.outDir, { recursive: true });
    await writeFile(join(fixture.outDir, ".kw-stage-state.json"), "not json {{{");

    const result = await runStage(fixture);

    assert.equal(result.exitCode, 0);
    assert.match(warningText(result), /ignoring photo-growth state/);
  });
});

describe("stage: CLI", () => {
  it("parses options with defaults and rejects invalid combinations", () => {
    const options = parseStageArgs(["--media", "m", "--dist", "d", "--out", "o"]);

    assert.equal(options.warnMib, 400);
    assert.equal(options.maxMib, 700);
    assert.equal(options.json, false);

    const inline = parseStageArgs(["--media=m", "--dist=d", "--out=o", "--warn-mib=500", "--max-mib=600", "--json"]);

    assert.equal(inline.warnMib, 500);
    assert.equal(inline.maxMib, 600);
    assert.equal(inline.json, true);

    assert.throws(() => parseStageArgs(["--warn-mib=800", "--max-mib=700"]), /--max-mib must be >= --warn-mib/);
    assert.throws(() => parseStageArgs(["--bogus"]), /Unknown option: --bogus/);
    assert.throws(() => parseStageArgs(["--media"]), /--media requires a value/);
    assert.throws(() => parseStageArgs(["--max-mib=0"]), /positive number of MiB/);
  });

  it("runs end to end with exit codes and machine-readable --json output", async () => {
    const fixture = await buildFixture();
    const ok = spawnSync(process.execPath, [CLI, "--media", fixture.mediaDir, "--dist", fixture.distDir, "--out", fixture.outDir, "--json"], {
      encoding: "utf8",
    });

    assert.equal(ok.status, 0, ok.stderr);

    const report = JSON.parse(ok.stdout);

    assert.equal(report.status, "staged");
    assert.equal(report.clipCount, 2);
    assert.ok(report.candidate);
    assert.ok(report.topContributors.length > 0);

    const broken = await buildFixture();

    await writeFile(join(broken.segDir, "game-0.mp4"), mp4Bytes("tampered"));

    const bad = spawnSync(process.execPath, [CLI, "--media", broken.mediaDir, "--dist", broken.distDir, "--out", broken.outDir], {
      encoding: "utf8",
    });

    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /checksum mismatch/);

    const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });

    assert.equal(help.status, 0);
    assert.match(help.stdout, /--media/);
  });
});