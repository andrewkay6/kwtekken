// kw-visualqa: offline coverage for tools/kw/visual.mjs — the pure report
// logic the browser QA run is built from. Argument handling, request
// classification, candidate path sandboxing, media accounting, the
// blank/overflow/circular-mark verdicts, candidate scanning over real temp
// fixtures, report aggregation and the CLI's usage/launch-error contract all
// run on Node built-ins. The browser runtime itself is never launched here
// (no Playwright, no Chromium, no network in the guest) — the structural
// guards below keep the script dependency-free and hermetic until the real
// release-gate run outside the guest.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import {
  CAPTURE_ROUTES,
  DEFAULT_TIMEOUT_MS,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  MP4_BUDGET,
  USAGE,
  UsageError,
  assessBlankScreen,
  buildReport,
  checkHorizontalOverflow,
  classifyRequestUrl,
  collectDistinctMp4Urls,
  countDistinctMp4Urls,
  expectedScreenshotNames,
  isCircularBrandMark,
  mimeForPath,
  parseArgs,
  resolveCandidateFile,
  runVisualQA,
  scanCandidate,
  summarizeReport,
} from "../tools/kw/visual.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VISUAL_PATH = join(REPO_ROOT, "tools", "kw", "visual.mjs");
const ORIGIN = "http://kw-candidate.test";

// ---------------------------------------------------------------------------
// Temp-fixture helpers (everything lands in the OS temp dir, never the repo)
// ---------------------------------------------------------------------------

const tempRoots = [];

after(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));

  tempRoots.push(root);

  return root;
}

/** Writes a candidate tree from a {relative path: contents} map. */
async function makeCandidate(files = {}) {
  const root = await makeTempDir("kw-visualqa-candidate-");

  for (const [relativePath, contents] of Object.entries(files)) {
    const full = join(root, relativePath);

    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, contents);
  }

  return root;
}

function manifestFixture(clipCount = 3) {
  return {
    version: 1,
    event: { id: "bb12", name: "Basement Brawl 12", date: "2026-12-03" },
    clips: Array.from({ length: clipCount }, (_, index) => ({
      id: `clip-${index + 1}`,
      players: [
        { tag: `Tag ${index}A`, character: null },
        { tag: `Tag ${index}B`, character: "King" },
      ],
      round: "Winners Round 1",
      videoId: `vid${String(index).padStart(8, "0")}`,
      startSeconds: index * 30,
      durationSeconds: 7,
      mp4: `media/highlights/v-test/clip-${index + 1}.mp4`,
      poster: `media/highlights/v-test/clip-${index + 1}.webp`,
      bytes: 750_000,
    })),
  };
}

const FULL_CANDIDATE_FILES = {
  "index.html": "<!doctype html><html><body><div id=\"root\"></div></body></html>",
  "highlights.json": JSON.stringify(manifestFixture(3)),
  "media/highlights/v-test/clip-1.mp4": "fake-mp4-bytes",
  "media/highlights/v-test/clip-1.webp": "fake-webp-bytes",
  "media/highlights/v-test/clip-2.mp4": "fake-mp4-bytes-2",
  "media/highlights/v-test/clip-2.webp": "fake-webp-bytes-2",
  "media/highlights/v-test/clip-3.mp4": "fake-mp4-bytes-3",
  "media/highlights/v-test/clip-3.webp": "fake-webp-bytes-3",
};

