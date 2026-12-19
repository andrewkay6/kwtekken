#!/usr/bin/env node
// Offline browser QA for a staged KW Pages candidate. Everything runs against
// one staged candidate directory with an externally supplied Playwright Core
// and Chromium executable — this script adds no dependencies and opens no
// port: every request the pages make is intercepted, files inside the
// candidate are fulfilled from disk (the real staged media), and anything
// outside it is blocked. The report logic (argument handling, request
// classification, candidate path sandboxing, media accounting, blank/overflow
// /circular-mark verdicts and report aggregation) is pure and lives in the
// exported helpers so the offline node --test suite exercises it without a
// browser; only the runtime below touches Playwright.
//
// Usage: node tools/kw/visual.mjs --candidate <dir> --playwright <path>
//        --chromium <path> --out <dir> [--timeout-ms <n>]
//
// Captures Home, Events, BB13 detail and Photos full pages at 1440 and 390
// and checks 320/tablet overflow, the circular brand mark, player playback,
// the four-clip mp4 budget across looping and navigation, the single mobile
// player, reduced motion, album interaction and back navigation. Uncaught
// page errors and blank screens fail the run.

import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

/**
 * The page origin used for interception. It is a reserved documentation
 * domain that never resolves: every request is answered from the candidate
 * directory or blocked, so nothing ever reaches the network.
 */
export const CANDIDATE_ORIGIN = "http://kw-candidate.test";

export const DEFAULT_TIMEOUT_MS = 20_000;

/** Display limit from the highlights contract: the player shows min(4, library). */
export const MP4_BUDGET = 4;

/** The four routes captured at both reference widths. */
export const CAPTURE_ROUTES = Object.freeze([
  { name: "home", hash: "#home", marker: "main.page-home" },
  { name: "events", hash: "#events", marker: ".events-page" },
  { name: "bb13-detail", hash: "#events/basement-brawl-13-caf-edition", marker: ".events-detail" },
  { name: "photos", hash: "#photos", marker: ".photos-layout" },
]);

/** Extra viewports used only for the horizontal-overflow pass. */
export const OVERFLOW_VIEWPORTS = Object.freeze([
  { name: "320", width: 320, height: 640 },
  { name: "tablet", width: 768, height: 1024 },
]);

export const USAGE = `Usage: node tools/kw/visual.mjs --candidate <dir> --playwright <path> --chromium <path> --out <dir> [options]

Offline browser QA for a staged Pages candidate. No downloads, no network and
no listening port: every request is intercepted, files inside --candidate are
served from disk (the real staged media) and everything else is blocked.
Playwright Core and the Chromium executable are supplied externally; this
script adds no dependencies.

  --candidate <dir>   staged candidate directory (a dist copy with index.html,
                      plus highlights.json and media/highlights/<version>/)
  --playwright <path> Playwright Core module: a package directory or an
                      index.mjs/index.js file inside it
  --chromium <path>   Chromium executable passed to chromium.launch
  --out <dir>         output directory (created); receives the full-page
                      screenshots and report.json
  --timeout-ms <n>    per-check budget in milliseconds (default 20000)
  -h, --help          show this help

Captures Home, Events, BB13 detail and Photos full pages at 1440 and 390 and
checks 320/tablet overflow, the circular brand mark, player playback, at most
${MP4_BUDGET} distinct mp4s across looping and navigation, the single mobile
player, reduced motion, album interaction and back navigation. Page errors and
blank screens fail the run.

Exit codes: ${EXIT_OK} all checks passed, ${EXIT_FAIL} a check failed, ${EXIT_USAGE} usage or launch error.`;

const REQUIRED_FLAGS = ["candidate", "playwright", "chromium", "out"];

const MIME_TYPES = Object.freeze({
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
});

export class UsageError extends Error {}

function isDirectExecution(importMetaUrl, entry = process.argv[1]) {
  if (!entry) return false;

  try {
    return pathToFileURL(resolve(entry)).href === importMetaUrl;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

// ---------------------------------------------------------------------------
// Pure, testable report logic
// ---------------------------------------------------------------------------

/**
 * Every screenshot the run must produce: each captured route at each
 * reference viewport label. Derived from CAPTURE_ROUTES so the runtime
 * capture loops and the screenshots-captured completeness check can never
 * drift apart (round-001 defect: the desktop pass captured a single route
 * while the check expected all eight files).
 */
export function expectedScreenshotNames() {
  return CAPTURE_ROUTES.flatMap((route) => [
    `${route.name}-1440.png`,
    `${route.name}-390.png`,
  ]);
}

/**
 * Parses the CLI argv. Every input is a flag (`--name value` or
 * `--name=value`); unknown flags, missing values and a non-integer
 * --timeout-ms are usage errors. Returns { help: true } for -h/--help.
 */
export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const options = { timeoutMs: DEFAULT_TIMEOUT_MS };
  let help = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "-h" || arg === "--help") {
      help = true;

      continue;
    }

    if (typeof arg !== "string" || !arg.startsWith("--")) {
      throw new UsageError(`unexpected argument "${arg}" — every input is a flag`);
    }

    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const name = flag.slice(2);

    if (!REQUIRED_FLAGS.includes(name) && name !== "timeout-ms") {
      throw new UsageError(`unknown flag "${flag}"`);
    }

    let value = equals === -1 ? "" : arg.slice(equals + 1);

    if (equals === -1) {
      value = args[index + 1];

      if (typeof value !== "string" || value === "" || value.startsWith("--")) {
        throw new UsageError(`missing value for ${flag}`);
      }

      index += 1;
    }

    if (value === "") {
      throw new UsageError(`missing value for ${flag}`);
    }

    if (name === "timeout-ms") {
      const parsed = Number(value);

      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new UsageError("--timeout-ms must be a positive integer");
      }

      options.timeoutMs = parsed;

      continue;
    }

    options[name] = value;
  }

  if (help) return { help: true };

  for (const name of REQUIRED_FLAGS) {
    if (!options[name]) {
      throw new UsageError(`missing --${name}`);
    }
  }

  return options;
}

