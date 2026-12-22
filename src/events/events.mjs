import { watchMatchUrl } from "../home/highlights.mjs";

// Pure data logic for the KW Tekken events page: the featured/upcoming card,
// the event archive rows and the event detail view. Framework-free, no node:
// builtins and no import.meta, so the offline test suite exercises exactly the
// code the browser bundle runs (same pattern as src/shell/router.mjs).
//
// The archive is a checked-in, validated local format (public/archive.json)
// holding verified links for older events. Nothing here ever invents ids,
// URLs, standings or registrations: fields are either present in a verified
// source or explicitly null.

export const ARCHIVE_VERSION = 1;

export const ARCHIVE_ENTRY_KEYS = [
  "id",
  "name",
  "date",
  "sourceUrl",
  "vodPlaylistId",
  "photoSection",
];

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLAYLIST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" ? value : "";
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** True for a real calendar day written as YYYY-MM-DD. */
export function isArchiveDate(value) {
  if (typeof value !== "string" || !ISO_DATE_PATTERN.test(value)) return false;

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * A display link is safe when it is a plain https URL with no query, hash or
 * userinfo — credentials must never ship inside archive data.
 */
export function isSafeHttpsUrl(value) {
  if (typeof value !== "string" || value === "" || value !== value.trim()) {
    return false;
  }
  if (value.includes("\\")) return false;

  let url;

  try {
    url = new URL(value);
  } catch {
    return false;
  }

  return (
    url.protocol === "https:" &&
    url.hostname !== "" &&
    !url.username &&
    !url.password &&
    url.search === "" &&
    url.hash === ""
  );
}

/** YouTube playlist ids vary in length; keep the character set strict. */
export function isSafePlaylistId(value) {
  return typeof value === "string" && PLAYLIST_ID_PATTERN.test(value);
}

/** Local archive/photo ids are plain lowercase slugs. */
export function isSafeLocalId(value) {
  return (
    typeof value === "string" &&
    value.length <= 80 &&
    LOCAL_ID_PATTERN.test(value)
  );
}

/** Structural check for one archive entry. Returns problem strings. */
export function validateArchiveEntry(entry, index = 0) {
  const at = `archive.entries[${index}]`;

  if (!isPlainObject(entry)) return [`${at} must be an object`];

  const problems = [];

  for (const key of Object.keys(entry)) {
    if (!ARCHIVE_ENTRY_KEYS.includes(key)) {
      problems.push(`unexpected key "${at}.${key}"`);
    }
  }

  if (!isSafeLocalId(entry.id)) {
    problems.push(`${at}.id must be a plain lowercase slug (a-z, 0-9, hyphens)`);
  }

  if (typeof entry.name !== "string" || entry.name.trim() === "") {
    problems.push(`${at}.name must be a non-empty string`);
  }

  if (!("date" in entry)) {
    problems.push(`${at}.date is required (use null for a date to be announced)`);
  } else if (entry.date !== null && !isArchiveDate(entry.date)) {
    problems.push(`${at}.date must be a YYYY-MM-DD string or null`);
  }

  if (
    entry.sourceUrl !== undefined &&
    entry.sourceUrl !== null &&
    !isSafeHttpsUrl(entry.sourceUrl)
  ) {
    problems.push(`${at}.sourceUrl must be a plain https URL or null`);
  }

  if (
    entry.vodPlaylistId !== undefined &&
    entry.vodPlaylistId !== null &&
    !isSafePlaylistId(entry.vodPlaylistId)
  ) {
    problems.push(`${at}.vodPlaylistId must be a YouTube playlist id or null`);
  }

  if (
    entry.photoSection !== undefined &&
    entry.photoSection !== null &&
    !isSafeLocalId(entry.photoSection)
  ) {
    problems.push(`${at}.photoSection must be a plain lowercase slug or null`);
  }

  return problems;
}

/** Structural check for the whole archive document. Returns problem strings. */
export function validateArchive(data) {
  if (!isPlainObject(data)) return ["archive.json is not an object"];

  const problems = [];

  for (const key of Object.keys(data)) {
    if (!["version", "entries"].includes(key)) {
      problems.push(`unexpected key "archive.${key}"`);
    }
  }

  if (data.version !== ARCHIVE_VERSION) {
    problems.push(`archive.version must be ${ARCHIVE_VERSION}`);
  }

  if (!Array.isArray(data.entries)) {
    problems.push("archive.entries must be an array");

    return problems;
  }

  const seen = new Set();

  data.entries.forEach((entry, index) => {
    problems.push(...validateArchiveEntry(entry, index));

    if (isPlainObject(entry) && typeof entry.id === "string") {
      if (seen.has(entry.id)) {
        problems.push(`archive.entries[${index}]: duplicate id "${entry.id}"`);
      }

      seen.add(entry.id);
    }
  });

  return problems;
}

/** Fills every archive key explicitly so stored entries are uniform. */
export function normalizeArchiveEntry(entry) {
  const source = isPlainObject(entry) ? entry : {};

  return {
    id: text(source.id),
    name: text(source.name),
    date: isArchiveDate(source.date) ? source.date : null,
    sourceUrl: isSafeHttpsUrl(source.sourceUrl) ? source.sourceUrl : null,
    vodPlaylistId: isSafePlaylistId(source.vodPlaylistId)
      ? source.vodPlaylistId
      : null,
    photoSection: isSafeLocalId(source.photoSection) ? source.photoSection : null,
  };
}

/** Defensive projection of the checked-in events.json display shape. */
export function projectFeed(feed) {
  const source = isPlainObject(feed) ? feed : {};
  const tournament = isPlainObject(source.tournament) ? source.tournament : {};
  const city = text(tournament.city);
  const region = text(tournament.region);

  return {
    sourceUrl: text(source.sourceUrl),
    generatedAt: text(source.generatedAt),
    name: text(tournament.name),
    slug: text(tournament.slug),
    startAt: finiteNumber(tournament.startAt),
    endAt: finiteNumber(tournament.endAt),
    venueAddress: text(tournament.venueAddress),
    city,
    region,
    embedDescription: text(tournament.embedDescription),
    embedImageUrl: text(tournament.embedImageUrl),
    venue:
      text(tournament.venueAddress).trim() ||
      [city, region].filter(Boolean).join(", "),
  };
}

/**
 * Stable local id for a tournament slug: "tournament/x" -> "x". Returns null
 * when the slug cannot yield a safe id — never guesses one.
 */
export function tournamentKey(slug) {
  if (typeof slug !== "string") return null;

  const key = slug.startsWith("tournament/") ? slug.slice("tournament/".length) : slug;

  return isSafeLocalId(key) ? key : null;
}

function torontoDateParts(timestampSeconds) {
  const value = finiteNumber(timestampSeconds);

  if (value === null) return null;

  const date = new Date(value * 1000);

  if (Number.isNaN(date.getTime())) return null;

  return date;
}

/** Toronto calendar day for a Unix timestamp, as YYYY-MM-DD, or null. */
export function torontoDateKey(timestampSeconds) {
  const date = torontoDateParts(timestampSeconds);

  if (!date) return null;

  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "America/Toronto",
  }).format(date);
}

