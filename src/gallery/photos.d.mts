/** Structural photo shape the gallery logic needs; GalleryPhoto satisfies it. */
export interface PhotoLike {
  file: string;
  alt: string;
  caption?: string;
  credit?: string;
}

/** Structural album shape the gallery logic needs; GalleryPhotoSection satisfies it. */
export interface SectionLike {
  id: string;
  title: string;
  description?: string;
  order: number;
  photos: PhotoLike[];
}

export interface AlbumSummary<T extends PhotoLike = PhotoLike> {
  id: string;
  title: string;
  description: string;
  order: number;
  count: number;
  cover: T | null;
}

export declare const IMAGE_EXTENSIONS: readonly string[];

export declare function isImagePath(value: unknown): boolean;

export declare function thumbnailFileName(
  file: string | null | undefined,
): string | null;

export declare function thumbKey(
  albumId: string | null | undefined,
  file: string | null | undefined,
): string | null;

export declare function newestFirst<T extends SectionLike>(
  sections: readonly T[] | null | undefined,
): T[];

/**
 * Generic over the concrete section type so album summaries carry the
 * sections' own photo type (e.g. GalleryPhotoSection -> GalleryPhoto, which
 * includes the runtime `id` and `src`); the bare SectionLike projection used
 * to erase those fields and break property access (TS2339).
 */
export declare function buildAlbums<T extends SectionLike>(
  sections: readonly T[] | null | undefined,
): AlbumSummary<T["photos"][number]>[];

/** Generic over the concrete section type; returns the sections' photo type. */
export declare function albumPhotos<T extends SectionLike>(
  sections: readonly T[] | null | undefined,
  albumId?: string | null,
): T["photos"][number][];

export declare function stepViewerIndex(
  index: number,
  delta: number,
  count: number,
): number;

/**
 * Column spans for the responsive album mosaic: the lead card spans
 * `leadSpan` columns and the last card widens only when that exactly fills
 * the final row, so no trailing gap is left. [] for empty or invalid input.
 */
export declare function mosaicSpans(
  count: number | null | undefined,
  columns?: number,
  leadSpan?: number,
): number[];

export declare function resolveThumbSrc(
  thumbMap: Record<string, string> | null | undefined,
  albumId: string | null | undefined,
  file: string | null | undefined,
): string | null;

export declare function photoCaption(photo: PhotoLike | null | undefined): string;