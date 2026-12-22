import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { photoSections } from "../content/photos";
import {
  albumPhotos,
  buildAlbums,
  mosaicSpans,
  newestFirst,
  photoCaption,
  resolveThumbSrc,
  stepViewerIndex,
} from "./photos.mjs";
import "./photos.css";

type ThumbnailDimensions = { width: number; height: number };

type ThumbnailManifest = {
  version?: number;
  edge?: number;
  photos?: Record<
    string,
    | {
        thumbWidth?: number;
        thumbHeight?: number;
        width?: number;
        height?: number;
      }
    | undefined
  >;
};

// Prepared thumbnails (tools/kw-photos) are build-time assets; when the
// helper has not run the map is empty and every tile falls back to the
// bundled full-size WebP.
const thumbModules = import.meta.glob<string>("../content/photos/*/*.thumb.webp", {
  eager: true,
  import: "default",
  query: "?url",
});

const thumbMap: Record<string, string> = {};

for (const [modulePath, url] of Object.entries(thumbModules)) {
  if (typeof url !== "string" || url === "") continue;

  const parts = modulePath.split("/");
  const thumbFile = parts[parts.length - 1];
  const album = parts[parts.length - 2];

  if (album && thumbFile) thumbMap[`${album}/${thumbFile}`] = url;
}

// Dimension manifest written by the thumbnail helper; absent until it runs,
// in which case the viewer omits width/height hints.
const manifestModules = import.meta.glob("../content/photos/*.json", {
  eager: true,
});

const manifestEntry = Object.entries(manifestModules).find(([path]) =>
  path.endsWith("/thumbnails.json"),
);

const thumbnailManifest: ThumbnailManifest | null = (() => {
  if (!manifestEntry) return null;

  const value = manifestEntry[1] as { default?: ThumbnailManifest } | ThumbnailManifest;
  const candidate =
    (value as { default?: ThumbnailManifest }).default ?? (value as ThumbnailManifest);

  return candidate && typeof candidate === "object" ? candidate : null;
})();

function dimensionsFor(
  manifest: ThumbnailManifest | null,
  albumId: string | null | undefined,
  file: string | null | undefined,
): ThumbnailDimensions | null {
  if (!manifest || !albumId || !file) return null;

  const entry = manifest.photos?.[`${albumId}/${file}`];

  if (!entry) return null;

  const width = entry.thumbWidth ?? entry.width;
  const height = entry.thumbHeight ?? entry.height;

  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0
    ? { width, height }
    : null;
}

type ViewerState = { albumId: string; index: number };

const SWIPE_MIN_DISTANCE = 48;

/**
 * Event Photos page: a full-bleed album mosaic (newest first, the lead card
 * spanning two columns, title/count/chevron riding on each cover) backed by
 * a fullscreen viewer with keyboard, swipe, caption and thumbnail
 * navigation. The optional `id` is the deep-link album id from
 * #photos/<id>; unknown ids simply render every album.
 */