/** Short Toronto date label for the featured card, e.g. "Thu, Dec 17, 2026". */
export function torontoDateLabel(timestampSeconds) {
  const date = torontoDateParts(timestampSeconds);

  if (!date) return "Date TBA";

  return new Intl.DateTimeFormat("en-CA", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/Toronto",
  }).format(date);
}

/** Row label for a stored ISO date, e.g. "Dec 17, 2026"; "TBA" when null. */
export function formatDayLabel(isoDate) {
  if (!isArchiveDate(isoDate)) return "TBA";

  const [year, month, day] = isoDate.split("-").map(Number);

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** Full label for the detail header, e.g. "Thursday, December 17, 2026". */
export function formatFullDateLabel(isoDate) {
  if (!isArchiveDate(isoDate)) return "Date TBA";

  const [year, month, day] = isoDate.split("-").map(Number);

  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * The archive entry the current feed justifies: only fields the feed itself
 * provides. A feed never assigns a VOD playlist or photo section (that would
 * be guessing which playlist belongs to which event), so the merge keeps any
 * verified values an operator recorded earlier.
 */
export function archiveEntryFromFeed(feed) {
  const projected = projectFeed(feed);
  const id = tournamentKey(projected.slug);

  if (id === null || projected.name === "") return null;

  return {
    id,
    name: projected.name,
    date: projected.startAt !== null ? torontoDateKey(projected.startAt) : null,
    sourceUrl: isSafeHttpsUrl(projected.sourceUrl) ? projected.sourceUrl : null,
  };
}

function definedFields(entry) {
  const result = {};

  for (const key of ARCHIVE_ENTRY_KEYS) {
    if (entry[key] !== undefined) result[key] = entry[key];
  }

  return result;
}

/**
 * Merges entry sources by id. Later sources win, but only for fields they
 * actually carry — a feed refresh therefore updates name/date/link without
 * wiping a verified VOD playlist or photo section recorded earlier. Duplicate
 * ids collapse; first-appearance position is kept.
 */
export function mergeArchiveEntries(sources) {
  const byId = new Map();
  const order = [];

  for (const list of sources) {
    if (!Array.isArray(list)) continue;

    for (const entry of list) {
      if (!isPlainObject(entry) || typeof entry.id !== "string") continue;

      const previous = byId.get(entry.id);

      if (previous) {
        byId.set(entry.id, { ...previous, ...definedFields(entry) });
      } else {
        byId.set(entry.id, { ...definedFields(entry) });
        order.push(entry.id);
      }
    }
  }

  return order.map((id) => byId.get(id));
}

/** Newest first; undated entries last; equal dates keep merge order. */
export function sortEntriesByDateDesc(entries) {
  return [...entries].sort((a, b) => {
    const left = a && typeof a.date === "string" ? a.date : null;
    const right = b && typeof b.date === "string" ? b.date : null;

    if (left === right) return 0;
    if (left === null) return 1;
    if (right === null) return -1;

    return left < right ? 1 : -1;
  });
}

/** Standard YouTube playlist URL for a validated id, else null. */
export function youtubePlaylistUrl(playlistId) {
  if (!isSafePlaylistId(playlistId)) return null;

  return `https://www.youtube.com/playlist?list=${playlistId}`;
}

/**
 * Archive entries a page may trust: invalid entries are dropped instead of
 * breaking the page (the merge tool is the gate that rejects bad files).
 */
export function validArchiveEntries(archive) {
  if (!isPlainObject(archive) || !Array.isArray(archive.entries)) return [];

  return archive.entries
    .filter((entry) => validateArchiveEntry(entry).length === 0)
    .map((entry) => normalizeArchiveEntry(entry));
}

// ---------------------------------------------------------------------------
// Highlights match list, group photo and title split (Events page fidelity)
// ---------------------------------------------------------------------------

/**
 * Comparison form for event names: lowercase, every run of non-alphanumerics
 * collapsed to a single space. "Basement Brawl #12" and "Basement Brawl 12"
 * normalize identically; anything else stays distinct. Matching is exact on
 * this form — never a fuzzy guess.
 */
export function normalizeEventName(value) {
  if (typeof value !== "string") return "";

  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * True only when the manifest's event provably is the given event: the
 * normalized names are equal, or (defensively) two non-empty ids are equal.
 * An absent or malformed manifest event never matches — clips of unknown
 * provenance are never shown for an event.
 */
export function highlightsMatchEvent(manifestEvent, event) {
  const manifestName = isPlainObject(manifestEvent)
    ? normalizeEventName(manifestEvent.name)
    : "";
  const manifestId =
    isPlainObject(manifestEvent) && typeof manifestEvent.id === "string"
      ? manifestEvent.id
      : "";
  const targetName = isPlainObject(event) ? normalizeEventName(event.name) : "";
  const targetId =
    isPlainObject(event) && typeof event.id === "string" ? event.id : "";

  if (manifestName !== "" && manifestName === targetName) return true;
  if (manifestId !== "" && manifestId === targetId) return true;

  return false;
}

/**
 * The match list for an event detail page: the validated clip library, but
 * only when the manifest provably belongs to this event.
 *
 * `manifest` is the shared validator's result ({ ok, event, clips }); only a
 * not-ok result, an empty library, a missing event label or a name mismatch
 * yields null, so the page falls back to the verified playlist and photos
 * instead of showing another event's matches. `featured` is the library's
 * first clip and `matches` the complete list in library order — the display
 * limit is a home-player concern, never a restriction of the full list.
 */
export function buildEventMatchList(detail, manifest) {
  if (
    !isPlainObject(detail) ||
    typeof detail.id !== "string" ||
    detail.id === ""
  ) {
    return null;
  }

  if (!isPlainObject(manifest) || manifest.ok !== true) return null;

  const rawClips = Array.isArray(manifest.clips) ? manifest.clips : [];
  const clips = rawClips.filter(
    (clip) =>
      isPlainObject(clip) &&
      typeof clip.id === "string" &&
      clip.id !== "" &&
      Array.isArray(clip.players),
  );

  if (clips.length === 0) return null;
  if (!highlightsMatchEvent(manifest.event, { id: detail.id, name: detail.name })) {
    return null;
  }

  return {
    eventName:
      isPlainObject(manifest.event) && typeof manifest.event.name === "string"
        ? manifest.event.name
        : "",
    featured: clips[0],
    matches: clips,
  };
}

/** Match links survive rotation of the homepage media bundle. Require
 * both the event key and the verified playlist, never just a similar title. */
export function archivedMatches(detail, recordings) {
  if (!detail?.vodPlaylistId || !isSafePlaylistId(detail.vodPlaylistId)) return null;
  const entry = recordings?.[detail.id];
  if (entry?.playlistId !== detail.vodPlaylistId || !Array.isArray(entry.matches)) return null;

  const matches = [];
  const seen = new Set();
  for (const row of entry.matches) {
    if (!watchMatchUrl(row?.videoId) || seen.has(row.videoId) ||
        !Array.isArray(row.players) || row.players.length !== 2 ||
        !row.players.every((tag) => text(tag).trim()) || !text(row.round).trim()) continue;

    seen.add(row.videoId);
    matches.push({
      id: row.videoId,
      videoId: row.videoId,
      round: row.round,
      players: row.players.map((tag) => ({ tag })),
    });
  }
  if (!matches.length) return null;
  return {
    eventName: detail.name,
    matches,
    featured: { ...matches[0], poster: `event-posters/${matches[0].videoId}.webp` },
    archived: true,
  };
}

/**
 * The real local group photo for the between-events state: the Basement
 * Brawl 10 album's group shot when available (first photo whose alt says
 * "group photo", else the album's first photo). Returns null when that album
 * is absent — the block then renders without a photo rather than borrowing
 * an unrelated picture.
 */
export function pickGroupPhoto(sections) {
  if (!Array.isArray(sections)) return null;

  const album = sections.find(
    (section) => isPlainObject(section) && section.id === "basement-brawl-10",
  );

  if (!album || !Array.isArray(album.photos)) return null;

  const photos = album.photos.filter(
    (photo) => isPlainObject(photo) && typeof photo.src === "string" && photo.src !== "",
  );

  const groupPhoto = photos.find(
    (photo) => typeof photo.alt === "string" && /group photo/i.test(photo.alt),
  );

  return groupPhoto ?? photos[0] ?? null;
}

/**
 * Splits an event name for the display title: the first number run (with its
 * optional "#") becomes the accent part. "Basement Brawl 12" and
 * "Basement Brawl #13 (CAFÉ EDITION)" keep their text intact; a name without
 * digits renders whole. Presentation only — the stored name never changes.
 */
export function splitEventTitle(name) {
  if (typeof name !== "string" || name === "") {
    return { before: "", number: "", after: "" };
  }

  const match = name.match(/#\d+|\d+/);

  if (!match || match.index === undefined) {
    return { before: name, number: "", after: "" };
  }

  return {
    before: name.slice(0, match.index),
    number: match[0],
    after: name.slice(match.index + match[0].length),
  };
}

/**
 * Builds everything the Events page renders in one deterministic pass.
 *
 * - `featured`/`featuredUpcoming` drive the top card: the registration action
 *   appears only while the tournament genuinely starts in the future.
 * - `rows` are the archive rows (date/name/chevron deep links). While an
 *   event is upcoming its id is excluded from rows — the card owns it; when
 *   it is past, a feed-derived entry keeps it visible even before the merge
 *   tool records it.
 * - `detail` resolves the selected id to a row, or null when unknown.
 */
export function buildEventModel({
  feed = null,
  archive = null,
  photoSectionIds = [],
  nowSeconds,
  selectedId = null,
} = {}) {
  const now =
    typeof nowSeconds === "number" && Number.isFinite(nowSeconds)
      ? nowSeconds
      : Math.floor(Date.now() / 1000);
  const knownPhotoSections = new Set(
    Array.isArray(photoSectionIds) ? photoSectionIds : [],
  );

  const archiveEntries = validArchiveEntries(archive);
  const feedEntry = archiveEntryFromFeed(feed);
  const projected = projectFeed(feed);

  const merged = mergeArchiveEntries(
    feedEntry ? [archiveEntries, [feedEntry]] : [archiveEntries],
  );

  const featuredUpcoming =
    projected.name !== "" &&
    projected.startAt !== null &&
    projected.startAt > now;

  const allRows = sortEntriesByDateDesc(merged).map((entry) => ({
    ...entry,
    dateLabel: formatDayLabel(entry.date),
    hasResults: isSafeHttpsUrl(entry.sourceUrl),
    hasVod: isSafePlaylistId(entry.vodPlaylistId),
    hasPhotos:
      entry.photoSection !== null && knownPhotoSections.has(entry.photoSection),
  }));

  // While an event is upcoming its id belongs to the featured card, not the
  // archive rows; the detail view can still resolve it.
  const rows =
    featuredUpcoming && feedEntry
      ? allRows.filter((row) => row.id !== feedEntry.id)
      : allRows;

  const featured =
    projected.name === ""
      ? null
      : {
          name: projected.name,
          dateLabel: torontoDateLabel(projected.startAt),
          startAt: projected.startAt,
          endAt: projected.endAt,
          venue: projected.venue,
          sourceUrl: isSafeHttpsUrl(projected.sourceUrl)
            ? projected.sourceUrl
            : null,
          imageUrl: isSafeHttpsUrl(projected.embedImageUrl)
            ? projected.embedImageUrl
            : null,
          description: projected.embedDescription,
        };

  const selected =
    typeof selectedId === "string" && selectedId !== "" ? selectedId : null;

  return {
    featured,
    featuredUpcoming,
    rows,
    detail: selected ? allRows.find((row) => row.id === selected) ?? null : null,
    selectedId: selected,
  };
}