/** Runs the CLI the way an operator would; returns the spawn result. */
function runCli(args, options = {}) {
  return spawnSync(process.execPath, [VISUAL_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    ...options,
  });
}

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
  it("accepts the four required flags and the default budget", () => {
    const options = parseArgs([
      "--candidate", "/tmp/candidate",
      "--playwright", "/opt/playwright-core",
      "--chromium", "/opt/chrome/chromium",
      "--out", "/tmp/qa-out",
    ]);

    assert.equal(options.candidate, "/tmp/candidate");
    assert.equal(options.playwright, "/opt/playwright-core");
    assert.equal(options.chromium, "/opt/chrome/chromium");
    assert.equal(options.out, "/tmp/qa-out");
    assert.equal(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  });

  it("accepts --name=value forms and an explicit timeout", () => {
    const options = parseArgs([
      "--candidate=/tmp/c",
      "--playwright=/opt/pw",
      "--chromium=/opt/chromium",
      "--out=/tmp/o",
      "--timeout-ms=5000",
    ]);

    assert.equal(options.candidate, "/tmp/c");
    assert.equal(options.timeoutMs, 5000);
  });

  it("rejects every missing required flag by name", () => {
    const complete = [
      "--candidate", "/tmp/c",
      "--playwright", "/opt/pw",
      "--chromium", "/opt/chromium",
      "--out", "/tmp/o",
    ];

    for (const flag of ["--candidate", "--playwright", "--chromium", "--out"]) {
      const without = complete.filter((value, index) => {
        // Drop the flag and its value.
        return value !== flag && complete[index - 1] !== flag;
      });

      assert.throws(
        () => parseArgs(without),
        (error) => error instanceof UsageError && error.message.includes(`missing ${flag}`),
        `${flag} is reported missing`,
      );
    }
  });

  it("rejects unknown flags, positional arguments and empty values", () => {
    assert.throws(
      () => parseArgs(["--bogus=1"]),
      /unknown flag "--bogus"/,
    );

    assert.throws(
      () => parseArgs(["candidate-dir"]),
      /unexpected argument "candidate-dir"/,
    );

    assert.throws(
      () => parseArgs(["--candidate", ""]),
      /missing value for --candidate/,
    );

    // A flag may never swallow the next flag as its value.
    assert.throws(
      () => parseArgs(["--candidate", "--playwright", "/opt/pw"]),
      /missing value for --candidate/,
    );
  });

  it("validates --timeout-ms as a positive integer", () => {
    for (const bad of ["abc", "0", "-3", "1.5"]) {
      assert.throws(
        () => parseArgs(["--timeout-ms", bad]),
        /--timeout-ms must be a positive integer/,
        `"${bad}" is rejected`,
      );
    }

    assert.equal(
      parseArgs([
        "--candidate", "/tmp/c",
        "--playwright", "/opt/pw",
        "--chromium", "/opt/chromium",
        "--out", "/tmp/o",
        "--timeout-ms", "1",
      ]).timeoutMs,
      1,
    );
  });

  it("short-circuits to help for -h and --help", () => {
    assert.deepEqual(parseArgs(["-h"]), { help: true });
    assert.deepEqual(parseArgs(["--help"]), { help: true });
    // Help wins even alongside other arguments.
    assert.deepEqual(parseArgs(["--candidate", "/tmp/c", "--help"]), { help: true });
  });

  it("documents every required flag in the usage text", () => {
    for (const flag of ["--candidate", "--playwright", "--chromium", "--out", "--timeout-ms"]) {
      assert.ok(USAGE.includes(flag), `the usage text documents ${flag}`);
    }

    assert.match(USAGE, /Exit codes/);
    assert.ok(String(MP4_BUDGET) === "4");
    assert.ok([EXIT_OK, EXIT_FAIL, EXIT_USAGE].every((code) => Number.isInteger(code)));
  });
});

// ---------------------------------------------------------------------------
// classifyRequestUrl
// ---------------------------------------------------------------------------

describe("classifyRequestUrl", () => {
  it("classifies same-origin requests as candidate assets", () => {
    assert.equal(classifyRequestUrl("http://kw-candidate.test/", ORIGIN), "candidate");
    assert.equal(classifyRequestUrl("http://kw-candidate.test/assets/app-1.js", ORIGIN), "candidate");
    assert.equal(classifyRequestUrl("http://kw-candidate.test/highlights.json", ORIGIN), "candidate");
    assert.equal(
      classifyRequestUrl("http://kw-candidate.test/media/highlights/v1/a.mp4", ORIGIN),
      "candidate",
    );
  });

  it("blocks every foreign origin, including lookalikes and scheme swaps", () => {
    assert.equal(classifyRequestUrl("https://www.youtube.com/embed/x", ORIGIN), "external");
    assert.equal(classifyRequestUrl("https://kw-candidate.test/x", ORIGIN), "external");
    assert.equal(classifyRequestUrl("http://kw-candidate.test.evil.com/x", ORIGIN), "external");
    assert.equal(classifyRequestUrl("http://127.0.0.1:8080/x", ORIGIN), "external");
    assert.equal(classifyRequestUrl("file:///etc/passwd", ORIGIN), "external");
  });

  it("lets page-internal schemes through without touching the network", () => {
    assert.equal(classifyRequestUrl("blob:http://kw-candidate.test/9a-bb", ORIGIN), "internal");
    assert.equal(classifyRequestUrl("data:image/webp;base64,AA", ORIGIN), "internal");
    assert.equal(classifyRequestUrl("about:blank", ORIGIN), "internal");
  });

  it("fails closed on malformed or non-string URLs", () => {
    assert.equal(classifyRequestUrl("not a url", ORIGIN), "external");
    assert.equal(classifyRequestUrl("", ORIGIN), "external");
    assert.equal(classifyRequestUrl(null, ORIGIN), "external");
    assert.equal(classifyRequestUrl(undefined, ORIGIN), "external");
    assert.equal(classifyRequestUrl(42, ORIGIN), "external");
  });
});

