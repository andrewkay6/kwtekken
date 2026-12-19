# KW Photos: gallery component and thumbnail preparation

The Photos page is a responsive album grid (every album, newest first, cover +
count) backed by an accessible fullscreen viewer. Grid tiles and the viewer's
thumbnail strip use small prepared WebP variants; full-size images are only
ever fetched on demand. This document covers the component contract, the
incremental thumbnail helper, build integration and size accounting.

```text
src/gallery/Photos.tsx              default-exported component, optional id
src/gallery/photos.mjs              grouping/ordering/navigation logic (plain ESM)
src/gallery/photos.d.mts            types for the logic module
src/gallery/photos.css              album grid + viewer styles
tools/kw-photos/prepare-thumbnails.mjs   incremental thumbnail helper
tests/kw-w5.test.mjs                offline tests (node --test)
```

## The Photos component

`Photos({ id })` renders the whole page section (`id="photos"`, matching the
`#photos` route and the hero's "See photos" link). The optional `id` is the
deep-link album id from `#photos/<album-id>`: each album card carries the
album id as its element id, so the shell's existing scroll-to-id behaviour
lands on the right card and the component highlights it. Unknown ids simply
render every album — bad links never dead-end. Shell integration (replacing
the transitional inline section in `src/App.tsx`) lands with the w6 step; the
component is standalone until then.

Behaviour contract:

- **Albums, newest first.** Albums come from the existing `photoSections`
  metadata (`src/content/photos`), ordered by the metadata `order` field
  (0 = newest). Every album is kept, including one with no photos yet, which
  renders a "No photos yet" card instead of crashing.
- **Cover + count.** Each card shows the album's first photo as its cover,
  its title/description and a photo-count chip.
- **Lazy, bounded fetching.** Grid covers and viewer thumbnails use prepared
  thumbnails with `loading="lazy"`. The viewer mounts the full-size image for
  the current photo only, plus a single neighbour preload on each side; it
  never bulk-fetches the full-size library.
- **Missing thumbnails are not an error.** When the helper has not run (or a
  photo has no prepared variant), the tile falls back to the bundled
  full-size WebP — still lazy-loaded. The browser tolerates absent, empty and
  failed data throughout.
- **Reserved dimensions.** When `thumbnails.json` records dimensions (it
  does after the helper runs), covers and the viewer image carry real
  `width`/`height`/`aspect-ratio` hints so the layout does not shift. Without
  the manifest, covers reserve a 3/2 box and the viewer omits the hints.
- **Accessible viewer.** `role="dialog"` + `aria-modal`, focus moves to the
  close button on open and returns to the album button on close, Tab is
  trapped, Escape closes, ArrowLeft/ArrowRight page (wrap-around), Home/End
  jump, the counter is an `aria-live` region, captions (with optional credit)
  render under the image, and the thumbnail strip marks the active photo with
  `aria-current` and a red outline. Swipe left/right pages on touch devices.

## The thumbnail helper

```bash
node tools/kw-photos/prepare-thumbnails.mjs            # defaults
node tools/kw-photos/prepare-thumbnails.mjs --dry-run  # plan only, no writes
node tools/kw-photos/prepare-thumbnails.mjs --json     # machine-readable report
```

Options: `--content <dir>` (default `src/content/photos`), `--out <dir>`
(default: the content dir; thumbnails mirror the album folders), `--edge <px>`
(default 800, bounded 64–2048), `--warn-bytes <n>` (default 200000),
`--dry-run`, `--json`, `-h`.

Exit codes: `0` prepared (or nothing to do), `1` failed or no encoder, `2`
usage error.

### What it does

- Scans album folders (directories carrying a `metadata.ts`; the site only
  renders those). Symlinks, unsafe names, non-image files and previously
  generated `.thumb.webp` outputs are never treated as inputs.
- Derives one thumbnail per photo: `<album>/<name>.thumb.webp`, long edge
  bounded by `--edge`, aspect preserved. Sources already at or below the edge
  are copied byte-for-byte instead of re-encoded.
- Reads source dimensions from the WebP header itself (VP8X/VP8/VP8L — no
  image library, no dependencies). Non-WebP sources are encoded with an
  auto-sized resize and recorded with unknown dimensions.
- Records everything in `thumbnails.json` (content dir by default): per photo
  the source/content SHA-256, source and thumb byte counts, source and thumb
  dimensions, the edge used, and thumb SHA-256. Keys are sorted and the
  output is deterministic, so an all-skip run rewrites nothing.

### Content keys and incremental behaviour

Each manifest entry is keyed `"<album>/<file>"` and carries the SHA-256 of
the source file's content. On every run the helper re-hashes sources and
skips a photo only when the recorded entry matches the current content key,
the requested `--edge` and the thumbnail's real size. Changed photo, changed
edge, missing or replaced thumbnail → regenerate. A corrupt or unexpected
manifest is ignored with a warning and everything regenerates (fail-open with
a loud warning, never fatal). Failed photos are never recorded as fresh, so
the next run retries exactly the gaps.

### Encoders

Offline only: no network, no CDN, no npm dependencies. When something must be
generated the helper uses a locally installed encoder — `cwebp` (webp package)
first, then ImageMagick (`magick`, then `convert`). When none is installed it
fails with an actionable report (install hints, "nothing was modified") and
exit code 1; `--dry-run` still shows the full plan without an encoder, and
already-prepared photos are skipped without one. Sources at or below the edge
bound are copied and also need no encoder.

## Build integration

1. Run the helper from the repo root whenever photos are added or re-exported:
   `node tools/kw-photos/prepare-thumbnails.mjs`. It needs a local encoder
   only when something changed; an all-skip run is free.
2. Commit the regenerated `.thumb.webp` files and `thumbnails.json` together
   with the source photos. Thumbnails are derived display assets that ship
   with the site (the project serves photos from the repository itself), and
   committing them keeps `npm run build` and the Pages deploy free of any
   encoder requirement. The helper is incremental, so only genuinely changed
   photos produce new blobs.
3. `npm run build` then bundles everything same-origin: `Photos.tsx` globs the
   thumbnails and the dimension manifest at build time; nothing is fetched at
   runtime beyond the images the visitor actually sees. No CDN, no tokens, no
   host paths — consistent with the highlights contract.

The staging gate (`tools/kw/stage.mjs`, w2) already tracks gallery photo bytes
in its state file; prepared thumbnails ride along as dist assets, so that
growth tracking keeps covering them.

## Size accounting

- Per-thumbnail bound: long edge ≤ `--edge` (default 800 px, hard bounds
  64–2048). The helper warns per thumbnail above `--warn-bytes` (default
  200 kB) instead of failing — an oversized thumbnail usually means a noisy
  source or a too-low encode quality, not a hard budget breach.
- The report (text or `--json`) always includes: albums/photos counts,
  created/regenerated/skipped/failed, total source bytes → total thumbnail
  bytes with the saving, the manifest path, and the five largest thumbnails.
  The manifest itself is the durable accounting record: `thumbBytes` per
  photo plus `sourceBytes` for the saving ratio.
- Typical outcome on this archive: ~10 MiB of full-size WebP sources map to
  well under 1 MiB of thumbnails at the default edge, and the grid only ever
  downloads the thumbnail layer.

## Tests

`tests/kw-w5.test.mjs` runs offline with `node --test` and covers the real
logic, not source strings: newest-first ordering and ties, album summaries
(cover/count, empty albums), viewer list scoping, wrap-around navigation,
thumbnail naming/resolution and the missing-thumbnail fallback, WebP header
parsing (synthetic VP8X/VP8/VP8L plus a real-data regression over every
checked-in photo), the helper's scan/decide/create/regenerate/skip lifecycle
with an injected encoder stub, content-key staleness, corrupt-manifest
recovery, dry-run and no-encoder behaviour, byte accounting cross-checked
against disk, the CLI's exit codes with a fake `cwebp` on PATH, and structural
guards on the component (default export, optional id, no runtime fetch/env,
lazy loading, dialog semantics).