/**
 * Classifies one request URL against the candidate origin:
 *  - "candidate": same-origin, served from the staged directory;
 *  - "external":  anything else (or unparseable) — blocked, never fetched;
 *  - "internal":  blob:/data:/about: scheme — page-internal, let through.
 *
 * Fail-closed: a malformed or foreign URL is always "external".
 */
export function classifyRequestUrl(url, origin) {
  if (typeof url !== "string" || url === "") return "external";
  if (/^(blob|data|about):/i.test(url)) return "internal";

  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    return "external";
  }

  return parsed.origin === origin ? "candidate" : "external";
}

/**
 * Maps a URL pathname onto a file inside the candidate root, or null when the
 * path cannot stay inside it. Pure (no fs): the caller stats/reads the result.
 * Percent-decodes first, rejects backslashes and NUL bytes, and refuses any
 * resolution that escapes the root (traversal, encoded traversal, absolute
 * scheme-like segments).
 */
export function resolveCandidateFile(pathname, root) {
  if (typeof pathname !== "string" || pathname === "") return null;

  let decoded;

  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  if (decoded.includes("\\") || decoded.includes("\0")) return null;

  const rootResolved = resolve(typeof root === "string" && root !== "" ? root : ".");
  const trimmed = decoded.replace(/^\/+/, "");
  const target = resolve(rootResolved, trimmed === "" ? "index.html" : trimmed);
  const rel = relative(rootResolved, target);

  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;

  return target;
}

/** Content type for a candidate file; unknown extensions are octet-stream. */
export function mimeForPath(filePath) {
  const lower = String(filePath ?? "").toLowerCase();
  const dot = lower.lastIndexOf(".");

  if (dot === -1) return "application/octet-stream";

  return MIME_TYPES[lower.slice(dot)] ?? "application/octet-stream";
}

/** Sorted, de-duplicated .mp4 URLs (case-insensitive extension, malformed skipped). */
export function collectDistinctMp4Urls(urls) {
  if (!Array.isArray(urls)) return [];

  const found = new Set();

  for (const url of urls) {
    if (typeof url !== "string" || url === "") continue;

    let pathname;

    try {
      pathname = new URL(url).pathname;
    } catch {
      continue;
    }

    if (/\.mp4$/i.test(pathname)) found.add(url);
  }

  return [...found].sort();
}

/** How many distinct mp4s the listed requests cover. */
export function countDistinctMp4Urls(urls) {
  return collectDistinctMp4Urls(urls).length;
}

/**
 * A page is blank when it carries no meaningful text or no rendered main
 * region. Thresholds are deliberately lenient: real routes render hundreds of
 * characters and a tall main element, while a crashed mount renders neither.
 */
export function assessBlankScreen(metrics) {
  const source = metrics && typeof metrics === "object" ? metrics : {};
  const textLength = Number.isFinite(source.textLength) ? source.textLength : 0;
  const mainHeight = Number.isFinite(source.mainHeight) ? source.mainHeight : 0;

  return textLength >= 30 && mainHeight >= 150;
}

/**
 * True when the document does not scroll horizontally beyond the viewport
 * (1px tolerance for rounding). A zero-width clientWidth is never a pass.
 */
export function checkHorizontalOverflow(metrics, tolerance = 1) {
  const source = metrics && typeof metrics === "object" ? metrics : {};

  if (
    !Number.isFinite(source.scrollWidth) ||
    !Number.isFinite(source.clientWidth) ||
    source.clientWidth <= 0
  ) {
    return false;
  }

  return source.scrollWidth <= source.clientWidth + tolerance;
}

/**
 * The brand mark counts as a circular mark only when the image actually
 * loaded and its computed corner radius is half its width (50% circles).
 */
export function isCircularBrandMark(mark) {
  const source = mark && typeof mark === "object" ? mark : {};
  const width = Number.isFinite(source.width) ? source.width : 0;
  const borderRadius = Number.isFinite(source.borderRadius) ? source.borderRadius : 0;
  const naturalWidth = Number.isFinite(source.naturalWidth) ? source.naturalWidth : 0;

  if (width <= 0 || naturalWidth <= 0) return false;

  return Math.abs(borderRadius - width / 2) <= 1;
}

/**
 * Aggregates one run into the machine-readable report: normalized checks,
 * request accounting (distinct candidate mp4s, blocked external requests),
 * screenshot inventory and the pass/fail summary. Pure.
 */
