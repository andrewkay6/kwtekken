// "Next event" panel logic for the KW home page: decides between the real
// upcoming tournament (date, location, start.gg registration) and the latest
// photo album fallback. Plain ESM so the offline test suite can exercise the
// real logic with node --test. Times follow the site contract: 12-hour clock
// in Toronto (reusing the shared shell formatter).

import { formatClockTime } from "../shell/time.mjs";

/**
 * An event counts as upcoming only while its start is strictly in the
 * future; the moment the start time passes, the event has expired and the
 * panel falls back to the latest photo album.
 */
export function isUpcomingStart(startAt, nowMs) {
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();

  return (
    typeof startAt === "number" &&
    Number.isFinite(startAt) &&
    startAt * 1000 > now
  );
}

/**
 * Toronto-local calendar parts for the date chip (weekday, short month, day).
 * Event dates render in the event's own time zone, so a late-UTC start still
 * shows the correct local day across the DST switch.
 */
export function formatEventDateParts(startAt) {
  const empty = { weekday: "", month: "", day: "" };

  if (typeof startAt !== "number" || !Number.isFinite(startAt)) return empty;

  const date = new Date(startAt * 1000);

  if (Number.isNaN(date.getTime())) return empty;

  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      timeZone: "America/Toronto",
    }).formatToParts(date);

    const pick = (type) => {
      const part = parts.find((entry) => entry.type === type);

      return part && typeof part.value === "string" ? part.value : "";
    };

    return { weekday: pick("weekday"), month: pick("month"), day: pick("day") };
  } catch {
    return empty;
  }
}

/** Venue first, then "city, region"; empty when nothing usable is present. */
export function eventLocationText(tournament) {
  if (!tournament || typeof tournament !== "object") return "";

  const venue = tournament.venueAddress;

  if (typeof venue === "string" && venue.trim() !== "") return venue.trim();

  const city = typeof tournament.city === "string" ? tournament.city.trim() : "";
  const region = typeof tournament.region === "string" ? tournament.region.trim() : "";

  if (city && region) return `${city}, ${region}`;

  return city || region;
}

/**
 * Registration link only for a verified https start.gg URL. Anything else
 * (http, another host, junk, absent) yields null so the button is not shown.
 */
export function startggRegistrationUrl(sourceUrl) {
  if (typeof sourceUrl !== "string" || sourceUrl === "") return null;

  let url;

  try {
    url = new URL(sourceUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "https:") return null;

  const host = url.hostname.toLowerCase();

  if (host === "start.gg" || host.endsWith(".start.gg")) return url.href;

  return null;
}

/** The newest album: lowest `order`, ties broken by listing order. */
export function latestAlbum(albums) {
  if (!Array.isArray(albums)) return null;

  let best = null;

  for (const album of albums) {
    if (!album || typeof album !== "object") continue;
    if (typeof album.id !== "string" || album.id === "") continue;
    if (typeof album.order !== "number" || !Number.isFinite(album.order)) continue;

    if (!best || album.order < best.order) best = album;
  }

  if (!best) return null;

  return {
    id: best.id,
    title: typeof best.title === "string" ? best.title : best.id,
    description: typeof best.description === "string" ? best.description : "",
  };
}

/**
 * Builds the panel content: a valid upcoming event (name, location, Toronto
 * date parts, 12-hour clock time, registration link when verifiable) or the
 * latest photo album. `none` only when there is neither.
 */
export function describeNextUp(options = {}) {
  const { tournament, sourceUrl, albums, nowMs } = options;

  const name = tournament && typeof tournament === "object" && typeof tournament.name === "string" ? tournament.name.trim() : "";
  const startAt = tournament && typeof tournament === "object" ? tournament.startAt : null;

  if (name !== "" && isUpcomingStart(startAt, nowMs)) {
    const date = formatEventDateParts(startAt);

    return {
      kind: "event",
      name,
      location: eventLocationText(tournament),
      startAt,
      date,
      clock: formatClockTime(startAt),
      registerUrl: startggRegistrationUrl(sourceUrl),
    };
  }

  const album = latestAlbum(albums);

  if (album) return { kind: "album", album };

  return { kind: "none" };
}