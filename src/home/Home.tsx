// Home page — the December 18 KW Ringside layout. The hero is a full-bleed
// band: the stacked KW / TEKKEN brand and its actions sit over a dark still
// gameplay backdrop (desktop only, built from the selected clip's already
// fetched poster via --kw-backdrop — no separate request, never on a phone),
// fading to black across the left; the rotating highlights player stands 46px
// from the top in the wide column. Below, the next-up panel (the real
// upcoming event, or between events the newest album as a full-width cover
// card) and, on desktop only, the two most recent matches. The phone layout
// collapses to one edge-to-edge player flush below the tabs.
//
// The visual design lives in ./home.css, scoped under main.page-home so it
// overrides the legacy global rules by specificity. All playback logic lives
// in the plain-ESM modules (./highlights.mjs, ./eventPanel.mjs) so it stays
// covered by the offline node --test suite.
//
// Media policy: only the active clip is ever fetched (lazy, once per visit,
// reused from a bounded blob cache; no eager iframe, no background stream);
// data-saver and reduced-motion users get no automatic playback; the player
// pauses when the tab is hidden or the frame scrolls offscreen; previous and
// next stay reachable by keyboard arrows, swipe and the focus-revealed skip
// controls; a broken bundle degrades to the stable existing YouTube playlist
// embed.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  TouchEvent as ReactTouchEvent,
} from "react";
import { photoSections } from "../content/photos";
import { youtubePlaylistUrl } from "../events/events.mjs";
import { DISCORD_URL, TWITCH_URL, YOUTUBE_URL } from "../shell/links";
import { PHOTOS, routeHref } from "../shell/router.mjs";
import {
  canPlaySound,
  createClipRotation,
  getClipCache,
  loadHighlightsManifest,
  selectForVisit,
  shouldAutoPlayMedia,
  watchMatchUrl,
} from "./highlights.mjs";
import type { ClipAssets, ClipRotation, HighlightClip } from "./highlights.mjs";
import { describeNextUp } from "./eventPanel.mjs";
import "./home.css";

export type HomeEventInfo = {
  name: string;
  startAt: number | null;
  venueAddress?: string;
  city?: string;
  region?: string;
};

export type HomeProps = {
  event: HomeEventInfo;
  sourceUrl: string;
  playlistId: string;
  videoIds: string[];
};

type HighlightsState =
  | { phase: "loading" }
  | { phase: "ready"; clips: HighlightClip[]; selection: HighlightClip[]; eventName: string }
  | { phase: "fallback" };

// The hero backdrop rides a CSS custom property that home.css consumes
// inside its desktop media query; typing it explicitly keeps the style
// object fully checked without an assertion.
type HeroStyle = CSSProperties & { "--kw-backdrop"?: string };

const LAST_YOUTUBE_VIDEO_KEY = "kwtekken:lastYoutubeVideoId";

/** Horizontal travel (px) that counts as a swipe rather than a tap. */
const SWIPE_THRESHOLD_PX = 48;

function externalLinkProps() {
  return {
    "data-tooltip": "Opens in new tab",
    rel: "noreferrer",
    target: "_blank",
  };
}

// The stable existing playlist fallback: the same random pick (avoiding the
// previously shown video) and embed the home page has always used.
function selectFallbackYoutubeVideoId(videoIds: string[]): string | null {
  if (videoIds.length === 0) return null;

  let lastVideoId: string | null = null;

  try {
    lastVideoId = window.localStorage.getItem(LAST_YOUTUBE_VIDEO_KEY);
  } catch {
    lastVideoId = null;
  }

  const candidateVideos =
    videoIds.length > 1 ? videoIds.filter((videoId) => videoId !== lastVideoId) : videoIds;

  return candidateVideos[Math.floor(Math.random() * candidateVideos.length)];
}

