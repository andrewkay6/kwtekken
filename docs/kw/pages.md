# KW Pages: staging highlights media and size checks

`tools/kw/stage.mjs` is the offline gate between a built site and a Pages
upload. It validates a prepared highlights library against a clean Vite `dist`
and assembles one complete, versioned Pages candidate. It never downloads
anything, never touches the deploy workflows, never commits media, and never
changes what is live: uploading stays a separate, deliberate step.

```bash
node tools/kw/stage.mjs --media <prepared-dir> --dist <dist-dir> --out <candidates-dir>
```

Exit codes: `0` staged, `1` validation failed, `2` usage error or budget hard
stop. On any failure no candidate is produced and previous candidates and the
state file are untouched.

## Inputs

### The prepared media directory

Everything the highlights release needs, in one directory that stays outside
git (binaries never enter source history):

```text
<prepared>/
  checksums.json                 maps every other relative file to its lowercase SHA256
  highlights.json                the KW highlights manifest (contract: _sandbox_checks/kw-contract.md)
  omissions.json                 optional; reasons for every omitted eligible match
  media/highlights/<version>/    the clip assets, one immutable directory per version
    game-1.mp4
    game-1.webp
    ...
```

- `checksums.json` must list every file except itself. An unlisted file is an
  orphan; a listed-but-absent file, a mismatched digest, an uppercase hex
  digest or a path with traversal/scheme/query/backslash fails closed.
- Only `checksums.json`, `highlights.json`, an optional `omissions.json` and
  `media/highlights/<version>/` may exist. Anything else (notes, private
  files, dotfiles) is rejected, so nothing unintended can ride along.
- Symlinks are rejected anywhere in the tree, as they are in `dist`.
- `highlights.json` must satisfy the public interchange contract: distinct
  clip ids and verified 11-character YouTube video ids, two nonblank player
  tags with optional character, finite `startSeconds >= 0`, `0 < duration <= 15`
  seconds, positive integer `bytes` equal to the real mp4 size, and
  site-relative `media/highlights/<version>/` paths with plain safe segments.
  `startSeconds` is relative to the linked public match video, never the clean
  recording. All clips must live under one version directory.
- Every listed asset is hash-verified against `checksums.json`. Two files with
  identical content (a duplicate original) fail, and so does two clips sharing
  one mp4 or poster: each match clip needs its own file.
- MP4 files must be real ISO-BMFF files (`ftyp` box at offset 4); posters must
  carry the magic bytes of their declared extension (`.webp`, `.png`, `.jpg`,
  `.jpeg`).
- `omissions.json`, when present, is an array of `{ match, reason, videoId? }`
  records with nonblank plain-text reasons. A video id listed as omitted while
  also present in the library is a contradiction and fails. It is a build
  record only and is not copied into the candidate.

### The clean Vite dist

A `dist` produced from the pinned source (see below). The stager requires
`index.html`, `CNAME` and `privacy/index.html`, so the custom domain and the
privacy page are preserved by construction — the candidate is a verbatim copy
of `dist` plus the verified highlights assets, and `checksums.json` itself is
build-only and never ships. Any path collision between `dist` and the staged
assets (including `highlights.json`) fails closed.

## Curation policy for the clip library

- One clip per eligible individual match. Never include a full broadcast.
- Accept up to 11 distinct match clips for BB12; there is no six-clip cap.
  The six "neon" clips are only a starting point, and more eligible matches
  should be added when they exist.
- Prioritise simple, active gameplay over spectacle when choosing excerpts.
- Target ~7 MB per clip. The stager warns when a clip is far above the
  target and fails closed above the hard library budget; it never silently
  discards eligible matches for size — re-encode or record an omission instead.
- Record the reason for every omission in `omissions.json` so the library's
  gaps are explainable.
- Four is a display limit only (the site shows min(4, library) per visit);
  staging accepts any non-empty library, from one clip to eleven or more.

## Budgets

| Budget | Limit | Behaviour |
| --- | --- | --- |
| Highlights library (mp4 + posters) | 96 MiB (contract) | hard fail |
| Per clip | ~7 MB target | warn above ~9 MB |
| Whole site candidate | 400 MiB | warn (`--warn-mib`) |
| Whole site candidate | 700 MiB | hard stop, refuses to emit (`--max-mib`) |

