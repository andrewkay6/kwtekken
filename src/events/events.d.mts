import type { HighlightClip, HighlightsValidation } from "../home/highlights.mjs";

/** A validated entry of the checked-in event archive (public/archive.json). */
export interface ArchiveEntry {
  id: string;
  name: string;
  date: string | null;
  sourceUrl: string | null;
  vodPlaylistId: string | null;
  photoSection: string | null;
}

/** The subset of the events feed an archive entry may derive from. */
export interface FeedArchiveEntry {
  id: string;
  name: string;
  date: string | null;
  sourceUrl: string | null;
}

export interface ProjectedFeed {
  sourceUrl: string;
  generatedAt: string;
  name: string;
  slug: string;
  startAt: number | null;
  endAt: number | null;
  venueAddress: string;
  city: string;
  region: string;
  embedDescription: string;
  embedImageUrl: string;
  venue: string;
}

export interface EventModelFeatured {
  name: string;
  dateLabel: string;
  startAt: number | null;
  endAt: number | null;
  venue: string;
  sourceUrl: string | null;
  imageUrl: string | null;
  description: string;
}

export interface EventModelRow extends ArchiveEntry {
  dateLabel: string;
  hasResults: boolean;
  hasVod: boolean;
  hasPhotos: boolean;
}

export interface EventModel {
  featured: EventModelFeatured | null;
  featuredUpcoming: boolean;
  rows: EventModelRow[];
  detail: EventModelRow | null;
  selectedId: string | null;
}

export interface EventModelInput {
  feed?: unknown;
  archive?: unknown;
  photoSectionIds?: readonly string[];
  nowSeconds?: number;
  selectedId?: string | null;
}

/** The complete, validated match library of one event's detail page. */
export type EventMatch = Pick<HighlightClip, "id" | "round" | "videoId"> & {
  players: { tag: string }[];
};

export declare function archivedMatches(detail: EventModelRow | null, recordings: unknown): EventMatchList | null;

export interface EventMatchList {
  archived?: boolean;
  eventName: string;
  featured: EventMatch & { poster: string };
  matches: EventMatch[];
}

/** A real local photo usable by the between-events block. */
export interface EventGroupPhoto {
  src: string;
  alt?: string;
}

/** An event name split for the display title's accent number. */
export interface EventTitleParts {
  before: string;
  number: string;
  after: string;
}

export declare const ARCHIVE_VERSION: 1;
export declare const ARCHIVE_ENTRY_KEYS: string[];

export declare function isArchiveDate(value: unknown): boolean;
export declare function isSafeHttpsUrl(value: unknown): boolean;
export declare function isSafePlaylistId(value: unknown): boolean;
export declare function isSafeLocalId(value: unknown): boolean;
export declare function validateArchiveEntry(
  entry: unknown,
  index?: number,
): string[];
export declare function validateArchive(data: unknown): string[];
export declare function normalizeArchiveEntry(entry: unknown): ArchiveEntry;
export declare function projectFeed(feed: unknown): ProjectedFeed;
export declare function tournamentKey(slug: unknown): string | null;
export declare function torontoDateKey(timestampSeconds: unknown): string | null;
export declare function torontoDateLabel(timestampSeconds: unknown): string;
export declare function formatDayLabel(isoDate: unknown): string;
export declare function formatFullDateLabel(isoDate: unknown): string;
export declare function archiveEntryFromFeed(feed: unknown): FeedArchiveEntry | null;
export declare function mergeArchiveEntries(
  sources: readonly (readonly Record<string, unknown> | null | undefined)[],
): ArchiveEntry[];
export declare function sortEntriesByDateDesc(
  entries: readonly ArchiveEntry[],
): ArchiveEntry[];
export declare function youtubePlaylistUrl(playlistId: unknown): string | null;
export declare function validArchiveEntries(archive: unknown): ArchiveEntry[];
export declare function buildEventModel(input?: EventModelInput): EventModel;
export declare function normalizeEventName(value: unknown): string;
export declare function highlightsMatchEvent(
  manifestEvent: unknown,
  event: unknown,
): boolean;
export declare function buildEventMatchList(
  detail: unknown,
  manifest: HighlightsValidation | null | undefined,
): EventMatchList | null;
export declare function pickGroupPhoto(sections: unknown): EventGroupPhoto | null;
export declare function splitEventTitle(name: unknown): EventTitleParts;