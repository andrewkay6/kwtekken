// Shared time formatting for the KW shell. All event times render as
// 12-hour clock times in Toronto, per the site contract. Plain ESM so the
// offline test suite can exercise the real logic without a build step.

export const TORONTO_TIME_ZONE = "America/Toronto";

let clockFormatter;

function getClockFormatter() {
  if (!clockFormatter) {
    clockFormatter = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZone: TORONTO_TIME_ZONE,
    });
  }

  return clockFormatter;
}

/**
 * Format a Unix timestamp (seconds) as a 12-hour Toronto clock time,
 * e.g. "7:30 PM". Absent or invalid input yields "" so pages can render
 * without crashing on missing data.
 */
export function formatClockTime(timestampSeconds) {
  if (typeof timestampSeconds !== "number" || !Number.isFinite(timestampSeconds)) {
    return "";
  }

  const date = new Date(timestampSeconds * 1000);
  if (Number.isNaN(date.getTime())) return "";

  // Some ICU builds emit a narrow no-break space before AM/PM; normalise
  // so the rendered text is stable across environments.
  return getClockFormatter().format(date).replace(/\u202f/g, " ");
}