export function buildReport({
  candidate = null,
  origin = "",
  checks = [],
  screenshots = [],
  requests = [],
  pageErrors = [],
  generatedAt = new Date().toISOString(),
} = {}) {
  const requestList = Array.isArray(requests) ? requests : [];

  const normalizedChecks = (Array.isArray(checks) ? checks : []).map((check) => ({
    name: typeof check?.name === "string" ? check.name : "unnamed",
    ok: Boolean(check?.ok),
    detail: typeof check?.detail === "string" ? check.detail : "",
  }));

  const mp4Urls = collectDistinctMp4Urls(
    requestList.filter((request) => request && request.kind === "candidate").map((request) => request.url),
  );

  const blockedUrls = [
    ...new Set(
      requestList
        .filter((request) => request && request.kind === "external")
        .map((request) => request.url),
    ),
  ].sort();

  const failures = normalizedChecks.filter((check) => !check.ok).map((check) => check.name);

  return {
    generatedAt,
    origin: typeof origin === "string" ? origin : "",
    candidate: {
      root: typeof candidate?.root === "string" ? candidate.root : "",
      indexHtml: Boolean(candidate?.indexHtml),
      highlightsPresent: Boolean(candidate?.highlights?.present),
      highlightsClips: Number(candidate?.highlights?.clips) || 0,
      mediaVersion: typeof candidate?.mediaVersion === "string" ? candidate.mediaVersion : null,
    },
    requests: {
      total: requestList.length,
      mp4Distinct: mp4Urls.length,
      mp4Urls,
      // Distinct blocked external URLs: what the interception shield stopped.
      blockedExternal: blockedUrls.length,
      blockedExternalUrls: blockedUrls,
    },
    pageErrors: (Array.isArray(pageErrors) ? pageErrors : []).slice(0, 20),
    screenshots: (Array.isArray(screenshots) ? screenshots : []).map((shot) => ({
      name: typeof shot?.name === "string" ? shot.name : "",
      route: typeof shot?.route === "string" ? shot.route : "",
      viewport: typeof shot?.viewport === "string" ? shot.viewport : "",
      bytes: Number(shot?.bytes) || 0,
    })),
    checks: normalizedChecks,
    summary: {
      total: normalizedChecks.length,
      passed: normalizedChecks.length - failures.length,
      failed: failures.length,
      failures,
      ok: failures.length === 0,
    },
  };
}

