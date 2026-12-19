import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EVENTS,
  HOME,
  PAGES,
  PHOTOS,
  currentHash,
  parseRoute,
  routeHref,
  subscribeToHashChange,
} from "../src/shell/router.mjs";
import { TORONTO_TIME_ZONE, formatClockTime } from "../src/shell/time.mjs";

function secondsFromUtc(year, monthIndex, day, hour, minute) {
  return Date.UTC(year, monthIndex, day, hour, minute) / 1000;
}

// Minimal window-like target so the real subscription logic can run offline.
function fakeWindow(initialHash) {
  const listeners = new Set();

  return {
    listeners,
    location: { hash: initialHash },
    addEventListener(type, listener) {
      assert.equal(type, "hashchange");
      listeners.add(listener);
    },
    removeEventListener(type, listener) {
      assert.equal(type, "hashchange");
      listeners.delete(listener);
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("hash routing", () => {
  it("defaults to home for empty, missing and unrecognised hashes", () => {
    const home = { page: HOME, id: null };

    assert.deepEqual(parseRoute(""), home);
    assert.deepEqual(parseRoute("#"), home);
    assert.deepEqual(parseRoute(undefined), home);
    assert.deepEqual(parseRoute(null), home);
    assert.deepEqual(parseRoute("#nope"), home);
    assert.deepEqual(parseRoute("#home/x"), home);
    assert.deepEqual(parseRoute("#events?x=1"), home);
    assert.deepEqual(parseRoute("#PHOTOS"), home, "routes are case-sensitive");
  });

  it("tolerates non-string input without throwing", () => {
    const home = { page: HOME, id: null };

    assert.deepEqual(parseRoute(42), home);
    assert.deepEqual(parseRoute({}), home);
    assert.deepEqual(parseRoute([]), home);
    assert.deepEqual(parseRoute(true), home);
  });

  it("keeps the legacy #top anchor working as home", () => {
    assert.deepEqual(parseRoute("#top"), { page: HOME, id: null });
    assert.deepEqual(parseRoute("  #top  "), { page: HOME, id: null });
    assert.deepEqual(parseRoute("#top"), parseRoute("#home"));
    assert.deepEqual(parseRoute("#home"), { page: HOME, id: null });
  });

  it("parses events routes and their detail ids", () => {
    assert.deepEqual(parseRoute("#events"), { page: EVENTS, id: null });
    assert.deepEqual(parseRoute("#events/bb-12"), {
      page: EVENTS,
      id: "bb-12",
    });
  });

  it("parses photos routes and their detail ids", () => {
    assert.deepEqual(parseRoute("#photos"), { page: PHOTOS, id: null });
    assert.deepEqual(parseRoute("#photos/basement-brawl-12"), {
      page: PHOTOS,
      id: "basement-brawl-12",
    });
  });

  it("falls back to the section root for malformed detail paths", () => {
    assert.deepEqual(parseRoute("#events/"), { page: EVENTS, id: null });
    assert.deepEqual(parseRoute("#events//x"), { page: EVENTS, id: null });
    assert.deepEqual(parseRoute("#events/a/b"), { page: EVENTS, id: null });
    assert.deepEqual(parseRoute("#photos/"), { page: PHOTOS, id: null });
    assert.deepEqual(parseRoute("#photos//x"), { page: PHOTOS, id: null });
    assert.deepEqual(parseRoute("#photos/a/b"), { page: PHOTOS, id: null });
  });

  it("decodes percent-encoded ids and keeps undecodable ones raw", () => {
    assert.deepEqual(parseRoute("#photos/basement%20brawl"), {
      page: PHOTOS,
      id: "basement brawl",
    });
    assert.deepEqual(parseRoute("#events/a%2Fb"), {
      page: EVENTS,
      id: "a/b",
    });
    assert.deepEqual(parseRoute("#events/%zz"), { page: EVENTS, id: "%zz" });
    assert.deepEqual(parseRoute("#events/%"), { page: EVENTS, id: "%" });
  });

  it("builds canonical hrefs for every route", () => {
    assert.equal(routeHref(HOME), "#home");
    assert.equal(routeHref(HOME, "ignored"), "#home");
    assert.equal(routeHref(EVENTS), "#events");
    assert.equal(routeHref(EVENTS, "bb-12"), "#events/bb-12");
    assert.equal(routeHref(PHOTOS), "#photos");
    assert.equal(routeHref(PHOTOS, null), "#photos");
    assert.equal(routeHref(PHOTOS, ""), "#photos");
    assert.equal(routeHref(PHOTOS, "  basement-brawl-12  "), "#photos/basement-brawl-12");
    assert.equal(routeHref("unknown-page"), "#home");
  });

  it("round-trips hrefs through the parser", () => {
    const cases = [
      [HOME, null],
      [EVENTS, null],
      [EVENTS, "bb-12"],
      [PHOTOS, null],
      [PHOTOS, "basement-brawl-12"],
      [PHOTOS, "basement brawl"],
      [EVENTS, "a/b"],
      [EVENTS, "100%"],
    ];

    for (const [page, id] of cases) {
      assert.deepEqual(parseRoute(routeHref(page, id)), { page, id });
    }
  });

  it("exposes the three navigable pages", () => {
    assert.deepEqual(PAGES, [HOME, EVENTS, PHOTOS]);
  });

  it("notifies subscribers with the live hash on hashchange", () => {
    const win = fakeWindow("#home");
    const seen = [];
    const unsubscribe = subscribeToHashChange(
      (hash) => seen.push(hash),
      win,
    );

    assert.equal(win.listeners.size, 1, "exactly one listener registered");

    win.location.hash = "#events/bb-12";
    win.emit();
    win.location.hash = "#photos/basement-brawl-12";
    win.emit();

    assert.deepEqual(seen, ["#events/bb-12", "#photos/basement-brawl-12"]);
    assert.equal(currentHash(win), "#photos/basement-brawl-12");

    unsubscribe();
    assert.equal(win.listeners.size, 0, "unsubscribe removes the listener");

    win.location.hash = "#home";
    win.emit();
    assert.equal(seen.length, 2, "no notifications after unsubscribe");
  });

  it("supports several independent subscribers", () => {
    const win = fakeWindow("#home");
    const first = [];
    const second = [];

    const stopFirst = subscribeToHashChange((hash) => first.push(hash), win);
    subscribeToHashChange((hash) => second.push(hash), win);

    win.location.hash = "#photos";
    win.emit();
    stopFirst();
    win.location.hash = "#events";
    win.emit();

    assert.deepEqual(first, ["#photos"]);
    assert.deepEqual(second, ["#photos", "#events"]);
  });

  it("tolerates missing window surfaces instead of throwing", () => {
    assert.equal(currentHash(), "", "node has no location to read");
    assert.equal(currentHash({}), "");
    assert.equal(currentHash({ location: {} }), "");
    assert.equal(currentHash({ location: { hash: 7 } }), "");
  });

  it("keeps legacy photos links and the home default intact", () => {
    // Regression: the previous app treated every hash except #photos as
    // home. That contract must survive the new shell.
    assert.equal(parseRoute("#photos").page, PHOTOS);
    assert.equal(parseRoute("#top").page, HOME);
    assert.equal(parseRoute("#whatever").page, HOME);
  });
});

describe("Toronto clock formatting", () => {
  it("pins the site time zone", () => {
    assert.equal(TORONTO_TIME_ZONE, "America/Toronto");
  });

  it("renders winter times as EST in 12-hour form", () => {
    // 2026-01-15T18:00Z is 13:00 EST (UTC-5).
    assert.equal(
      formatClockTime(secondsFromUtc(2026, 0, 15, 18, 0)),
      "1:00 PM",
    );
  });

  it("renders summer times as EDT in 12-hour form", () => {
    // 2026-07-15T17:30Z is 13:30 EDT (UTC-4).
    assert.equal(
      formatClockTime(secondsFromUtc(2026, 6, 15, 17, 30)),
      "1:30 PM",
    );
  });

  it("tracks the DST switch on 2026-03-08", () => {
    // Just before the 2:00 AM switch the zone is still EST (UTC-5)...
    assert.equal(
      formatClockTime(secondsFromUtc(2026, 2, 8, 6, 59)),
      "1:59 AM",
    );
    // ...and one minute later clocks jump to 3:00 AM EDT (UTC-4).
    assert.equal(
      formatClockTime(secondsFromUtc(2026, 2, 8, 7, 0)),
      "3:00 AM",
    );
  });

  it("renders midnight and noon with the correct meridiem", () => {
    assert.equal(
      formatClockTime(secondsFromUtc(2026, 2, 8, 5, 0)),
      "12:00 AM",
    );
    assert.equal(
      formatClockTime(secondsFromUtc(2026, 6, 15, 16, 0)),
      "12:00 PM",
    );
  });

  it("handles pre-epoch timestamps", () => {
    // 1969-07-20T20:17Z is 16:17 EDT in Toronto.
    assert.equal(
      formatClockTime(secondsFromUtc(1969, 6, 20, 20, 17)),
      "4:17 PM",
    );
  });

  it("returns an empty string for absent or invalid input", () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity, "1736959800", {}, [], true]) {
      assert.equal(formatClockTime(bad), "", `expected "" for ${String(bad)}`);
    }
  });

  it("always outputs a 12-hour AM/PM clock time", () => {
    const samples = [
      secondsFromUtc(2026, 0, 1, 0, 0),
      secondsFromUtc(2026, 3, 10, 23, 45),
      secondsFromUtc(2026, 8, 22, 12, 5),
    ];

    for (const sample of samples) {
      assert.match(formatClockTime(sample), /^\d{1,2}:\d{2} (AM|PM)$/);
    }
  });
});