// ---------------------------------------------------------------------------
// resolveCandidateFile
// ---------------------------------------------------------------------------

describe("resolveCandidateFile", () => {
  const ROOT = "/candidate";

  it("maps the site root and asset paths inside the candidate", () => {
    assert.equal(resolveCandidateFile("/", ROOT), join(ROOT, "index.html"));
    assert.equal(resolveCandidateFile("/index.html", ROOT), join(ROOT, "index.html"));
    assert.equal(resolveCandidateFile("/assets/app-1.js", ROOT), join(ROOT, "assets", "app-1.js"));
    assert.equal(
      resolveCandidateFile("/media/highlights/v1/a.mp4", ROOT),
      join(ROOT, "media", "highlights", "v1", "a.mp4"),
    );
  });

  it("refuses every traversal, encoded traversal and unsafe path", () => {
    assert.equal(resolveCandidateFile("/../escape", ROOT), null);
    assert.equal(resolveCandidateFile("/%2e%2e/escape", ROOT), null);
    assert.equal(resolveCandidateFile("/a%2f..%2f..%2fescape", ROOT), null);
    assert.equal(resolveCandidateFile("/..\\windows\\system32", ROOT), null);
    assert.equal(resolveCandidateFile("/a%00b", ROOT), null);
    assert.equal(resolveCandidateFile("/%zz", ROOT), null);
  });

  it("keeps absolute-looking paths inside the sandbox (they 404, never escape)", () => {
    assert.equal(resolveCandidateFile("/etc/passwd", ROOT), join(ROOT, "etc", "passwd"));
  });

  it("rejects non-string and empty input", () => {
    assert.equal(resolveCandidateFile("", ROOT), null);
    assert.equal(resolveCandidateFile(null, ROOT), null);
    assert.equal(resolveCandidateFile(undefined, ROOT), null);
    assert.equal(resolveCandidateFile(42, ROOT), null);
  });
});

// ---------------------------------------------------------------------------
// mimeForPath and the mp4 accounting
// ---------------------------------------------------------------------------

describe("mimeForPath", () => {
  it("serves the site's asset types with correct content types", () => {
    assert.equal(mimeForPath("/x/index.html"), "text/html; charset=utf-8");
    assert.equal(mimeForPath("/x/app-1.js"), "text/javascript; charset=utf-8");
    assert.equal(mimeForPath("/x/mod.mjs"), "text/javascript; charset=utf-8");
    assert.equal(mimeForPath("/x/site.css"), "text/css; charset=utf-8");
    assert.equal(mimeForPath("/x/highlights.json"), "application/json; charset=utf-8");
    assert.equal(mimeForPath("/x/photo.webp"), "image/webp");
    assert.equal(mimeForPath("/x/photo.png"), "image/png");
    assert.equal(mimeForPath("/x/clip.mp4"), "video/mp4");
    assert.equal(mimeForPath("/x/favicon.ico"), "image/x-icon");
    assert.equal(mimeForPath("/x/font.woff2"), "font/woff2");
  });

  it("is case-insensitive and falls back to octet-stream", () => {
    assert.equal(mimeForPath("/x/INDEX.HTML"), "text/html; charset=utf-8");
    assert.equal(mimeForPath("/x/Clip.MP4"), "video/mp4");
    assert.equal(mimeForPath("/x/no-extension"), "application/octet-stream");
    assert.equal(mimeForPath("/x/blob.bin"), "application/octet-stream");
    assert.equal(mimeForPath(null), "application/octet-stream");
    assert.equal(mimeForPath(""), "application/octet-stream");
  });
});

