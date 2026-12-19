# KW integration and preflight runbook

This is the offline preflight runbook for the integrated site (Home, Events
and Photos routes wired through `src/App.tsx`, the highlights pipeline and
the Pages staging gate). It runs entirely on one machine with no network
access: no downloads, no deploy workflows, no GitHub workflow changes, no
credentials, no uploads. Promotion is always a separate, deliberate step.

## What runs where

| Step | Where | Why |
| --- | --- | --- |
| Scope check (`_sandbox_checks/kw_w6_check.py`) | isolated guest | proves the change stayed inside the allowed paths and the offline suite passes |
| Offline unit suite (`node --test`) | isolated guest | exercises the real page logic without a build step |
| Full suite + Vite build (`npm test`, `npm run build`) | complete checkout, outside the guest | the guest carries no Node packages by design; the pinned stack (React 19, TypeScript 5.7, Lenis, Vite 6) is installed only on the real checkout |
| Browser review and release check | outside the guest, before promotion | see the release gate below |

The guest environment is recorded in `dependency-report.json`: Python 3.13
with zero wheels and zero Debian packages installed, nothing installed on the
host. Node's built-in test runner (`node --test`) and the standard library
cover everything the guest runs; no additional native tools or services are
needed. The thumbnail helper (`tools/kw-photos/prepare-thumbnails.mjs`) only
needs a local encoder (`cwebp` or ImageMagick) when a photo actually changed;
an all-skip run and every dry run work without one.

## 1. Offline preflight on the guest

```bash
# Scope + offline suite (the owner check; hash-verified):
python3 -c "import hashlib, pathlib, subprocess, sys; check = pathlib.Path('_sandbox_checks/kw_w6_check.py'); assert hashlib.sha256(check.read_bytes()).hexdigest() == 'e9c74f7ca417d3a102b483196bf27b61c6ff6e908cee3225ceb84374bbe4ea3e', 'check hash mismatch'; raise SystemExit(subprocess.call([sys.executable, str(check)]))"

# The suite on its own, when iterating:
node --test
```

Expect: every changed file inside the allowed paths, `tests/kw-w6.test.mjs`
passing, and the whole offline suite green. The w6 tests cover the route
wiring, the gallery type reconciliation (runtime photo `id`/`src` preserved
through `buildAlbums`/`albumPhotos`), event-to-album and YouTube navigation
against the checked-in data, and the per-visit download budget on an 11-clip
library.

## 2. Full checkout: tests and build (mandatory release checks)

On the complete checkout (with `package.json` and the pinned lockfile), run
the full suite and the production build. Both are mandatory release checks:

```bash
npm ci
npm test          # node --test, the whole suite including repo guards
npm run build     # pinned build script; emits dist/
```

If either fails, stop: nothing is staged and nothing is promoted. The guest
cannot run these (no Node packages are installed there by design) — that is
exactly why the release check happens outside the guest.

## 3. Route and behaviour verification

Walk the integrated routes on the built site (or the staged candidate from
step 5). All hashes are same-origin and survive reload and back/forward:

- `#home` (and the legacy `#top`): highlights player, next-up panel, recent
  matches. With no prepared manifest present the player degrades to the
  stable existing YouTube playlist embed — verify that fallback by previewing
  a candidate without `highlights.json`.
- `#events` and `#events/<id>`: featured card, archive rows, detail pages.
  Deep links land on the section; unknown ids show "Event not found" with
  working recovery actions.
- `#photos` and `#photos/<album-id>`: album grid newest first (current data
  includes Basement Brawl 11, 12 and 13), fullscreen viewer with keyboard
  (Escape, arrows, Home/End, trapped Tab), captions and lazy thumbnails.
  Unknown album ids simply render every album.
- Event-to-album: an event detail with a verified `photoSection` renders the
  gallery; the home next-up panel links to the newest album.
- Event-to-YouTube: detail VOD links use the verified playlist id; clip
  cards link to `youtube.com/watch?v=<id>`.
- Single player: exactly one inline `<video>` exists on home (desktop and
  mobile share it) — there is never a desktop background stream and a phone
  reel playing simultaneously. On mobile the layout collapses to one
  edge-to-edge player; the poster panel and match list are hidden.
- Budget: at most four unique clip downloads (mp4 + poster each) per visit,
  even when looping the selection or switching tabs back; the remaining
  library clips are never prefetched. Check with DevTools network throttling:
  reload home, watch the request count, then loop and tab-switch and confirm
  no new media requests.
