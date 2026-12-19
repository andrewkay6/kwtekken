export declare const DISPLAY_LIMIT: number;
export declare const MAX_CONSECUTIVE_SKIPS: number;
export declare const MAX_CLIP_SECONDS: number;

export interface HighlightPlayer {
  tag: string;
  character: string | null;
}

export interface HighlightClip {
  id: string;
  players: [HighlightPlayer, HighlightPlayer];
  round: string;
  videoId: string;
  startSeconds: number;
  durationSeconds: number;
  mp4: string;
  poster: string;
  bytes: number;
  version: string;
}

export interface HighlightsOmission {
  ref: string;
  reason: string;
}

export type HighlightsLoadReason = "network" | "parse" | "empty" | "invalid";

export interface HighlightsValidation {
  ok: boolean;
  reason: HighlightsLoadReason | null;
  event: { name: string } | null;
  clips: HighlightClip[];
  omissions: HighlightsOmission[];
  errors: string[];
}

export declare function validateHighlightsManifest(data: unknown): HighlightsValidation;

export declare function watchMatchUrl(videoId: unknown): string | null;

export interface SelectOptions {
  count?: number;
  rng?: () => number;
}

export declare function selectHighlights(clips: readonly HighlightClip[], options?: SelectOptions): HighlightClip[];
export declare function selectForVisit(clips: readonly HighlightClip[], options?: SelectOptions): HighlightClip[];
export declare function resetVisitSelection(): void;

export interface ClipRotation {
  readonly index: number;
  readonly count: number;
  readonly exhausted: boolean;
  playNext(): boolean;
  playPrevious(): boolean;
  jumpTo(index: number): boolean;
  markFailed(): void;
  markSucceeded(): void;
}

export declare function createClipRotation(
  count: number,
  options?: { maxSkips?: number },
): ClipRotation;

export interface ClipAssets {
  mp4Url: string;
  posterUrl: string;
}

export interface ClipCache {
  readonly size: number;
  has(key: string): boolean;
  get(clip: { mp4: string; poster: string }): Promise<ClipAssets>;
  dispose(): void;
}

export interface ClipCacheOptions {
  fetchImpl?: (input: string) => Promise<{ ok: boolean; status?: number; blob(): Promise<Blob> }>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  maxEntries?: number;
}

export declare function createClipCache(options?: ClipCacheOptions): ClipCache;
export declare function getClipCache(options?: ClipCacheOptions): ClipCache;
export declare function resetClipCache(): void;

export interface ManifestLoadOptions {
  fetchImpl?: (input: string) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;
  url?: string;
}

export declare function loadHighlightsManifest(
  options?: ManifestLoadOptions,
): Promise<HighlightsValidation>;
export declare function resetHighlightsManifest(): void;

export declare function canPlaySound(video: unknown): boolean;

export declare function shouldAutoPlayMedia(options?: {
  saveData?: boolean;
  reducedMotion?: boolean;
}): boolean;