describe("mp4 accounting", () => {
  const urls = [
    "http://kw-candidate.test/media/highlights/v1/a.mp4",
    "http://kw-candidate.test/media/highlights/v1/a.mp4",
    "http://kw-candidate.test/media/highlights/v1/b.MP4",
    "http://kw-candidate.test/media/highlights/v1/c.webp",
    "http://kw-candidate.test/assets/site.css",
    "http://kw-candidate.test/media/highlights/v1/a.mp4?download=1",
    "junk",
    null,
    42,
    "",
  ];

  it("collects sorted, de-duplicated mp4 URLs and skips everything else", () => {
    const distinct = collectDistinctMp4Urls(urls);

    assert.deepEqual(distinct, [
      "http://kw-candidate.test/media/highlights/v1/a.mp4",
      "http://kw-candidate.test/media/highlights/v1/a.mp4?download=1",
      "http://kw-candidate.test/media/highlights/v1/b.MP4",
    ]);
    assert.equal(countDistinctMp4Urls(urls), 3);
  });

  it("degrades absent or malformed input to empty", () => {
    assert.deepEqual(collectDistinctMp4Urls(null), []);
    assert.deepEqual(collectDistinctMp4Urls("not an array"), []);
    assert.equal(countDistinctMp4Urls(undefined), 0);
    assert.deepEqual(collectDistinctMp4Urls([]), []);
  });
});

// ---------------------------------------------------------------------------
// Blank-screen, overflow and circular-mark verdicts
// ---------------------------------------------------------------------------

describe("assessBlankScreen", () => {
  it("passes real pages and fails empty ones", () => {
    assert.equal(assessBlankScreen({ textLength: 400, mainHeight: 900 }), true);
    assert.equal(assessBlankScreen({ textLength: 30, mainHeight: 150 }), true, "thresholds are inclusive");
    assert.equal(assessBlankScreen({ textLength: 0, mainHeight: 0 }), false);
    assert.equal(assessBlankScreen({ textLength: 10, mainHeight: 800 }), false, "too little text");
    assert.equal(assessBlankScreen({ textLength: 500, mainHeight: 40 }), false, "no rendered main");
  });

  it("degrades malformed input to a fail rather than throwing", () => {
    assert.equal(assessBlankScreen(null), false);
    assert.equal(assessBlankScreen(undefined), false);
    assert.equal(assessBlankScreen("text"), false);
    assert.equal(assessBlankScreen(42), false);
    assert.equal(assessBlankScreen({ textLength: NaN, mainHeight: NaN }), false);
  });
});

describe("checkHorizontalOverflow", () => {
  it("allows rounding tolerance but fails real overflow", () => {
    assert.equal(checkHorizontalOverflow({ scrollWidth: 320, clientWidth: 320 }), true);
    assert.equal(checkHorizontalOverflow({ scrollWidth: 321, clientWidth: 320 }), true, "1px tolerance");
    assert.equal(checkHorizontalOverflow({ scrollWidth: 322, clientWidth: 320 }), false);
    assert.equal(
      checkHorizontalOverflow({ scrollWidth: 341, clientWidth: 320 }, 1),
      false,
    );
  });

  it("honours a custom tolerance and fails zero-width viewports", () => {
    assert.equal(checkHorizontalOverflow({ scrollWidth: 330, clientWidth: 320 }, 20), true);
    assert.equal(checkHorizontalOverflow({ scrollWidth: 0, clientWidth: 0 }), false);
    assert.equal(checkHorizontalOverflow(null), false);
    assert.equal(checkHorizontalOverflow({ scrollWidth: NaN, clientWidth: 320 }), false);
  });
});

