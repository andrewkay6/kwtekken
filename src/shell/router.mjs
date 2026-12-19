// Framework-free hash routing for the KW site shell. Plain ESM so the
// offline test suite can exercise the real logic without a build step.
//
// Routes: #home (default), #events, #events/<id>, #photos, #photos/<id>.
// The legacy #top anchor keeps working and resolves to the home page.

export const HOME = "home";
export const EVENTS = "events";
export const PHOTOS = "photos";
export const PAGES = [HOME, EVENTS, PHOTOS];

const SECTION_PAGES = new Set([EVENTS, PHOTOS]);

function decodeId(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Parse a raw location.hash into a route. Anything unrecognised (empty
 * hash, unknown section, malformed depth) falls back to the home page so
 * legacy links and bad input never dead-end the shell.
 */
export function parseRoute(rawHash) {
  const hash =
    typeof rawHash === "string" ? rawHash.trim().replace(/^#+/, "") : "";

  if (hash === "" || hash === "top" || hash === HOME) {
    return { page: HOME, id: null };
  }

  const segments = hash.split("/");
  const page = segments[0];

  if (!SECTION_PAGES.has(page)) {
    return { page: HOME, id: null };
  }

  const rest = segments.slice(1);

  // Empty or repeated separators ("#events//x") and over-deep paths
  // ("#events/a/b") fall back to the section root instead of guessing.
  if (rest.length !== 1 || rest[0] === "") {
    return { page, id: null };
  }

  return { page, id: decodeId(rest[0]) };
}

/** Canonical href for a route; unknown pages collapse to #home. */
export function routeHref(page, id) {
  if (page === EVENTS || page === PHOTOS) {
    const safeId = typeof id === "string" ? id.trim() : "";
    return safeId ? `#${page}/${encodeURIComponent(safeId)}` : `#${page}`;
  }

  return `#${HOME}`;
}

/** Current hash of a window-like target; "" when unavailable. */
export function currentHash(win) {
  const target = win || globalThis;
  const hash = target && target.location ? target.location.hash : "";
  return typeof hash === "string" ? hash : "";
}

/**
 * Listen for hashchange on a window-like target (defaults to the global
 * window). Returns an unsubscribe function.
 */
export function subscribeToHashChange(onChange, win) {
  const target = win || globalThis;
  const handler = () => {
    if (typeof onChange === "function") onChange(currentHash(target));
  };

  target.addEventListener("hashchange", handler);

  return () => {
    target.removeEventListener("hashchange", handler);
  };
}