function readAutoPlayAllowed(): boolean {
  if (typeof window === "undefined") return false;

  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean } }
  ).connection;
  const saveData = Boolean(connection && connection.saveData);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return shouldAutoPlayMedia({ saveData, reducedMotion });
}

function PlayIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M8 5.5v13a.7.7 0 0 0 1.07.6l10.2-6.5a.7.7 0 0 0 0-1.2L9.07 4.9A.7.7 0 0 0 8 5.5Z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M7 5h3.4v14H7zM13.6 5H17v14h-3.4z" fill="currentColor" />
    </svg>
  );
}

function PreviousIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M6 5h2.2v14H6zM19 6.2v11.6a.6.6 0 0 1-.94.5l-8.6-5.8a.6.6 0 0 1 0-1l8.6-5.8a.6.6 0 0 1 .94.5Z" fill="currentColor" />
    </svg>
  );
}

function NextIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M15.8 5H18v14h-2.2zM5 6.2v11.6a.6.6 0 0 0 .94.5l8.6-5.8a.6.6 0 0 0 0-1L5.94 5.7a.6.6 0 0 0-.94.5Z" fill="currentColor" />
    </svg>
  );
}

function SoundOnIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M4 9.2v5.6h3.4l4.6 3.8V5.4L7.4 9.2H4Z" fill="currentColor" />
      <path d="M15.5 8.7a4.7 4.7 0 0 1 0 6.6M17.9 6.3a8.1 8.1 0 0 1 0 11.4" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" />
    </svg>
  );
}

function SoundOffIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M4 9.2v5.6h3.4l4.6 3.8V5.4L7.4 9.2H4Z" fill="currentColor" />
      <path d="m15.6 9.4 4.8 5.2M20.4 9.4l-4.8 5.2" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M4.5 12h14M13 6.5l5.5 5.5L13 17.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="m9 5.5 6.5 6.5L9 18.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
    </svg>
  );
}

/** YouTube play glyph for the full-match link. */
function YouTubeGlyphIcon() {
  return (
    <svg aria-hidden="true" className="home-youtube-glyph" viewBox="0 0 24 24">
      <path d="M21.6 7.2a2.8 2.8 0 0 0-2-2C17.9 4.8 12 4.8 12 4.8s-5.9 0-7.6.4a2.8 2.8 0 0 0-2 2A29.4 29.4 0 0 0 2 12a29.4 29.4 0 0 0 .4 4.8 2.8 2.8 0 0 0 2 2c1.7.4 7.6.4 7.6.4s5.9 0 7.6-.4a2.8 2.8 0 0 0 2-2A29.4 29.4 0 0 0 22 12a29.4 29.4 0 0 0-.4-4.8Z" fill="currentColor" />
      <path d="m10 15.2 5.2-3.2L10 8.8v6.4Z" fill="var(--bg)" />
    </svg>
  );
}

// The player tags alone, separated by the italic red vs; the character is
// real manifest data kept for screen readers but hidden visually.
function ClipHeading({ clip }: { clip: HighlightClip }) {
  return (
    <h3>
      {clip.players.map((player, index) => (
        <Fragment key={`${index}-${player.tag}`}>
          {index > 0 && <i className="home-vs">vs</i>}
          {player.tag}
          {player.character ? <i className="sr-only">{` ${player.character}`}</i> : null}
        </Fragment>
      ))}
    </h3>
  );
}