describe("isCircularBrandMark", () => {
  it("accepts a loaded image whose radius is half its width", () => {
    assert.equal(isCircularBrandMark({ borderRadius: 23, width: 46, naturalWidth: 92 }), true);
    assert.equal(isCircularBrandMark({ borderRadius: 18.5, width: 37, naturalWidth: 74 }), true);
  });

  it("rejects square marks, unloaded images and malformed input", () => {
    assert.equal(isCircularBrandMark({ borderRadius: 7, width: 46, naturalWidth: 92 }), false, "rounded rect");
    assert.equal(isCircularBrandMark({ borderRadius: 23, width: 46, naturalWidth: 0 }), false, "unloaded");
    assert.equal(isCircularBrandMark({ borderRadius: 23, width: 0, naturalWidth: 92 }), false);
    assert.equal(isCircularBrandMark({ borderRadius: NaN, width: 46, naturalWidth: 92 }), false);
    assert.equal(isCircularBrandMark(null), false);
    assert.equal(isCircularBrandMark({}), false);
  });
});

// ---------------------------------------------------------------------------
// scanCandidate over real temp fixtures
// ---------------------------------------------------------------------------

describe("scanCandidate", () => {
  it("reads a fully staged candidate: manifest, event and media version", async () => {
    const root = await makeCandidate(FULL_CANDIDATE_FILES);
    const scan = await scanCandidate(root);

    assert.equal(scan.root, resolve(root));
    assert.equal(scan.indexHtml, true);
    assert.equal(scan.highlights.present, true);
    assert.equal(scan.highlights.problem, null);
    assert.equal(scan.highlights.clips, 3);
    assert.equal(scan.highlights.event, "Basement Brawl 12");
    assert.equal(scan.mediaVersion, "v-test");
    assert.equal(scan.mediaFiles, 6);
  });

  it("treats a candidate without highlights.json as a fallback run", async () => {
    const root = await makeCandidate({ "index.html": "<!doctype html>" });
    const scan = await scanCandidate(root);

    assert.equal(scan.indexHtml, true);
    assert.equal(scan.highlights.present, false);
    assert.equal(scan.highlights.clips, 0);
    assert.equal(scan.mediaVersion, null);
    assert.equal(scan.mediaFiles, 0);
  });

  it("records manifest parse problems instead of throwing", async () => {
    const broken = await makeCandidate({
      "index.html": "<!doctype html>",
      "highlights.json": "{not json",
    });
    const brokenScan = await scanCandidate(broken);

    assert.equal(brokenScan.highlights.present, true);
    assert.match(brokenScan.highlights.problem, /not valid JSON/);
    assert.equal(brokenScan.highlights.clips, 0);

    const noClips = await makeCandidate({
      "index.html": "<!doctype html>",
      "highlights.json": JSON.stringify({ version: 1 }),
    });
    const noClipsScan = await scanCandidate(noClips);

    assert.equal(noClipsScan.highlights.present, true);
    assert.match(noClipsScan.highlights.problem, /no clips array/);

    const notAnObject = await makeCandidate({
      "index.html": "<!doctype html>",
      "highlights.json": "[]",
    });

    assert.match((await scanCandidate(notAnObject)).highlights.problem, /not a manifest object/);
  });

  it("fails closed on an empty or missing directory", async () => {
    const empty = await makeCandidate({});
    const emptyScan = await scanCandidate(empty);

    assert.equal(emptyScan.indexHtml, false);
    assert.equal(emptyScan.highlights.present, false);

    const missing = await scanCandidate(join(empty, "does-not-exist"));

    assert.equal(missing.indexHtml, false);
    assert.equal(missing.highlights.present, false);
  });

  it("picks the first sorted media version and counts only its files", async () => {
    const root = await makeCandidate({
      ...FULL_CANDIDATE_FILES,
      "media/highlights/v-older/stray.mp4": "x",
      "media/highlights/v-older/stray.webp": "y",
    });
    const scan = await scanCandidate(root);

    // A real candidate carries exactly one version directory (the stager
    // enforces it); the sort only makes the pick deterministic.
    assert.equal(scan.mediaVersion, "v-older", "sorted first wins deterministically");
    assert.equal(scan.mediaFiles, 2, "files outside the chosen version are not counted");
  });
});

// ---------------------------------------------------------------------------
// buildReport and summarizeReport
// ---------------------------------------------------------------------------