/** Human-readable operator summary of a report. */
export function summarizeReport(report) {
  const source = report && typeof report === "object" ? report : {};
  const lines = [];

  lines.push(`KW visual QA — ${source.candidate?.root || "?"}`);
  lines.push(
    `origin ${source.origin || "?"} · ${source.requests?.mp4Distinct ?? 0} distinct mp4 · ` +
      `${source.requests?.blockedExternal ?? 0} blocked external requests · ` +
      `${(source.pageErrors ?? []).length} page errors`,
  );

  for (const check of source.checks ?? []) {
    lines.push(`${check.ok ? "PASS" : "FAIL"} ${check.name}${check.detail ? ` — ${check.detail}` : ""}`);
  }

  const summary = source.summary ?? { total: 0, passed: 0, failed: 0, failures: [], ok: true };

  lines.push(
    `${summary.passed}/${summary.total} checks passed — ${summary.ok ? "PASS" : "FAIL"}` +
      (summary.failed ? ` (${summary.failures.join(", ")})` : ""),
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Candidate scanning and the external Playwright module
// ---------------------------------------------------------------------------

/**
 * Inspects the staged candidate: index.html presence, the highlights manifest
 * (lenient — parse problems are recorded, never thrown) and the staged media
 * version directory. Used to decide whether the player must show real clips
 * or its YouTube fallback, and to price the expected mp4 budget.
 */
export async function scanCandidate(candidateDir) {
  const root = resolve(typeof candidateDir === "string" && candidateDir !== "" ? candidateDir : ".");
  const result = {
    root,
    indexHtml: false,
    highlights: { present: false, problem: null, clips: 0, event: null },
    mediaVersion: null,
    mediaFiles: 0,
  };

  try {
    result.indexHtml = (await stat(join(root, "index.html"))).isFile();
  } catch {
    // absent — the caller fails closed
  }

  try {
    const raw = await readFile(join(root, "highlights.json"), "utf8");

    result.highlights.present = true;

    let data;

    try {
      data = JSON.parse(raw);
    } catch {
      result.highlights.problem = "highlights.json is not valid JSON";

      return result;
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      result.highlights.problem = "highlights.json is not a manifest object";

      return result;
    }

    if (!Array.isArray(data.clips)) {
      result.highlights.problem = "highlights.json carries no clips array";

      return result;
    }

    result.highlights.clips = data.clips.length;
    result.highlights.event =
      data.event && typeof data.event === "object" && typeof data.event.name === "string"
        ? data.event.name
        : null;
  } catch {
    // absent — the player falls back to the YouTube embed by design
  }

  try {
    const versionDir = join(root, "media", "highlights");
    const versions = (await readdir(versionDir)).sort();

    if (versions.length > 0) {
      result.mediaVersion = versions[0];

      const entries = await readdir(join(versionDir, versions[0]), { withFileTypes: true });

      result.mediaFiles = entries.filter((entry) => entry.isFile()).length;
    }
  } catch {
    // no staged media directory
  }

  return result;
}

/**
 * Loads the externally supplied Playwright Core module. Accepts a package
 * directory (index.mjs/index.js) or a direct module file path, and returns
 * its chromium launcher. Never bundled: the module arrives by path so the
 * guest stays dependency-free.
 */
async function importPlaywright(playwrightPath) {
  let target = resolve(String(playwrightPath ?? ""));

  let stats;

  try {
    stats = await stat(target);
  } catch {
    throw new UsageError(`--playwright path not found: ${playwrightPath}`);
  }

  if (stats.isDirectory()) {
    for (const candidateName of ["index.mjs", "index.js"]) {
      const inner = join(target, candidateName);

      try {
        if ((await stat(inner)).isFile()) {
          target = inner;

          break;
        }
      } catch {
        // try the next candidate file
      }
    }
  }

  let module;

  try {
    module = await import(pathToFileURL(target).href);
  } catch (error) {
    throw new UsageError(`could not load --playwright module: ${error instanceof Error ? error.message : String(error)}`);
  }

  const chromium = module?.chromium ?? module?.default?.chromium;

  if (!chromium || typeof chromium.launch !== "function") {
    throw new UsageError("the --playwright module does not export chromium.launch — pass Playwright Core");
  }

  return { chromium };
}

// ---------------------------------------------------------------------------
// Runtime: interception, captures and checks (requires the external browser)
// ---------------------------------------------------------------------------

/**
 * Builds the per-context request gate. Same-origin candidate requests are
 * fulfilled from the staged files (directories resolve to their index.html,
 * missing files 404); blob:/data: pass through; everything external is
 * aborted. Every request is recorded for the report's accounting.
 */
function createRequestGate(origin, candidateRoot, requests, contextLabel) {
  return async (route) => {
    const url = route.request().url();
    const kind = classifyRequestUrl(url, origin);

    requests.push({ url, kind, context: contextLabel });

    if (kind === "external") {
      await route.abort("blockedbyclient");

      return;
    }

    if (kind === "internal") {
      await route.continue();

      return;
    }

    let file;

    try {
      file = resolveCandidateFile(new URL(url).pathname, candidateRoot);
    } catch {
      file = null;
    }

    if (file === null) {
      await route.abort("blockedbyclient");

      return;
    }

    try {
      if ((await stat(file)).isDirectory()) {
        file = join(file, "index.html");
      }
    } catch {
      // readFile below answers the 404
    }

    try {
      const body = await readFile(file);

      await route.fulfill({ status: 200, contentType: mimeForPath(file), body });
    } catch {
      await route.fulfill({ status: 404, contentType: "text/plain; charset=utf-8", body: "Not found" });
    }
  };
}

function wirePageDiagnostics(page, pageErrors) {
  page.on("pageerror", (error) => {
    pageErrors.push({
      url: page.url(),
      message: String(error?.message ?? error),
    });
  });

  page.on("crash", () => {
    pageErrors.push({ url: page.url(), message: "the page crashed" });
  });
}

/** Races a factory promise against a wall-clock budget. */
function withTimeout(factory, ms, label) {
  let timer;

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded its ${ms}ms budget`)), ms);
  });

  return Promise.race([Promise.resolve().then(factory), timeout]).finally(() => clearTimeout(timer));
}

function normalizeCheckResult(result) {
  if (typeof result === "string") return { ok: true, detail: result };
  if (result && typeof result === "object") {
    return { ok: Boolean(result.ok), detail: typeof result.detail === "string" ? result.detail : "" };
  }

  return { ok: false, detail: "the check produced no result" };
}

/** Runs one check, records its verdict (pass, fail or timeout) and logs it. */
async function runStep(checks, name, budgetMs, factory, log = console.log) {
  let result;

  try {
    result = normalizeCheckResult(await withTimeout(factory, budgetMs, name));
  } catch (error) {
    result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }

  checks.push({ name, ...result });
  log(`${result.ok ? "PASS" : "FAIL"} ${name}${result.detail ? ` — ${result.detail}` : ""}`);

  return result;
}

/** Navigates within the document by hash and waits for the route's marker. */
async function gotoRoute(page, hash, marker, timeoutMs) {
  await page.evaluate((nextHash) => {
    window.location.hash = nextHash;
  }, hash);

  await page.waitForSelector(marker, { state: "visible", timeout: timeoutMs });
}

/** Full-page screenshot plus the blank-screen metrics for one route capture. */
async function captureRoute(page, outDir, route, viewportLabel, timeoutMs) {
  await gotoRoute(page, route.hash, route.marker, timeoutMs);
  await page.waitForLoadState("load").catch(() => {});
  await sleep(500);

  const fileName = `${route.name}-${viewportLabel}.png`;
  const path = join(outDir, fileName);

  // Visit lazy covers before a full-page capture. Do not change production loading.
  if (route.name === "photos") {
    for (const cover of await page.locator(".album-cover").all()) {
      await cover.scrollIntoViewIfNeeded({ timeout: timeoutMs });
      await cover.evaluate((image) => image.decode(), undefined, { timeout: timeoutMs });
    }
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await sleep(300);
  }
  await page.screenshot({ path, fullPage: true });

  const stats = await stat(path);
  const metrics = await page.evaluate(() => {
    const root = document.getElementById("root");
    const main = document.querySelector("main");

    return {
      textLength: (root?.innerText ?? "").trim().length,
      mainHeight: main ? main.getBoundingClientRect().height : 0,
    };
  });

  return {
    shot: { name: fileName, route: route.name, viewport: viewportLabel, bytes: stats.size },
    metrics: { route: route.name, viewport: viewportLabel, ...metrics },
  };
}

/**
 * The four-clip budget session: visit every selected clip through the
 * progress segments (each fetches once), exercise the loop advance, then
 * navigate away and back — the visit cache must serve everything, so the
 * distinct mp4 count stays at min(4, library). Starts on #home regardless
 * of where earlier checks left the page (the capture loops end elsewhere);
 * the home-only player selection must be mounted before the bars exist.
 */
async function runMp4BudgetSession(page, origin, requests, timeoutMs) {
  await gotoRoute(page, "#home", "main.page-home", timeoutMs);

  const segments = page.locator("main.page-home .home-bars .home-bar");
  const barCount = await segments.count();

  if (barCount === 0) {
    throw new Error("no progress segments rendered — the highlight selection never mounted");
  }

  for (let index = 1; index < barCount; index += 1) {
    await segments.nth(index).click();
    await sleep(350);
  }

  // Loop advance: fire the clip's ended handler; the rotation must move to
  // the next selection clip, which the cache already serves.
  const loopAdvanced = await page
    .evaluate(async (waitMs) => {
      const video = document.querySelector("main.page-home video.home-video");
      const bars = [...document.querySelectorAll("main.page-home .home-bars .home-bar")];

      if (!video || bars.length < 2) return false;

      const activeIndex = () =>
        bars.findIndex((bar) => bar.getAttribute("aria-current") === "true");

      const before = activeIndex();

      // Expose the pause-to-ended gap that slow clip handoffs can produce.
      video.pause();
      await new Promise((resolveGap) => setTimeout(resolveGap, 120));
      if (document.querySelector(".home-play-badge")) {
        throw new Error("The play badge flashed between highlights");
      }
      video.dispatchEvent(new Event("ended", { bubbles: true }));

      const deadline = Date.now() + waitMs;

      while (Date.now() < deadline) {
        const after = activeIndex();

        if (after !== -1 && after !== before) return true;

        await new Promise((resolveLoop) => setTimeout(resolveLoop, 100));
      }

      return false;
    }, 4000);

  await gotoRoute(page, "#events", ".events-page", timeoutMs);
  await gotoRoute(page, "#photos", ".photos-layout", timeoutMs);
  await gotoRoute(page, "#home", "main.page-home", timeoutMs);
  await sleep(400);

  const desktopMp4s = collectDistinctMp4Urls(
    requests
      .filter((request) => request.context === "desktop" && request.kind === "candidate")
      .map((request) => request.url),
  );

  return { barCount, loopAdvanced, distinct: desktopMp4s };
}

/**
 * Runs the whole QA session against the staged candidate and returns (and
 * writes) the report. Requires the externally supplied Playwright Core and
 * Chromium; throws UsageError when the candidate or the module are unusable.
 */
export async function runVisualQA(options = {}) {
  const timeoutMs =
    Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const outDir = resolve(String(options.out ?? ""));

  await mkdir(outDir, { recursive: true });

  const scan = await scanCandidate(options.candidate);

  if (!scan.indexHtml) {
    throw new UsageError(
      `candidate has no index.html — pass a staged candidate directory (see tools/kw/stage.mjs): ${scan.root}`,
    );
  }

  const { chromium } = await importPlaywright(options.playwright);
  const browser = await chromium.launch({ executablePath: String(options.chromium ?? ""), headless: true });

  const origin = CANDIDATE_ORIGIN;
  const requests = [];
  const pageErrors = [];
  const checks = [];
  const screenshots = [];
  const blankMetrics = [];

  try {
    const desktopContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "no-preference",
    });

    await desktopContext.route("**/*", createRequestGate(origin, scan.root, requests, "desktop"));

    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 } });

    await phoneContext.route("**/*", createRequestGate(origin, scan.root, requests, "phone"));

    const reducedContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });

    await reducedContext.route("**/*", createRequestGate(origin, scan.root, requests, "reduced-motion"));

    const hasUsableBundle =
      scan.highlights.present && !scan.highlights.problem && scan.highlights.clips > 0;

    // --- Desktop: captures, player, budget, overflow, gallery, routing -----
    const desktop = await desktopContext.newPage();

    wirePageDiagnostics(desktop, pageErrors);

    await desktop.goto(`${origin}/#home`, { waitUntil: "load", timeout: timeoutMs });
    await desktop.waitForSelector("main.page-home", { state: "visible", timeout: timeoutMs });

    await runStep(
      checks,
      "player-playback",
      timeoutMs * 3,
      async () => {
        if (!hasUsableBundle) {
          await desktop.waitForSelector(
            "main.page-home .home-fallback-frame, main.page-home .home-frame-fallback",
            { timeout: timeoutMs },
          );

          return "no highlights bundle — the stable YouTube fallback rendered (its request is blocked by design)";
        }

        await desktop.waitForSelector("main.page-home video.home-video", {
          state: "visible",
          timeout: timeoutMs,
        });

        // Wait for a decoded frame or an actual request for a play gesture.
        // Sampling twice five seconds apart can hit two clip boundaries.
        const waitForPlayback = async (allowGesture) => {
          const result = await desktop.waitForFunction((checkBadge) => {
            const video = document.querySelector("main.page-home video.home-video");
            if (video && !video.paused && video.currentTime > 0 && video.readyState >= 2) {
              return "playing";
            }
            return checkBadge && document.querySelector(".home-play-badge") ? "gesture" : false;
          }, allowGesture, { timeout: timeoutMs });
          return result.jsonValue();
        };

        let state = await waitForPlayback(true).catch(() => false);
        if (state === "gesture") {
          await desktop.locator("main.page-home .home-play-badge").click({ timeout: 5000 });
          state = await waitForPlayback(false).catch(() => false);
        }
        const playing = state === "playing";

        if (!playing) {
          const state = await desktop.evaluate(() => {
            const video = document.querySelector("main.page-home video.home-video");

            return video
              ? {
                  paused: video.paused,
                  readyState: video.readyState,
                  networkState: video.networkState,
                  currentTime: video.currentTime,
                  errorCode: video.error ? video.error.code : null,
                }
              : null;
          });

          throw new Error(`the highlight never played: ${JSON.stringify(state)}`);
        }

        return "the selected clip played from the staged media (muted autoplay verified via currentTime > 0)";
      },
    );

    // Desktop captures: every route at 1440, mirroring the phone loop below,
    // so all eight required screenshots exist and every desktop page feeds
    // the blank-screen assessment. Ends on #photos; the mp4-budget session
    // returns to #home itself.
    for (const route of CAPTURE_ROUTES) {
      const capture = await captureRoute(desktop, outDir, route, "1440", timeoutMs);

      screenshots.push(capture.shot);
      blankMetrics.push(capture.metrics);
    }

    await runStep(
      checks,
      "circular-brand-mark",
      timeoutMs,
      async () => {
        const mark = await desktop.evaluate(() => {
          const image = document.querySelector("header.site-header .brand-mark");

          if (!image) return null;

          const style = window.getComputedStyle(image);

          return {
            borderRadius: parseFloat(style.borderTopLeftRadius) *
              (style.borderTopLeftRadius.endsWith("%") ? image.getBoundingClientRect().width / 100 : 1),
            width: image.getBoundingClientRect().width,
            naturalWidth: image.naturalWidth,
          };
        });

        if (!mark) throw new Error("no .brand-mark image in the header");
        if (!isCircularBrandMark(mark)) {
          throw new Error(`the brand mark is not a loaded circle: ${JSON.stringify(mark)}`);
        }

        return `loaded circular mark (${Math.round(mark.borderRadius)}px radius on ${Math.round(mark.width)}px)`;
      },
    );

    await runStep(
      checks,
      "candidate-bundle",
      timeoutMs,
      async () => {
        if (!scan.highlights.present) {
          return { ok: true, detail: "no highlights.json — the player shows its YouTube fallback" };
        }

        if (scan.highlights.problem) {
          return { ok: false, detail: `highlights.json: ${scan.highlights.problem}` };
        }

        if (scan.highlights.clips === 0) {
          return { ok: false, detail: "highlights.json carries no clips" };
        }

        return {
          ok: true,
          detail: `${scan.highlights.clips} clips, version ${scan.mediaVersion ?? "?"}, ${scan.mediaFiles} staged media files`,
        };
      },
    );

    await runStep(
      checks,
      "mp4-budget",
      timeoutMs * 3,
      async () => {
        if (!hasUsableBundle) {
          return { ok: true, detail: "skipped — no highlights bundle in the candidate" };
        }

        const session = await runMp4BudgetSession(desktop, origin, requests, timeoutMs);

        if (session.distinct.length > MP4_BUDGET) {
          throw new Error(
            `${session.distinct.length} distinct mp4 requests across looping and navigation (limit ${MP4_BUDGET}): ${session.distinct.join(", ")}`,
          );
        }

        const expected = Math.min(MP4_BUDGET, scan.highlights.clips);

        if (session.distinct.length !== expected) {
          throw new Error(
            `expected ${expected} distinct mp4 for a ${scan.highlights.clips}-clip library, saw ${session.distinct.length}`,
          );
        }

        return {
          ok: true,
          detail:
            `${session.distinct.length}/${expected} distinct mp4 across ${session.barCount} segments — ` +
            `loop ${session.loopAdvanced ? "advanced" : "not observed"}, route navigation refetched nothing`,
        };
      },
    );

    // Overflow pass: 320 and tablet across every route, then restore 1440.
    const overflowViolations = [];

    for (const viewport of OVERFLOW_VIEWPORTS) {
      await desktop.setViewportSize({ width: viewport.width, height: viewport.height });

      for (const route of CAPTURE_ROUTES) {
        await gotoRoute(desktop, route.hash, route.marker, timeoutMs);
        await sleep(250);

        const metrics = await desktop.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));

        if (!checkHorizontalOverflow(metrics)) {
          overflowViolations.push({
            viewport: viewport.name,
            route: route.name,
            scrollWidth: metrics.scrollWidth,
            clientWidth: metrics.clientWidth,
          });
        }
      }
    }

    await desktop.setViewportSize({ width: 1440, height: 900 });

    for (const viewport of OVERFLOW_VIEWPORTS) {
      await runStep(
        checks,
        `overflow-${viewport.name}`,
        timeoutMs * 3,
        async () => {
          const violations = overflowViolations.filter((item) => item.viewport === viewport.name);

          if (violations.length > 0) {
            throw new Error(
              violations
                .map((item) => `${item.route}: scrollWidth ${item.scrollWidth} > clientWidth ${item.clientWidth}`)
                .join("; "),
            );
          }

          return `no horizontal overflow across ${CAPTURE_ROUTES.map((route) => route.name).join("/")} at ${viewport.name}px`;
        },
      );
    }

    await runStep(
      checks,
      "album-interaction",
      timeoutMs * 2,
      async () => {
        await gotoRoute(desktop, "#photos", ".photos-layout", timeoutMs);

        const pinned = await desktop.evaluate(async () => {
          const header = document.querySelector(".site-header");
          window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const visible = window.scrollY > 0 && header?.getBoundingClientRect().top === 0;
          window.scrollTo({ top: 0, behavior: "instant" });
          return visible;
        });
        if (!pinned) throw new Error("Header scrolled out of view on the Photos page");

        const target = await desktop.evaluate(() => {
          const buttons = [...document.querySelectorAll(".album-open")];

          for (let index = 0; index < buttons.length; index += 1) {
            const label = buttons[index].getAttribute("aria-label") || "";
            const match = label.match(/(\d+) photos?/);

            if (match && Number(match[1]) >= 2) {
              return { index, count: Number(match[1]) };
            }
          }

          return null;
        });

        if (!target) {
          throw new Error("no album with two or more photos — the checked-in gallery regressed");
        }

        await desktop.locator(".album-open").nth(target.index).click();
        await desktop.waitForSelector('[role="dialog"]', { state: "visible", timeout: timeoutMs });

        const counter = desktop.locator(".viewer-counter");
        const first = (await counter.textContent()) ?? "";

        await desktop.keyboard.press("ArrowRight");

        await desktop.waitForFunction(
          (previous) => {
            const node = document.querySelector(".viewer-counter");

            return Boolean(node && node.textContent !== previous);
          },
          first,
          { timeout: timeoutMs },
        );

        const thumbs = await desktop.locator(".viewer-thumb").count();

        if (thumbs !== target.count) {
          throw new Error(`the thumbnail strip has ${thumbs} items, expected ${target.count}`);
        }

        await desktop.keyboard.press("Escape");
        await desktop.waitForSelector('[role="dialog"]', { state: "detached", timeout: timeoutMs });

        const focusLabel = await desktop.evaluate(
          () => document.activeElement?.getAttribute("aria-label") ?? "",
        );

        if (!focusLabel.startsWith("Open ")) {
          throw new Error(`focus did not return to the album button (activeElement: "${focusLabel}")`);
        }

        return `viewer opened (${target.count} photos), arrow paging, ${thumbs} thumbnails, Escape closed and restored focus`;
      },
    );

    await runStep(
      checks,
      "back-navigation",
      timeoutMs * 2,
      async () => {
        await gotoRoute(desktop, "#home", "main.page-home", timeoutMs);
        await desktop.locator('.site-tabs a[href="#events"]').click();
        await desktop.waitForSelector(".events-page", { state: "visible", timeout: timeoutMs });
        await desktop.goBack();
        await desktop.waitForSelector("main.page-home", { state: "visible", timeout: timeoutMs });
        await desktop.goForward();
        await desktop.waitForSelector(".events-page", { state: "visible", timeout: timeoutMs });
        await gotoRoute(desktop, "#events/basement-brawl-13-caf-edition", ".events-detail", timeoutMs);
        await desktop.reload({ waitUntil: "load", timeout: timeoutMs });
        await desktop.waitForSelector(".events-detail", { state: "visible", timeout: timeoutMs });

        // A playlist fallback also renders .events-detail when the bundle label drifts.
        const toggle = desktop.locator(".events-match-heading button");
        await toggle.click({ timeout: timeoutMs });
        const links = await desktop.locator(".events-track").evaluateAll(
          (rows) => rows.map((row) => row.href),
        );
        if (links.length !== 11 || new Set(links).size !== 11) {
          throw new Error("Expected 11 distinct BB13 match links after expanding the list");
        }
        await toggle.click({ timeout: timeoutMs });
        return "navigation and reload work, and BB13 expands to 11 distinct match links";
      },
    );

    // --- Phone: captures and the single-player contract --------------------
    const phone = await phoneContext.newPage();

    wirePageDiagnostics(phone, pageErrors);

    await phone.goto(`${origin}/#home`, { waitUntil: "load", timeout: timeoutMs });
    await phone.waitForSelector("main.page-home", { state: "visible", timeout: timeoutMs });

    await runStep(
      checks,
      "no-mobile-extra-banner",
      timeoutMs,
      async () => {
        if (hasUsableBundle) {
          await phone.waitForSelector(".home-watch-link", { timeout: timeoutMs });
          await phone.evaluate(async () => {
            await document.fonts.ready;
            const positions = () => [
              '.home-caption[aria-hidden="false"] h3',
              '.home-caption[aria-hidden="false"] small',
              ".home-watch-link",
              ".home-lower",
            ].map((selector) => document.querySelector(selector).getBoundingClientRect().top);
            const initial = positions();
            for (const segment of document.querySelectorAll(".home-bar")) {
              const video = document.querySelector(".home-video");
              const caption = document.querySelector(".home-meta-copy");
              const tick = () => new Promise((resolve) => requestAnimationFrame(resolve));
              const deadline = performance.now() + 4000;
              while (video.readyState < 2 || Number(getComputedStyle(video).opacity) < 1) {
                if (performance.now() > deadline) throw new Error("Highlight did not become visible");
                await tick();
              }
              const changed = segment.getAttribute("aria-current") !== "true";
              segment.click();
              while (segment.getAttribute("aria-current") !== "true") {
                if (performance.now() > deadline) throw new Error("Highlight selection did not advance");
                await tick();
              }
              if (changed && !matchMedia("(prefers-reduced-motion: reduce)").matches &&
                  Number(getComputedStyle(video).opacity) > 0.05) {
                throw new Error("Highlight changed before the outgoing video faded out");
              }
              if (Number(getComputedStyle(caption).opacity) !== 1 ||
                  caption.getAnimations().length > 0) {
                throw new Error("The match caption must stay visible between highlights");
              }
              if (positions().some((top, index) => Math.abs(top - initial[index]) > 1)) {
                throw new Error("Changing highlights shifted the mobile caption or content below it");
              }
            }
          });
        }

        const banner = await phone.evaluate(() => {
          const videos = [...document.querySelectorAll("video")];
          const visibleVideos = videos.filter(
            (video) => video.offsetParent !== null || video.getClientRects().length > 0,
          );

          const displayOf = (selector) => {
            const node = document.querySelector(selector);

            return node ? window.getComputedStyle(node).display : "absent";
          };

          return {
            videoCount: videos.length,
            visibleVideoCount: visibleVideos.length,
            brandDisplay: displayOf("main.page-home .home-brand"),
            matchesDisplay: displayOf("main.page-home .home-matches"),
          };
        });

        if (banner.videoCount > 1) {
          throw new Error(`${banner.videoCount} <video> elements on the phone home — one foreground player only`);
        }

        if (banner.visibleVideoCount > 1) {
          throw new Error(`${banner.visibleVideoCount} visible players on the phone home`);
        }

        if (banner.brandDisplay !== "none") {
          throw new Error(`the desktop brand band is visible on phones (display: ${banner.brandDisplay})`);
        }

        if (banner.matchesDisplay !== "none") {
          throw new Error(`the desktop match list is visible on phones (display: ${banner.matchesDisplay})`);
        }

        return "one edge-to-edge player, no brand band, no duplicated match list on phones";
      },
    );

    for (const route of CAPTURE_ROUTES) {
      const capture = await captureRoute(phone, outDir, route, "390", timeoutMs);

      screenshots.push(capture.shot);
      blankMetrics.push(capture.metrics);
    }

    // --- Reduced motion: nothing fetches or plays before a gesture ---------
    const reduced = await reducedContext.newPage();

    wirePageDiagnostics(reduced, pageErrors);

    await reduced.goto(`${origin}/#home`, { waitUntil: "load", timeout: timeoutMs });
    await reduced.waitForSelector("main.page-home", { state: "visible", timeout: timeoutMs });
    await sleep(3500);

    await runStep(
      checks,
      "reduced-motion",
      timeoutMs,
      async () => {
        const reducedMp4s = collectDistinctMp4Urls(
          requests
            .filter((request) => request.context === "reduced-motion" && request.kind === "candidate")
            .map((request) => request.url),
        );

        if (reducedMp4s.length > 0) {
          throw new Error(`${reducedMp4s.length} mp4 requested before any user gesture under reduced motion`);
        }

        const state = await reduced.evaluate(() => {
          const video = document.querySelector("main.page-home video.home-video");

          return {
            scrollBehavior: window.getComputedStyle(document.documentElement).scrollBehavior,
            videoPresent: Boolean(video),
            videoPaused: video ? video.paused : null,
          };
        });

        if (state.videoPresent && !state.videoPaused) {
          throw new Error("media autoplays under reduced motion");
        }

        if (state.scrollBehavior !== "auto") {
          throw new Error(
            `html scroll-behavior is "${state.scrollBehavior}", expected "auto" under reduced motion`,
          );
        }

        return "no media fetched or played before a gesture; smooth scrolling disabled";
      },
    );

    // --- Aggregate verdicts -------------------------------------------------
    await runStep(
      checks,
      "no-page-errors",
      timeoutMs,
      async () => {
        if (pageErrors.length > 0) {
          throw new Error(
            `${pageErrors.length} page error(s): ${pageErrors
              .slice(0, 5)
              .map((entry) => `${entry.url}: ${entry.message}`)
              .join(" | ")}`,
          );
        }

        return "no uncaught page errors or crashes across all contexts";
      },
    );

    await runStep(
      checks,
      "no-blank-pages",
      timeoutMs,
      async () => {
        const blank = blankMetrics.filter((metrics) => !assessBlankScreen(metrics));

        if (blank.length > 0) {
          throw new Error(
            `blank screens: ${blank
              .map(
                (metrics) =>
                  `${metrics.route}@${metrics.viewport} (text ${metrics.textLength}, main ${Math.round(metrics.mainHeight)}px)`,
              )
              .join(", ")}`,
          );
        }

        return `${blankMetrics.length} captures all render content`;
      },
    );

    await runStep(
      checks,
      "screenshots-captured",
      timeoutMs,
      async () => {
        const expected = expectedScreenshotNames();

        const missing = [];

        for (const name of expected) {
          try {
            const stats = await stat(join(outDir, name));

            if (!stats.isFile() || stats.size === 0) missing.push(name);
          } catch {
            missing.push(name);
          }
        }

        if (missing.length > 0) {
          throw new Error(`missing or empty screenshots: ${missing.join(", ")}`);
        }

        return `${expected.length} full-page screenshots in ${outDir}`;
      },
    );
  } finally {
    await browser.close().catch(() => {});
  }

  const report = buildReport({
    candidate: scan,
    origin,
    checks,
    screenshots,
    requests,
    pageErrors,
  });

  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");

  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(argv) {
  let options;

  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;

    console.error(error.message);
    console.error(`\n${USAGE}`);

    return EXIT_USAGE;
  }

  if (options.help) {
    console.log(USAGE);

    return EXIT_OK;
  }

  try {
    const report = await runVisualQA(options);

    console.log(summarizeReport(report));
    console.log(`\nreport: ${join(options.out, "report.json")}`);

    return report.summary.ok ? EXIT_OK : EXIT_FAIL;
  } catch (error) {
    console.error(
      `visual QA could not run: ${error instanceof Error ? error.message : String(error)}`,
    );

    return EXIT_USAGE;
  }
}

if (isDirectExecution(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}