export default function Photos({ id = null }: { id?: string | null }) {
  const sections = useMemo(() => newestFirst(photoSections), []);
  const albums = useMemo(() => buildAlbums(sections), [sections]);
  const spans = useMemo(() => mosaicSpans(albums.length), [albums]);
  const photoTotal = useMemo(
    () => albums.reduce((total, album) => total + album.count, 0),
    [albums],
  );
  const [viewer, setViewer] = useState<ViewerState | null>(null);

  const viewerPhotos = useMemo(
    () => (viewer === null ? [] : albumPhotos(sections, viewer.albumId)),
    [sections, viewer],
  );

  const viewerPhotosRef = useRef(viewerPhotos);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    viewerPhotosRef.current = viewerPhotos;
  }, [viewerPhotos]);

  const openAlbum = useCallback((albumId: string, trigger: HTMLButtonElement | null) => {
    triggerRef.current = trigger;
    setViewer({ albumId, index: 0 });
  }, []);

  const closeViewer = useCallback(() => {
    setViewer(null);

    // Return focus to the album button that opened the viewer.
    const trigger = triggerRef.current;
    triggerRef.current = null;
    trigger?.focus();
  }, []);

  const stepViewer = useCallback((delta: number) => {
    setViewer((current) =>
      current === null
        ? current
        : {
            ...current,
            index: stepViewerIndex(current.index, delta, viewerPhotosRef.current.length),
          },
    );
  }, []);

  const jumpTo = useCallback((index: number) => {
    setViewer((current) => (current === null ? current : { ...current, index }));
  }, []);

  const viewerOpen = viewer !== null;

  // Keyboard contract: Escape closes, arrows page, Home/End jump, Tab is
  // trapped inside the dialog while it is open.
  useEffect(() => {
    if (!viewerOpen) return undefined;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeViewer();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        stepViewer(1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        stepViewer(-1);
      } else if (event.key === "Home") {
        event.preventDefault();
        jumpTo(0);
      } else if (event.key === "End") {
        event.preventDefault();
        jumpTo(Math.max(0, viewerPhotosRef.current.length - 1));
      } else if (event.key === "Tab") {
        const node = dialogRef.current;

        if (!node) return;

        const focusables = Array.from(
          node.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
          ),
        );

        if (focusables.length === 0) {
          event.preventDefault();
          node.focus();

          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || active === node || !node.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !node.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewerOpen, closeViewer, stepViewer, jumpTo]);

  // Focus the close button on open and lock background scrolling.
  useEffect(() => {
    if (!viewerOpen) return undefined;

    closeRef.current?.focus();

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [viewerOpen]);

  // Open the requested album and leave its card ready for focus on close.
  // The shell also scrolls to the element carrying the album id.
  useEffect(() => {
    if (!id) return;
    if (!albums.some((album) => album.id === id)) return;

    const card = document.getElementById(id);
    card?.scrollIntoView({ block: "start" });
    openAlbum(id, card?.querySelector("button") ?? null);
  }, [id, albums, openAlbum]);

  // Preload only the immediate neighbours of the shown photo, and only while
  // the viewer is open; full-size images are never fetched eagerly in bulk.
  useEffect(() => {
    if (viewer === null || viewerPhotos.length < 2) return;

    const total = viewerPhotos.length;
    const neighbours = new Set([
      (viewer.index + 1) % total,
      (viewer.index - 1 + total) % total,
    ]);

    for (const index of neighbours) {
      const photo = viewerPhotos[index];

      if (photo) {
        const image = new Image();
        image.src = photo.src;
      }
    }
  }, [viewer, viewerPhotos]);

  const currentAlbum =
    viewer === null ? null : albums.find((album) => album.id === viewer.albumId) ?? null;

  const currentPhoto =
    viewer === null || viewerPhotos.length === 0
      ? null
      : viewerPhotos[Math.min(viewer.index, viewerPhotos.length - 1)];

  const currentDimensions =
    viewer === null || !currentPhoto
      ? null
      : dimensionsFor(thumbnailManifest, viewer.albumId, currentPhoto.file);

  const caption = currentPhoto ? photoCaption(currentPhoto) : "";

  return (
    <section
      aria-labelledby="photos-page-title"
      className="photos-layout"
      id="photos"
    >
      <div className="photos-heading">
        <h1 className="photos-title" id="photos-page-title">
          Event{" "}
          <span className="photos-title-accent">Photos</span>
        </h1>
        <p className="photos-totals">
          {`${albums.length} album${albums.length === 1 ? "" : "s"} · ${photoTotal} photo${
            photoTotal === 1 ? "" : "s"
          }`}
        </p>
      </div>

      {albums.length === 0 ? (
        <p className="photos-empty">
          No photo albums yet. Photos from upcoming locals will appear here.
        </p>
      ) : (
        <ul className="album-grid">
          {albums.map((album, index) => {
            const span = spans[index] ?? 1;
            const cover = album.cover;
            const coverSrc = cover
              ? resolveThumbSrc(thumbMap, album.id, cover.file) ?? cover.src
              : null;
            const cardClasses = ["album-card"];

            if (span > 1) cardClasses.push(`album-card--span-${span}`);
            if (id === album.id) cardClasses.push("album-card--targeted");

            return (
              <li className={cardClasses.join(" ")} id={album.id} key={album.id}>
                {album.count > 0 && cover && coverSrc !== null ? (
                  <button
                    aria-label={`Open ${album.title} album, ${album.count} photo${
                      album.count === 1 ? "" : "s"
                    }`}
                    className="album-open"
                    onClick={(event) => openAlbum(album.id, event.currentTarget)}
                    type="button"
                  >
                    <img
                      alt=""
                      className="album-cover"
                      decoding="async"
                      loading="lazy"
                      src={coverSrc}
                    />
                    <span className="album-overlay">
                      <span className="album-overlay-copy">
                        <h3 className="album-title">{album.title}</h3>
                        <span className="album-count">
                          {album.count} photo{album.count === 1 ? "" : "s"}
                        </span>
                      </span>
                      <svg
                        aria-hidden="true"
                        className="album-chevron"
                        viewBox="0 0 24 24"
                      >
                        <path
                          d="m9 5 7 7-7 7"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="2.2"
                        />
                      </svg>
                    </span>
                  </button>
                ) : (
                  <div className="album-empty">
                    <span className="album-overlay">
                      <span className="album-overlay-copy">
                        <h3 className="album-title">{album.title}</h3>
                        <span className="album-count">No photos yet</span>
                      </span>
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {viewer !== null && currentPhoto && currentAlbum && (
        <div
          aria-label={`${currentAlbum.title} photo viewer`}
          aria-modal="true"
          className="photo-viewer"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeViewer();
          }}
          ref={dialogRef}
          role="dialog"
          tabIndex={-1}
        >
          <header className="viewer-bar">
            <h2 className="viewer-title">{currentAlbum.title}</h2>
            <span aria-live="polite" className="viewer-counter">
              {viewer.index + 1} / {viewerPhotos.length}
            </span>
            <button
              aria-label="Close photo viewer"
              className="photo-viewer-close"
              onClick={closeViewer}
              ref={closeRef}
              type="button"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path
                  d="M6.75 6.75 17.25 17.25M17.25 6.75 6.75 17.25"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeWidth="2.4"
                />
              </svg>
            </button>
          </header>

          <div
            className="viewer-stage"
            onTouchEnd={(event) => {
              const start = touchStartRef.current;
              touchStartRef.current = null;

              if (start === null || event.changedTouches.length === 0) return;

              const touch = event.changedTouches[0];
              const dx = touch.clientX - start.x;
              const dy = touch.clientY - start.y;

              if (Math.abs(dx) >= SWIPE_MIN_DISTANCE && Math.abs(dx) > Math.abs(dy)) {
                stepViewer(dx < 0 ? 1 : -1);
              }
            }}
            onTouchStart={(event) => {
              touchStartRef.current =
                event.touches.length > 0
                  ? { x: event.touches[0].clientX, y: event.touches[0].clientY }
                  : null;
            }}
          >
            {viewerPhotos.length > 1 && (
              <button
                aria-label="Previous photo"
                className="viewer-nav viewer-nav--prev"
                onClick={() => stepViewer(-1)}
                type="button"
              >
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path
                    d="M14.5 5.5 8 12l6.5 6.5"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2.2"
                  />
                </svg>
              </button>
            )}

            <img
              alt={currentPhoto.alt}
              className="viewer-image"
              decoding="async"
              height={currentDimensions?.height}
              key={currentPhoto.id}
              src={currentPhoto.src}
              width={currentDimensions?.width}
            />

            {viewerPhotos.length > 1 && (
              <button
                aria-label="Next photo"
                className="viewer-nav viewer-nav--next"
                onClick={() => stepViewer(1)}
                type="button"
              >
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path
                    d="m9.5 5.5 6.5 6.5-6.5 6.5"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2.2"
                  />
                </svg>
              </button>
            )}
          </div>

          {(caption !== "" || currentPhoto.credit) && (
            <p className="viewer-caption">
              {caption !== "" ? caption : null}
              {currentPhoto.credit ? (
                <span className="viewer-credit">Photo: {currentPhoto.credit}</span>
              ) : null}
            </p>
          )}

          {viewerPhotos.length > 1 && (
            <footer aria-label="Photo thumbnails" className="viewer-thumbs">
              {viewerPhotos.map((photo, index) => (
                <button
                  aria-current={index === viewer.index ? "true" : undefined}
                  aria-label={`Show photo ${index + 1} of ${viewerPhotos.length}`}
                  className={
                    index === viewer.index
                      ? "viewer-thumb viewer-thumb--active"
                      : "viewer-thumb"
                  }
                  key={photo.id}
                  onClick={() => jumpTo(index)}
                  type="button"
                >
                  <img
                    alt=""
                    decoding="async"
                    loading="lazy"
                    src={
                      resolveThumbSrc(thumbMap, viewer.albumId, photo.file) ?? photo.src
                    }
                  />
                </button>
              ))}
            </footer>
          )}
        </div>
      )}
    </section>
  );
}