`--warn-mib` and `--max-mib` are configurable; `--max-mib` must be at least
`--warn-mib`. The report always includes total candidate bytes, the dist and
highlights breakdown, the five largest contributors, gallery photo bytes and
photo growth since the last successful staging (tracked in
`<out>/.kw-stage-state.json`; a corrupt state file is ignored with a warning,
never fatal).

## Getting a clean dist

Two supported sources; both must be verified before staging:

1. **Local pinned build** — check out the pinned commit or tag, then
   `npm ci && npm run build`, and stage the resulting `dist/`.
2. **Pinned external release bundle** — obtain the release archive recorded
   for the pinned version, verify its SHA-256 against the release record
   before extracting, extract into a fresh directory, and inspect the tree:
   it must contain `index.html`, `CNAME` and `privacy/`, with no symlinks.

Never stage an unverified draft, an ad-hoc download, or a working-tree copy
that was not built from the pinned source. The stager fails closed on missing
CNAME/privacy, symlinks and unexpected layout, but verification is the
operator's job before the tool runs.

## Outputs, atomicity and rollback

- Each successful run writes one versioned candidate directory under `--out`
  named `<version>-<UTC timestamp>-<suffix>`. Candidates are built in a temp
  directory and renamed into place, so a half-written candidate can never
  appear and a failed run leaves everything it found exactly as it was.
- Previous candidates are retained: the last successful candidate is the
  fallback. If a bad candidate was ever uploaded, redeploy the previous
  candidate directory — media lives outside git, so rollback is a re-upload,
  not a git revert. The live Pages site keeps serving the previous successful
  deployment until a new one is explicitly uploaded.

## Uploading to Pages (without committing binaries)

When a candidate is accepted, upload that directory as the Pages artifact —
for example `actions/upload-pages-artifact` with `path:` pointing at the
candidate, or an equivalent manual upload from a clean machine. The prepared
media directory and the candidates under `--out` are never committed; only the
site source stays in git. `CNAME` and `privacy/` ride along because they are
part of `dist`. No tokens, upload session URIs, host paths or CDN URLs appear
in the candidate: the site is served same-origin from GitHub Pages.

## Tests

`tests/kw-w2.test.mjs` exercises the stager offline with tiny synthetic
fixtures (hand-built `ftyp`/`RIFF` byte patterns, no media downloads): happy
paths, 11-clip and small libraries, checksum mismatches, orphans, traversal,
symlinks, collisions, duplicate originals, format and budget checks, hard
stop retention, photo growth and the CLI exit codes. Run with
`node --test tests/kw-w2.test.mjs`.
## Refreshing the 720p60 highlights

Use the TVH output directory for the same event as the existing prepared
library. Match folders must contain the reviewed `match.json` files. The
input library supplies the previously selected match-relative windows,
YouTube IDs and synchronized AAC tracks. This step requires Python 3,
FFmpeg with libx264 and WebP support, and ffprobe.

```bash
python3 tools/kw/encode-highlights.py \
  --master "$CLEAN_GAME" --matches "$TVH_OUTPUT" --library "$PREVIOUS_LIBRARY" \
  --version "$NEW_VERSION" --out "$NEW_LIBRARY"
node tools/kw/stage.mjs --media "$NEW_LIBRARY" --dist dist --out "$CANDIDATES"
```

Use a fresh output directory outside the repository on disk-backed storage.
The encoder holds one raw 720p clip at a time (about 712 MiB for nine seconds).
The master must be 1920×1080 at 60 fps. The centered 1440×810 crop matches
the BB13 site framing. Check the crop and master synchronization for each
new event. Use `--offset` in seconds if the clean master timeline differs
from TVH. A positive value selects a later frame.
For individual timing corrections, pass `--frame-offsets` with a JSON file
mapping clip IDs to signed integer frame offsets at 60 fps. This changes only
the video selection, preserving the public match offsets and AAC audio.
Verify the motion against
the reference clips before publishing. Preserve the previous media release
for rollback. Upload and verify the new archive before pushing its workflow pin.
