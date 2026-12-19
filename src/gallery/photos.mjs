// Gallery logic shared by the Photos component and the offline test suite.
// Plain ESM with no DOM or Node dependencies: ordering, grouping, viewer
// navigation and thumbnail resolution live here so they can be exercised
// without a build step (same pattern as src/shell/time.mjs).

/** Image extensions the site treats as gallery photos (matches the content globs). */
export const IMAGE_EXTENSIONS = Object.freeze([
  ".avif",
  ".webp",
  ".png",
  ".jpg",
  ".jpeg",
]);

/** True for file names that look like gallery photo assets. */
export function isImagePath(value) {
  if (typeof value !== "string" || value === "") return false;

  const lower = value.toLowerCase();

  return IMAGE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * Derived thumbnail name for a photo: the ".thumb" marker goes before the
 * extension ("dsc_0105.webp" -> "dsc_0105.thumb.webp"). Returns null when
 * there is no usable extension to attach the marker to.
 */
export function thumbnailFileName(file) {
  if (typeof file !== "string" || file === "") return null;

  const dot = file.lastIndexOf(".");

  if (dot <= 0 || dot === file.length - 1) return null;

  return `${file.slice(0, dot)}.thumb${file.slice(dot)}`;
}

/** Manifest/map key for a photo's thumbnail: "<album>/<thumb file name>". */
export function thumbKey(albumId, file) {
  if (typeof albumId !== "string" || albumId === "") return null;

  const thumb = thumbnailFileName(file);

  if (thumb === null) return null;

  return `${albumId}/${thumb}`;
}

function orderRank(section) {
  return typeof section.order === "number" && Number.isFinite(section.order)
    ? section.order
    : Number.MAX_SAFE_INTEGER;
}

/**
 * Albums newest-first. The metadata `order` field counts up from 0 for the
 * newest event, so ascending order is newest-first; albums with a missing or
 * invalid order sort last and ties keep their input order (Array#sort is
 * stable). Empty or invalid input yields [].
 */
export function newestFirst(sections) {
  if (!Array.isArray(sections)) return [];

  return sections
    .filter((section) => section && typeof section === "object")
    .slice()
    .sort((a, b) => orderRank(a) - orderRank(b));
}

/**
 * One entry per album, newest-first, keeping every album (even one with no
 * photos yet). `cover` is the album's first photo or null and `count` is the
 * photo count. Titles and descriptions degrade to safe strings so the grid
 * never crashes on incomplete metadata.
 */
export function buildAlbums(sections) {
  return newestFirst(sections).map((section) => {
    const photos = Array.isArray(section.photos) ? section.photos : [];

    return {
      id: typeof section.id === "string" ? section.id : "",
      title:
        typeof section.title === "string" && section.title !== ""
          ? section.title
          : "Untitled album",
      description: typeof section.description === "string" ? section.description : "",
      order: orderRank(section),
      count: photos.length,
      cover: photos.length > 0 ? photos[0] : null,
    };
  });
}

/**
 * Column spans for the album mosaic on a `columns`-wide grid. The lead card
 * spans `leadSpan` columns (the design's wide hero, clamped to the grid);
 * the final card is widened only when that exactly fills the last row, so
 * the mosaic never trades one trailing gap for another — 10 albums on 3
 * columns lay out as [2, 1, 1, 1, 1, 1, 1, 1, 1, 2] with no hole. A lone
 * album fills its row. Returns [] for empty or invalid input; the single
 * column phone layout collapses every span to 1 via the stylesheet.
 */
export function mosaicSpans(count, columns = 3, leadSpan = 2) {
  const cols = Number.isInteger(columns) && columns > 0 ? columns : 0;
  const total = Number.isInteger(count) && count > 0 ? count : 0;

  if (cols === 0 || total === 0) return [];

  const lead = Number.isInteger(leadSpan) && leadSpan >= 1 ? leadSpan : 2;
  const spans = new Array(total).fill(1);
  spans[0] = Math.min(lead, cols);

  const used = spans.reduce((sum, span) => sum + span, 0);
  const free = cols - (used % cols);
  const last = total - 1;

  if (free < cols && spans[last] + free <= cols) spans[last] += free;

  return spans;
}

/**
 * The flat, ordered photo list for the fullscreen viewer. A known album id
 * scopes navigation to that album; a null/empty id returns every album's
 * photos newest-first; an unknown id yields [] (the component only opens the
 * viewer for albums it rendered).
 */
export function albumPhotos(sections, albumId) {
  const ordered = newestFirst(sections);

  if (typeof albumId === "string" && albumId !== "") {
    const album = ordered.find((section) => section.id === albumId);

    return album && Array.isArray(album.photos) ? album.photos.slice() : [];
  }

  return ordered.flatMap((section) =>
    Array.isArray(section.photos) ? section.photos.slice() : [],
  );
}

/**
 * Wrap-around viewer navigation. Returns the next index in [0, count), or -1
 * when the list is empty or the inputs are invalid.
 */
export function stepViewerIndex(index, delta, count) {
  const total = Number.isInteger(count) ? count : 0;

  if (total <= 0) return -1;

  const start = Number.isInteger(index) ? index : 0;
  const step = Number.isInteger(delta) ? delta : 0;
  const base = ((start % total) + total) % total;

  return (base + ((step % total) + total)) % total;
}

/**
 * Resolve the responsive thumbnail URL for a photo, or null when no
 * thumbnail has been prepared for it. Callers fall back to the bundled
 * full-size WebP when this returns null; that is the missing-thumbnail
 * behaviour, not an error.
 */
export function resolveThumbSrc(thumbMap, albumId, file) {
  if (!thumbMap || typeof thumbMap !== "object") return null;

  const key = thumbKey(albumId, file);

  if (key === null) return null;

  const url = thumbMap[key];

  return typeof url === "string" && url !== "" ? url : null;
}

/** Display caption for the viewer: the caption, else the alt text, else "". */
export function photoCaption(photo) {
  if (!photo || typeof photo !== "object") return "";

  if (typeof photo.caption === "string" && photo.caption.trim() !== "") {
    return photo.caption;
  }

  if (typeof photo.alt === "string" && photo.alt.trim() !== "") return photo.alt;

  return "";
}