describe("buildReport", () => {
  function sampleReport() {
    return buildReport({
      candidate: {
        root: "/tmp/candidate",
        indexHtml: true,
        highlights: { present: true, clips: 11, problem: null },
        mediaVersion: "v1",
      },
      origin: ORIGIN,
      checks: [
        { name: "player-playback", ok: true, detail: "played" },
        { name: "mp4-budget", ok: false, detail: 42 },
        { name: "overflow-320" },
      ],
      screenshots: [{ name: "home-1440.png", route: "home", viewport: "1440", bytes: 1234 }],
      requests: [
        { url: "http://kw-candidate.test/media/highlights/v1/a.mp4", kind: "candidate" },
        { url: "http://kw-candidate.test/media/highlights/v1/a.mp4", kind: "candidate" },
        { url: "http://kw-candidate.test/media/highlights/v1/b.mp4", kind: "candidate" },
        { url: "http://kw-candidate.test/assets/site.css", kind: "candidate" },
        { url: "https://www.youtube.com/embed/x", kind: "external" },
        { url: "https://www.youtube.com/embed/x", kind: "external" },
        { url: "blob:http://kw-candidate.test/1", kind: "internal" },
      ],
      pageErrors: [{ url: ORIGIN, message: "boom" }],
      generatedAt: "2026-12-19T00:00:00.000Z",
    });
  }

  it("normalizes checks and aggregates the summary", () => {
    const report = sampleReport();

    assert.equal(report.summary.total, 3);
    assert.equal(report.summary.passed, 1);
    assert.equal(report.summary.failed, 2);
    assert.deepEqual(report.summary.failures, ["mp4-budget", "overflow-320"]);
    assert.equal(report.summary.ok, false);
    assert.equal(report.checks[1].detail, "", "a non-string detail coerces to empty");
    assert.equal(report.checks[2].ok, false, "a missing ok is a fail");
    assert.equal(report.generatedAt, "2026-12-19T00:00:00.000Z");
  });

  it("accounts candidate mp4s de-duplicated and counts blocked externals", () => {
    const report = sampleReport();

    assert.equal(report.requests.total, 7);
    assert.equal(report.requests.mp4Distinct, 2);
    assert.deepEqual(report.requests.mp4Urls, [
      "http://kw-candidate.test/media/highlights/v1/a.mp4",
      "http://kw-candidate.test/media/highlights/v1/b.mp4",
    ]);
    assert.equal(report.requests.blockedExternal, 1, "distinct blocked URLs");
    assert.deepEqual(report.requests.blockedExternalUrls, ["https://www.youtube.com/embed/x"]);
  });

  it("carries the candidate summary and page errors", () => {
    const report = sampleReport();

    assert.equal(report.candidate.root, "/tmp/candidate");
    assert.equal(report.candidate.indexHtml, true);
    assert.equal(report.candidate.highlightsPresent, true);
    assert.equal(report.candidate.highlightsClips, 11);
    assert.equal(report.candidate.mediaVersion, "v1");
    assert.equal(report.pageErrors.length, 1);
    assert.equal(report.screenshots[0].name, "home-1440.png");
  });

  it("degrades absent input to an empty, vacuously passing report", () => {
    const report = buildReport();

    assert.equal(report.summary.total, 0);
    assert.equal(report.summary.ok, true);
    assert.deepEqual(report.checks, []);
    assert.deepEqual(report.requests.mp4Urls, []);
    assert.equal(report.candidate.root, "");
  });
});

describe("summarizeReport", () => {
  it("renders one line per check with the verdict and failure names", () => {
    const report = buildReport({
      checks: [
        { name: "player-playback", ok: true, detail: "played" },
        { name: "mp4-budget", ok: false, detail: "5 distinct" },
      ],
      candidate: { root: "/tmp/candidate" },
      origin: ORIGIN,
    });

    const text = summarizeReport(report);

    assert.match(text, /PASS player-playback — played/);
    assert.match(text, /FAIL mp4-budget — 5 distinct/);
    assert.match(text, /1\/2 checks passed — FAIL/);
    assert.match(text, /mp4-budget/);
    assert.match(text, /kw-candidate/);
  });

  it("treats an empty report as vacuously passing", () => {
    assert.match(summarizeReport(buildReport()), /0\/0 checks passed — PASS/);
    assert.match(summarizeReport({}), /0\/0 checks passed — PASS/);
  });
});