- Accessibility and motion: keyboard-only pass over header, tabs, player
  controls, album grid and viewer; `prefers-reduced-motion` disables smooth
  scroll/snap and automatic media; data-saver gets no autoplay.
- Responsive: 320px through large desktop (breakpoints at 600/700/900/1200px
  carry the layout; nothing overflows at 320px).

## 4. Media preparation

### Photos

Album metadata lives in `src/content/photos/<album>/metadata.ts` beside the
WebP sources. After adding or changing photos:

```bash
node tools/kw-photos/prepare-thumbnails.mjs           # incremental; all-skip runs are free
node tools/kw-photos/prepare-thumbnails.mjs --dry-run # plan only
```

Commit regenerated `.thumb.webp` files and `thumbnails.json` together with
the photos (they are display assets that ship with the site; the build then
needs no encoder).

### Highlights (the prepared media directory)

One current event per bundle. Prepare, outside git (binaries never enter
source history):

```text
<prepared>/
  checksums.json                 every other file -> lowercase SHA256
  highlights.json                the KW public interchange manifest
  omissions.json                 optional; the reason for every omitted match
  media/highlights/<version>/    clip assets, one immutable version directory
```

Curation policy (contract: `_sandbox_checks/kw-contract.md`):

- One clip per eligible individual match; never a full broadcast (duration
  must be `> 0` and `<= 15` seconds).
- Accept 11 distinct match clips for BB12 — there is no six-clip cap. The
  neon six are only a starting point; add every eligible match.
- Prioritise simple, active gameplay; target ~750 kB per clip; the 24 MiB
  library budget (posters included) is a hard fail at the gate.
- Never silently discard an eligible match for size: re-encode, or record the
  reason in `omissions.json`.
- Four is a display limit only — the site shows min(4, library) per visit;
  staging accepts any non-empty library (tests cover >6 and small libraries).
- `videoId` must be a verified public 11-character YouTube id; `startSeconds`
  is relative to the linked public match video, never the clean recording.
  No guessed mappings.

## 5. Validate prepared media and stage the local Pages artifact

From the repository root, with a clean `dist/` from step 2:

```bash
# Validate + stage. Exit codes: 0 staged, 1 validation failed,
# 2 usage error or budget hard stop. On any failure no candidate is
# produced and previous candidates are untouched.
node tools/kw/stage.mjs --media <prepared-dir> --dist dist --out <candidates-dir>

# Machine-readable report (budgets, top contributors, YouTube links):
node tools/kw/stage.mjs --media <prepared-dir> --dist dist --out <candidates-dir> --json
```

The candidate directory `<candidates-dir>/<version>-<timestamp>-<suffix>/`
is the local Pages artifact: a verbatim copy of `dist` (including `CNAME` and
`privacy/`) plus the hash-verified highlight assets and `highlights.json`.

Inspect the report before previewing: `clipCount`, the highlights total
against the 24 MiB budget, the per-clip warnings against the ~750 kB target,
the candidate total against the 400 MiB warn / 700 MiB hard-stop thresholds,
and the photo-growth line.

## 6. Preview the candidate locally

Serve the candidate same-origin from loopback (no install, no network):

```bash
python3 -m http.server 8080 --bind 127.0.0.1 --directory <candidates-dir>/<candidate>
# then open http://127.0.0.1:8080/
```

Re-run the step 3 checklist against the preview, including the highlights
player loading from `highlights.json`, the full-match watch links, the
four-clip download budget, keyboard, reduced motion and the 320px-to-desktop
range. Stop the server when done. The guest never uploads anything.

## 7. Release gate (outside the guest, before promotion)

A release is promoted only after a release check outside the guest:

1. `npm ci && npm test && npm run build` on the complete checkout — all green.
2. The staged candidate from step 5 passes the full step 3 browser review.
3. A second person (or a fresh session) re-runs steps 1–2 and agrees.

The first release targets BB13. The feed includes the full stream and 11 matches.
The 11 clips were matched to published videos by upload ID. Keep the BB12
playlist on its own archive entry. The BB13 bundle is staged separately from Git.

### Failure preservation and rollback

- A failed staging run writes nothing: previous candidates and the state file
  are untouched, and the live site keeps serving the previous successful
  deployment.
- Media lives outside git, so rollback is a re-upload of the previous
  candidate directory — never a git revert of binaries.
- No step in this runbook deploys, pushes, commits media, touches
  `.github/workflows/`, reads credentials or contacts a live service. Upload
  stays a separate, deliberate step performed by the owner.