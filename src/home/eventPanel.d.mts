export interface EventDateParts {
  weekday: string;
  month: string;
  day: string;
}

export interface UpcomingEventPanel {
  kind: "event";
  name: string;
  location: string;
  startAt: number;
  date: EventDateParts;
  clock: string;
  registerUrl: string | null;
}

export interface AlbumPanel {
  kind: "album";
  album: { id: string; title: string; description: string };
}

export interface NonePanel {
  kind: "none";
}

export type NextUpPanel = UpcomingEventPanel | AlbumPanel | NonePanel;

export declare function isUpcomingStart(startAt: unknown, nowMs?: unknown): boolean;
export declare function formatEventDateParts(startAt: unknown): EventDateParts;
export declare function eventLocationText(tournament: unknown): string;
export declare function startggRegistrationUrl(sourceUrl: unknown): string | null;

export interface AlbumInput {
  id: string;
  title?: string;
  description?: string;
  order: number;
}

export declare function latestAlbum(albums: readonly AlbumInput[] | null | undefined): AlbumPanel["album"] | null;

export interface DescribeNextUpOptions {
  tournament?: unknown;
  sourceUrl?: unknown;
  albums?: readonly AlbumInput[] | null;
  nowMs?: number;
}

export declare function describeNextUp(options?: DescribeNextUpOptions): NextUpPanel;