// ---------------------------------------------------------------------------
// expectedScreenshotNames — the capture-completeness contract
// ---------------------------------------------------------------------------

describe("expectedScreenshotNames", () => {
  it("lists every captured route at both reference viewports exactly once", () => {
    const names = expectedScreenshotNames();

    assert.deepEqual(names, [
      "home-1440.png",
      "home-390.png",
      "events-1440.png",
      "events-390.png",
      "bb13-detail-1440.png",
      "bb13-detail-390.png",
      "photos-1440.png",
      "photos-390.png",
    ]);
    assert.equal(names.length, CAPTURE_ROUTES.length * 2);
    assert.equal(new Set(names).size, names.length, "no duplicate screenshot names");

    for (const route of CAPTURE_ROUTES) {
      assert.ok(names.includes(`${route.name}-1440.png`), `${route.name} captured at 1440`);
      assert.ok(names.includes(`${route.name}-390.png`), `${route.name} captured at 390`);
    }
  });
});

// ---------------------------------------------------------------------------
// CLI contract: usage, launch and candidate errors exit without a browser
// ---------------------------------------------------------------------------

describe("CLI contract", () => {
  it("exits 2 with the usage text when invoked without arguments", () => {
    const result = runCli([]);

    assert.equal(result.status, EXIT_USAGE);
    assert.match(result.stderr, /missing --candidate/);
    assert.match(result.stderr, /Usage: node tools\/kw\/visual\.mjs/);
  });

  it("exits 2 naming the first missing required flag", () => {
    const result = runCli(["--candidate", "/tmp/c"]);

    assert.equal(result.status, EXIT_USAGE);
    assert.match(result.stderr, /missing --playwright/);
  });

  it("exits 2 on unknown flags and invalid values", () => {
    const unknown = runCli(["--bogus=1"]);

    assert.equal(unknown.status, EXIT_USAGE);
    assert.match(unknown.stderr, /unknown flag "--bogus"/);

    const badTimeout = runCli(["--timeout-ms", "abc"]);

    assert.equal(badTimeout.status, EXIT_USAGE);
    assert.match(badTimeout.stderr, /--timeout-ms must be a positive integer/);
  });

  it("prints the usage and exits 0 for --help", () => {
    const result = runCli(["--help"]);

    assert.equal(result.status, EXIT_OK);
    assert.match(result.stdout, /Usage: node tools\/kw\/visual\.mjs/);
    assert.match(result.stdout, /--candidate/);
  });

  it("exits 2 when the candidate has no index.html, before touching Playwright", async () => {
    const candidate = await makeCandidate({ "readme.txt": "not a site" });
    const out = await makeTempDir("kw-visualqa-out-");

    const result = runCli([
      "--candidate", candidate,
      "--playwright", "/definitely/not/playwright",
      "--chromium", "/definitely/not/chromium",
      "--out", out,
    ]);

    assert.equal(result.status, EXIT_USAGE);
    assert.match(result.stderr, /no index\.html/);
    assert.match(result.stderr, /staged candidate directory/);
  });

  it("exits 2 when the supplied Playwright path does not exist", async () => {
    const candidate = await makeCandidate(FULL_CANDIDATE_FILES);
    const out = await makeTempDir("kw-visualqa-out-");

    const result = runCli([
      "--candidate", candidate,
      "--playwright", join(out, "missing-playwright"),
      "--chromium", "/definitely/not/chromium",
      "--out", out,
    ]);

    assert.equal(result.status, EXIT_USAGE);
    assert.match(result.stderr, /--playwright path not found/);
  });

  it("exits 2 when the Playwright module exports no chromium launcher", async () => {
    const candidate = await makeCandidate(FULL_CANDIDATE_FILES);
    const out = await makeTempDir("kw-visualqa-out-");
    const fakeModule = join(out, "fake-playwright.mjs");

    await writeFile(fakeModule, "export const notChromium = true;\n", "utf8");

    const result = runCli([
      "--candidate", candidate,
      "--playwright", fakeModule,
      "--chromium", "/definitely/not/chromium",
      "--out", out,
    ]);

    assert.equal(result.status, EXIT_USAGE);
    assert.match(result.stderr, /does not export chromium\.launch/);
  });

  it("resolves a Playwright package directory to its index and reports launch failures", async () => {
    const candidate = await makeCandidate(FULL_CANDIDATE_FILES);
    const out = await makeTempDir("kw-visualqa-out-");

    // A package directory whose index.mjs exports a chromium that fails to
    // launch: proves directory resolution AND the launch-error contract,
    // with no real browser anywhere.
    const packageDir = join(out, "fake-playwright-package");

    await mkdir(packageDir, { recursive: true });
    await writeFile(
      join(packageDir, "index.mjs"),
      "export const chromium = { launch: async () => { throw new Error('fake launch failure'); } };\n",
      "utf8",
    );

    const result = runCli([
      "--candidate", candidate,
      "--playwright", packageDir,
      "--chromium", "/definitely/not/chromium",
      "--out", out,
    ]);

    assert.equal(result.status, EXIT_USAGE);
    assert.match(result.stderr, /fake launch failure/);
  });
});