export function Home({ event, sourceUrl, playlistId, videoIds }: HomeProps) {
  const [highlights, setHighlights] = useState<HighlightsState>({ phase: "loading" });
  const [activeIndex, setActiveIndex] = useState(0);
  const [assets, setAssets] = useState<ClipAssets | null>(null);
  const [backdropPoster, setBackdropPoster] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [soundAvailable, setSoundAvailable] = useState(false);
  const [wantsPlayback, setWantsPlayback] = useState(false);
  const [autoPlayAllowed] = useState(readAutoPlayAllowed);
  const [fallbackVideoId] = useState<string | null>(() => selectFallbackYoutubeVideoId(videoIds));

  const mediaRef = useRef<HTMLDivElement | null>(null);
  const switchingRef = useRef(false);
  const progressRef = useRef<HTMLSpanElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const rotationRef = useRef<ClipRotation | null>(null);
  const assetsForRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  const wantsPlaybackRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const autoPausedByRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    wantsPlaybackRef.current = wantsPlayback;
  }, [wantsPlayback]);

  // Persist the fallback pick so the next visit avoids repeating it
  // (existing playlist behaviour, kept for the fallback path).
  useEffect(() => {
    if (!fallbackVideoId) return;

    try {
      window.localStorage.setItem(LAST_YOUTUBE_VIDEO_KEY, fallbackVideoId);
    } catch {
      // Storage unavailable; the fallback still works without it.
    }
  }, [fallbackVideoId]);

  // Lazy manifest load: only when the player area mounts, memoized for the
  // visit, so navigation never refetches and the fallback stays stable.
  useEffect(() => {
    let alive = true;

    mountedRef.current = true;

    loadHighlightsManifest().then((result) => {
      if (!alive) return;

      if (result.ok) {
        const selection = selectForVisit(result.clips);

        rotationRef.current = createClipRotation(selection.length);
        setHighlights({
          phase: "ready",
          clips: result.clips,
          selection,
          eventName: result.event ? result.event.name : "",
        });
        setWantsPlayback(autoPlayAllowed);
      } else {
        setHighlights({ phase: "fallback" });
      }
    });

    return () => {
      alive = false;
      mountedRef.current = false;
    };
  }, [autoPlayAllowed]);

  const handleClipError = useCallback(() => {
    const rotation = rotationRef.current;

    if (!rotation) return;

    rotation.markFailed();

    if (rotation.exhausted) {
      // Bounded skipping gave up: fall back to the stable existing playlist.
      rotationRef.current = null;
      setHighlights({ phase: "fallback" });

      return;
    }

    assetsForRef.current = null;
    setAssets(null);
    setActiveIndex(rotation.index);
  }, []);

  // A video pauses at its natural end and while the source changes. Keep
  // the controls in playback mode across both events, even on a slow load.
  const requestPlayback = useCallback(async (video: HTMLVideoElement) => {
    const clipId = assetsForRef.current;
    try {
      await video.play();
    } catch {
      // Only a failed request for the current clip needs a play gesture.
      if (mountedRef.current && assetsForRef.current === clipId &&
          video.paused && !video.error && autoPausedByRef.current.size === 0) {
        setWantsPlayback(false);
      }
    }
  }, []);

  const ensureClipAssets = useCallback(
    async (clip: HighlightClip, play: boolean) => {
      const cache = getClipCache();

      assetsForRef.current = clip.id;

      try {
        const entry = await cache.get(clip);

        if (!mountedRef.current || assetsForRef.current !== clip.id) return;

        setAssets(entry);
        // The hero backdrop (desktop only) is the first selected poster that
        // loads — the very asset the player already fetched, so the still
        // gameplay backdrop costs no extra request and never appears on a
        // phone (home.css applies it inside the desktop media query only).
        setBackdropPoster((current) => current ?? entry.posterUrl);

        const video = videoRef.current;

        if (video) {
          video.dataset.clipId = clip.id;
          video.src = entry.mp4Url;
          video.load();

          if (play && wantsPlaybackRef.current) await requestPlayback(video);
        }
      } catch {
        if (!mountedRef.current || assetsForRef.current !== clip.id) return;

        handleClipError();
      }
    },
    [handleClipError, requestPlayback],
  );

  // Load the active clip's media whenever playback is wanted. Under
  // save-data / reduced motion this only runs after an explicit play press,
  // so nothing is downloaded before the user asks for it.
  useEffect(() => {
    if (highlights.phase !== "ready" || !wantsPlayback) return;

    const clip = highlights.selection[activeIndex];

    if (!clip) return;
    if (assetsForRef.current === clip.id && assets) return;

    void ensureClipAssets(clip, true);
  }, [highlights, activeIndex, wantsPlayback, assets, ensureClipAssets]);

  // Read the media clock so buffering, pause and seeking need no timer.
  const updateProgress = useCallback(() => {
    const fill = progressRef.current;
    const video = videoRef.current;
    if (!fill || !video || fill.dataset.clipId !== video.dataset.clipId) return;
    const ratio = video.duration > 0 ? video.currentTime / video.duration : 0;
    fill.style.transform = `scaleX(${Math.min(1, Math.max(0, ratio))})`;
  }, []);

  // Begin while the final frames are still moving. A skip uses the same
  // fade, but waits for it to finish before changing the caption or source.
  useEffect(() => {
    const video = videoRef.current;
    const media = mediaRef.current;
    if (!video || !media || !wantsPlayback) {
      if (media) delete media.dataset.fading;
      return;
    }

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    const checkEnd = () => {
      if (video.paused) return;
      if (!motion.matches) updateProgress();
      if (!motion.matches && video.duration - video.currentTime <= 0.18 &&
          video.duration > 0.5 && (rotationRef.current?.count ?? 0) > 1) {
        media.dataset.fading = "true";
        return;
      }
      frame = requestAnimationFrame(checkEnd);
    };
    const monitor = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(checkEnd);
    };
    video.addEventListener("playing", monitor);
    monitor();
    return () => {
      cancelAnimationFrame(frame);
      video.removeEventListener("playing", monitor);
    };
  }, [highlights.phase, wantsPlayback, updateProgress]);

  const switchClip = useCallback(async (index: number) => {
    const media = mediaRef.current;
    const video = videoRef.current;
    if (switchingRef.current) return;
    switchingRef.current = true;
    if (media && video && wantsPlaybackRef.current && video.readyState >= 2 &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      media.dataset.fading = "true";
      // Read the actual CSS transitions, including a fade already in flight.
      await Promise.allSettled(video.getAnimations().map((animation) => animation.finished));
    }
    switchingRef.current = false;
    if (!mountedRef.current) return;
    assetsForRef.current = null;
    setAssets(null);
    setActiveIndex(rotationRef.current?.index ?? index);
  }, []);

  const handleEnded = useCallback(() => {
    const rotation = rotationRef.current;

    if (!rotation || switchingRef.current) return;

    rotation.markSucceeded();

    if (rotation.playNext()) {
      void switchClip(rotation.index);

      return;
    }

    if (mediaRef.current) delete mediaRef.current.dataset.fading;
    // Only this clip is playable: restart it in place.
    const video = videoRef.current;

    if (video && assetsForRef.current) {
      video.currentTime = 0;
      void requestPlayback(video);
    }
  }, [requestPlayback, switchClip]);

  const goNext = useCallback(() => {
    const rotation = rotationRef.current;

    if (!rotation || !rotation.playNext()) return;

    void switchClip(rotation.index);
  }, [switchClip]);

  const goPrevious = useCallback(() => {
    const rotation = rotationRef.current;

    if (!rotation || !rotation.playPrevious()) return;

    void switchClip(rotation.index);
  }, [switchClip]);

  // The thin progress segments are interactive: each one jumps straight to
  // its clip (skipping failed ones is the rotation's job).
  const jumpToClip = useCallback((index: number) => {
    const rotation = rotationRef.current;

    if (!rotation) return;
    if (rotation.index === index && assetsForRef.current) return;
    if (!rotation.jumpTo(index)) return;

    void switchClip(rotation.index);
  }, [switchClip]);

  const togglePlay = useCallback(() => {
    if (highlights.phase !== "ready") return;

    const clip = highlights.selection[activeIndex];

    if (!clip) return;

    const video = videoRef.current;

    if (wantsPlayback) {
      setWantsPlayback(false);
      video?.pause();
      return;
    }

    setWantsPlayback(true);
    if (video && assetsForRef.current === clip.id && assets) {
      void requestPlayback(video);
    }
  }, [highlights, activeIndex, assets, wantsPlayback, requestPlayback]);

  // Previous/next stay reachable without on-screen chrome: arrow keys while
  // the player has focus, plus the swipe handlers below and the
  // focus-revealed skip controls.
  const handleFrameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const rotation = rotationRef.current;

      if (!rotation || rotation.count < 2) return;

      if (event.key === "ArrowRight") {
        event.preventDefault();
        goNext();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        goPrevious();
      }
    },
    [goNext, goPrevious],
  );

  const handleTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];

    touchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }, []);

  const handleTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;

      touchStartRef.current = null;

      if (!start) return;

      const rotation = rotationRef.current;

      if (!rotation || rotation.count < 2) return;

      const touch = event.changedTouches[0];

      if (!touch) return;

      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;

      // A clearly horizontal swipe: left for next, right for previous.
      if (Math.abs(dx) < SWIPE_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return;

      // A swipe selects another highlight without following the video link.
      if (event.cancelable) event.preventDefault();
      if (dx < 0) {
        goNext();
      } else {
        goPrevious();
      }
    },
    [goNext, goPrevious],
  );

  // Pause when the tab is hidden; resume when it returns unless the user
  // paused or the frame is offscreen.
  useEffect(() => {
    if (highlights.phase !== "ready") return;

    const resumeIfClear = () => {
      const video = videoRef.current;

      if (
        video &&
        autoPausedByRef.current.size === 0 &&
        wantsPlaybackRef.current &&
        video.paused &&
        assetsForRef.current
      ) {
        void requestPlayback(video);
      }
    };

    const onVisibilityChange = () => {
      const video = videoRef.current;

      if (!video) return;

      if (document.hidden) {
        if (!video.paused) {
          autoPausedByRef.current.add("hidden");
          video.pause();
        }
      } else {
        autoPausedByRef.current.delete("hidden");
        resumeIfClear();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      autoPausedByRef.current.clear();
    };
  }, [highlights.phase, requestPlayback]);

  // Pause when the player scrolls offscreen; resume when it returns.
  useEffect(() => {
    if (highlights.phase !== "ready") return;

    const frame = frameRef.current;

    if (!frame || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        const video = videoRef.current;

        if (!video || !entry) return;

        if (!entry.isIntersecting) {
          if (!video.paused) {
            autoPausedByRef.current.add("offscreen");
            video.pause();
          }
        } else {
          autoPausedByRef.current.delete("offscreen");

          if (
            autoPausedByRef.current.size === 0 &&
            wantsPlaybackRef.current &&
            video.paused &&
            assetsForRef.current
          ) {
            void requestPlayback(video);
          }
        }
      },
      { threshold: 0.1 },
    );

    observer.observe(frame);

    return () => observer.disconnect();
  }, [highlights.phase, requestPlayback]);

  const nextUp = useMemo(
    () =>
      describeNextUp({
        tournament: event,
        sourceUrl,
        albums: photoSections,
        nowMs: Date.now(),
      }),
    [event, sourceUrl],
  );

  // Between events the panel shows the newest album: its real cover (the
  // album's first photo) and real photo count come from the gallery data.
  const albumSection = useMemo(() => {
    if (nextUp.kind !== "album") return null;

    return photoSections.find((section) => section.id === nextUp.album.id) ?? null;
  }, [nextUp]);

  const albumCover = albumSection?.photos[0] ?? null;
  const albumCount = albumSection ? albumSection.photos.length : 0;
  const albumCountLabel =
    albumCount > 0 ? `${albumCount} ${albumCount === 1 ? "photo" : "photos"}` : "";

  // The full match listing behind "More matches": the verified VOD playlist
  // from the checked-in data, or nothing when it is not verifiable.
  const matchesListUrl = youtubePlaylistUrl(playlistId);
  // The published full stream is identified explicitly, independent of playlist order.
  const fullEventUrl = playlistId === "PLWwmMhvs6zlo" && videoIds.includes("Ppqz9ZtUbeE")
    ? "https://www.youtube.com/watch?v=Ppqz9ZtUbeE"
    : matchesListUrl ?? TWITCH_URL;

  const activeClip =
    highlights.phase === "ready" ? highlights.selection[activeIndex] ?? null : null;
  const watchUrl = activeClip ? watchMatchUrl(activeClip.videoId) : null;

  // The two most recent matches: the last entries of the validated library in
  // manifest (curated) order — never inferred from any playlist ordering.
  const recentMatches =
    highlights.phase === "ready" ? highlights.clips.slice(-2).reverse() : [];

  const fallbackEmbedSrc =
    fallbackVideoId && playlistId
      ? `https://www.youtube-nocookie.com/embed/${fallbackVideoId}?list=${playlistId}&rel=0&vq=hd1440&hd=1`
      : "";

  const heroStyle: HeroStyle | undefined = backdropPoster
    ? { "--kw-backdrop": `url("${backdropPoster}")` }
    : undefined;

  return (
    <>
      <section
        aria-label="KW Tekken highlights"
        className="home-hero"
        id="top"
        style={heroStyle}
      >
        <div className="home-brand">
          <h1 className="home-title">
            <span className="sr-only">KW Tekken</span>
            <svg aria-hidden="true" viewBox="0 0 376 230" fill="currentColor">
              <g className="home-title-kw" transform="translate(29 0) skewX(-8)">
                <path d="M0 0H21V41L40 0H64L41 43L68 105H44L28 66L21 80V105H0Z" />
                <path d="M56 0H78L84 62L96 0H113L125 62L131 0H153L136 105H116L104 44L93 105H73Z" />
              </g>
              <g className="home-title-tekken" transform="translate(3 125) skewX(-8)">
                <path d="M0 0H60V20H40V105H19V20H0Z" />
                <path d="M62 0H117V20H83V43H113V63H83V85H117V105H62Z" />
                <path d="M120 0H141V41L160 0H184L161 43L187 105H164L148 66L141 80V105H120Z" />
                <path d="M187 0H208V41L227 0H251L228 43L254 105H231L215 66L208 80V105H187Z" />
                <path d="M254 0H309V20H275V43H305V63H275V85H309V105H254Z" />
                <path d="M312 0H331L353 60V0H373V105H354L332 45V105H312Z" />
              </g>
            </svg>
          </h1>
          <div className="home-brand-actions">
            <a className="button primary home-watch-event" href={fullEventUrl} {...externalLinkProps()}>
              <PlayIcon />
              Watch full event
            </a>
            <a className="home-vods-link" href={YOUTUBE_URL} {...externalLinkProps()}>
              All VODs
              <ArrowIcon />
            </a>
          </div>
        </div>

        <div className="home-media" ref={mediaRef}>
          <div
            className="home-motion"
            onKeyDown={handleFrameKeyDown}
            onTouchEnd={handleTouchEnd}
            onTouchStart={handleTouchStart}
            ref={frameRef}
          >
            {highlights.phase === "ready" && activeClip && (
              <>
                <a
                  aria-label="Watch this match on YouTube (opens in a new tab)"
                  className="home-video-link"
                  href={watchUrl ?? undefined}
                  {...externalLinkProps()}
                >
                  <video
                    aria-label="KW Tekken highlight clip"
                    className="home-video"
                    muted={muted}
                    onTimeUpdate={updateProgress}
                    onSeeked={updateProgress}
                    onPause={updateProgress}
                    onEnded={handleEnded}
                    onError={handleClipError}
                    onPlaying={() => {
                      if (mediaRef.current && !switchingRef.current) {
                        delete mediaRef.current.dataset.fading;
                      }
                    }}
                    onLoadedMetadata={() => setSoundAvailable(canPlaySound(videoRef.current))}
                    onPlay={() => rotationRef.current?.markSucceeded()}
                    playsInline
                    poster={assets ? assets.posterUrl : undefined}
                    preload="none"
                    ref={videoRef}
                  />
                </a>

                {!wantsPlayback && (
                  <button
                    aria-label="Play highlight"
                    className="home-play-badge"
                    onClick={togglePlay}
                    type="button"
                  >
                    <PlayIcon />
                  </button>
                )}

                {/* Only the pause and the sound circles stay visible, in the
                    lower corners; previous/next live in the skip controls. */}
                <div className="home-controls">
                  <button
                    aria-label={wantsPlayback ? "Pause highlight" : "Play highlight"}
                    className="home-control"
                    onClick={togglePlay}
                    type="button"
                  >
                    {wantsPlayback ? <PauseIcon /> : <PlayIcon />}
                  </button>
                  {soundAvailable && (
                    <button
                      aria-label={muted ? "Unmute highlight" : "Mute highlight"}
                      className="home-control"
                      onClick={() => setMuted((current) => !current)}
                      type="button"
                    >
                      {muted ? <SoundOffIcon /> : <SoundOnIcon />}
                    </button>
                  )}
                </div>

                {highlights.selection.length > 1 && (
                  <>
                    <button
                      aria-label="Previous highlight"
                      className="home-control home-skip home-skip-prev"
                      onClick={goPrevious}
                      type="button"
                    >
                      <PreviousIcon />
                    </button>
                    <button
                      aria-label="Next highlight"
                      className="home-control home-skip home-skip-next"
                      onClick={goNext}
                      type="button"
                    >
                      <NextIcon />
                    </button>
                  </>
                )}

                {/* One thin interactive segment per selected clip — the
                    actual count, in selection order. */}
                <div aria-label="Highlight clips" className="home-bars" role="group">
                  {highlights.selection.map((clip, index) => (
                    <button
                      aria-current={index === activeIndex ? "true" : undefined}
                      aria-label={`Highlight ${index + 1} of ${highlights.selection.length}${
                        index === activeIndex ? ", current" : ""
                      }`}
                      className="home-bar"
                      data-past={index < activeIndex || undefined}
                      key={clip.id}
                      onClick={() => jumpToClip(index)}
                      type="button"
                    >
                      {index === activeIndex && (
                        <span aria-hidden="true" className="home-bar-fill" data-clip-id={clip.id} ref={progressRef} />
                      )}
                    </button>
                  ))}
                </div>
              </>
            )}

            {highlights.phase === "fallback" &&
              (fallbackEmbedSrc ? (
                <iframe
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                  allowFullScreen
                  className="home-fallback-frame"
                  key={fallbackVideoId}
                  src={fallbackEmbedSrc}
                  title="KW Tekken VOD"
                />
              ) : (
                <a
                  className="button secondary home-frame-fallback"
                  href={YOUTUBE_URL}
                  {...externalLinkProps()}
                >
                  VODs coming soon - watch on YouTube
                </a>
              ))}

            {highlights.phase === "loading" && (
              <p className="home-motion-note" role="status">
                Loading highlights…
              </p>
            )}
          </div>

          {highlights.phase === "ready" && activeClip && (
            <div className="home-meta">
              <div className="home-meta-copy">
                {highlights.selection.map((clip) => (
                  <div key={clip.id} className="home-caption" aria-hidden={clip !== activeClip}>
                    <ClipHeading clip={clip} />
                    <small>
                      {[highlights.eventName, clip.round].filter(Boolean).join(" · ")}
                    </small>
                  </div>
                ))}
              </div>
              {watchUrl && (
                <a className="home-watch-link" href={watchUrl} {...externalLinkProps()}>
                  <YouTubeGlyphIcon />
                  Watch full match
                  <ArrowIcon />
                </a>
              )}
            </div>
          )}
        </div>
      </section>

      <section aria-label="Next up" className="home-lower" id="events">
        <aside className="home-next">
          {nextUp.kind === "event" && (
            <>
              <h2>Next event</h2>
              <div className="home-date">
                <div className="home-date-box">
                  <span>{nextUp.date.month}</span>
                  <strong>{nextUp.date.day}</strong>
                </div>
                <div className="home-date-info">
                  <h3>{nextUp.name}</h3>
                  {nextUp.location && <small>{nextUp.location}</small>}
                  {(nextUp.date.weekday || nextUp.clock) && (
                    <small>
                      {[nextUp.date.weekday, nextUp.clock].filter(Boolean).join(" · ")}
                    </small>
                  )}
                </div>
              </div>
              {nextUp.registerUrl && (
                <a
                  className="button primary home-panel-action"
                  href={nextUp.registerUrl}
                  {...externalLinkProps()}
                >
                  Register on start.gg
                </a>
              )}
            </>
          )}

          {nextUp.kind === "album" && (
            <>
              <header className="home-album-header">
                <h2>Event photos</h2>
                <a className="home-all-albums" href={routeHref(PHOTOS)}>
                  All albums <ChevronIcon />
                </a>
              </header>
              {/* The newest album as a real full-width cover card —
                  gradient, title/count and chevron — not a text button. */}
              <a className="home-album-card" href={routeHref(PHOTOS, nextUp.album.id)}>
                {albumCover ? (
                  <img alt={albumCover.alt} loading="lazy" src={albumCover.src} />
                ) : null}
                <span className="home-album-label">
                  <span className="home-album-title">{nextUp.album.title}</span>
                  {albumCountLabel && (
                    <span className="home-album-count">{albumCountLabel}</span>
                  )}
                </span>
                <span className="home-album-chevron" aria-hidden="true">
                  <ChevronIcon />
                </span>
              </a>
            </>
          )}

          {nextUp.kind === "none" && (
            <>
              <h2>Next event</h2>
              <div className="home-date-info">
                <p className="home-next-note">
                  Announcements go up on Discord — join to stay in the loop.
                </p>
              </div>
              <a
                className="button primary home-panel-action"
                href={DISCORD_URL}
                {...externalLinkProps()}
              >
                Join Discord
              </a>
            </>
          )}
        </aside>

        {recentMatches.length > 0 && (
          <div className="home-matches">
            <header className="home-matches-header">
              <h2 className="home-matches-heading">More matches</h2>
              {matchesListUrl && (
                <a className="home-all-matches" href={matchesListUrl} {...externalLinkProps()}>
                  All {highlights.phase === "ready" ? highlights.clips.length : ""} matches
                  <ArrowIcon />
                </a>
              )}
            </header>
            <div className="home-match-grid">
              {recentMatches.map((clip) => {
                const url = watchMatchUrl(clip.videoId);
                const cardBody = (
                  <>
                    <figure className="home-match-figure">
                      <img alt="" loading="lazy" src={`/${clip.poster}`} />
                      <span className="home-match-play" aria-hidden="true">
                        <PlayIcon />
                      </span>
                    </figure>
                    {/* Players and round BELOW the thumb, never over it. */}
                    <div className="home-match-info">
                      <ClipHeading clip={clip} />
                      <small>{clip.round}</small>
                    </div>
                  </>
                );

                return url ? (
                  <a
                    className="home-match-card"
                    href={url}
                    key={clip.id}
                    {...externalLinkProps()}
                  >
                    {cardBody}
                  </a>
                ) : (
                  <div className="home-match-card" key={clip.id}>
                    {cardBody}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </>
  );
}