// ---------------------------------------------------------------------------
// Structural guards: dependency-free, hermetic, guest-safe
// ---------------------------------------------------------------------------

describe("visual.mjs structure", () => {
  let source;

  it("statically imports only node builtins and loads Playwright dynamically", async () => {
    source = await readFile(VISUAL_PATH, "utf8");

    const staticImports = [...source.matchAll(/^import[^\n]*from\s*"([^"]+)"/gm)];

    assert.ok(staticImports.length >= 3, "the script imports its builtins");

    for (const match of staticImports) {
      assert.ok(
        match[1].startsWith("node:"),
        `static import must be a builtin, got "${match[1]}"`,
      );
    }

    assert.doesNotMatch(source, /^import[^\n]*playwright/mi, "Playwright is never a static import");
    assert.match(
      source,
      /await import\(pathToFileURL\(/,
      "Playwright arrives only as an external dynamic import",
    );
  });

  it("never binds a port, downloads anything or embeds host paths", async () => {
    assert.doesNotMatch(source, /createServer|\.listen\(/, "interception is hermetic — no server");
    assert.doesNotMatch(source, /https?:\/\/(?!kw-candidate\.test)/, "no network origins beyond the fake candidate origin");
    assert.doesNotMatch(source, /file:\/\//, "no file URLs");
    assert.doesNotMatch(source, /(^|[^.\w])\/home\//, "no absolute host paths");
  });

  it("only runs as a script and exports its logic for the offline suite", async () => {
    assert.match(source, /isDirectExecution\(import\.meta\.url\)/, "the CLI is guarded");
    assert.equal(typeof parseArgs, "function");
    assert.equal(typeof runVisualQA, "function");
    assert.ok(UsageError.prototype instanceof Error);
    assert.equal(typeof buildReport, "function");
    assert.equal(typeof summarizeReport, "function");
    assert.equal(typeof scanCandidate, "function");
    assert.equal(typeof expectedScreenshotNames, "function");
  });

  it("captures every route at both reference widths and checks completeness via the helper", async () => {
    // Round-001 defect: the desktop pass captured only the home route at
    // 1440 while the completeness check expected all eight screenshots, so
    // the check failed on every run — invisible to the guest checker. Both
    // capture passes must iterate CAPTURE_ROUTES, and the completeness
    // check must derive its list from the shared helper.
    const runtime = await readFile(VISUAL_PATH, "utf8");

    const loops = runtime.match(/for \(const route of CAPTURE_ROUTES\)/g) ?? [];

    assert.ok(loops.length >= 2, "desktop and phone capture passes both iterate every route");
    assert.match(runtime, /captureRoute\(desktop, outDir, route, "1440"/);
    assert.match(runtime, /captureRoute\(phone, outDir, route, "390"/);
    assert.doesNotMatch(
      runtime,
      /captureRoute\(desktop, outDir, CAPTURE_ROUTES\[\d+\]/,
      "no single-route desktop capture — it silently dropped 3 of 8 screenshots",
    );
    assert.match(
      runtime,
      /const expected = expectedScreenshotNames\(\)/,
      "the completeness check derives its expectations from the shared helper",
    );
  });
});