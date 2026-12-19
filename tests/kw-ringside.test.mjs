// KW Ringside fidelity guards for the shared shell: header, wordmark,
// palette, typography, footer and a11y affordances. These read the real
// source files (no DOM, no build) so a regression in the December 18
// design tokens fails the offline suite. Node built-ins only.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { parseRoute } from "../src/shell/router.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HEADER_PATH = resolve(REPO_ROOT, "src", "shell", "SiteHeader.tsx");
const FOOTER_PATH = resolve(REPO_ROOT, "src", "shell", "SiteFooter.tsx");
const STYLES_PATH = resolve(REPO_ROOT, "src", "styles.css");

const cache = new Map();

function read(path) {
  if (!cache.has(path)) cache.set(path, readFile(path, "utf8"));

  return cache.get(path);
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Body of the first CSS rule whose selector matches, e.g. ".brand-mark".
// Anchored to the start of a line so a compound selector such as
// ".header-bar > .header-join" is never mistaken for the bare ".header-join".
function ruleBody(css, selector) {
  const match = css.match(new RegExp(`^\\s*${escapeRe(selector)}\\s*\\{([^}]*)\\}`, "m"));

  return match ? match[1] : null;
}

// Body of the first @media block whose query matches the given pattern.
function mediaBlock(css, pattern) {
  const match = css.match(new RegExp(`@media\\s*\\(\\s*(?:${pattern})\\s*\\)\\s*\\{`, "i"));

  assert.ok(match, `expected an @media rule matching /${pattern}/`);

  let depth = 0;

  for (let i = match.index + match[0].length - 1; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(match.index + match[0].length, i);
    }
  }

  return assert.fail(`unterminated @media block for /${pattern}/`);
}

const PHONE = "max-width:\\s*700px";

describe("KW Ringside header markup", () => {
  it("uses the circular PNG brand mark, not the red SVG tile", async () => {
    const header = await read(HEADER_PATH);

    assert.match(header, /src="\/favicon\.png"/, "the brand mark ships the PNG drawing");
    assert.doesNotMatch(header, /favicon\.svg/, "the red SVG tile must not return");
    assert.match(header, /className="brand-mark"/);
  });

  it("renders the wordmark as mixed-case KW Tekken", async () => {
    const header = await read(HEADER_PATH);
    const styles = await read(STYLES_PATH);

    assert.match(header, />KW Tekken</, "the wordmark stays mixed case");

    const name = ruleBody(styles, ".brand-name");

    assert.ok(name, "the wordmark is styled");
    assert.doesNotMatch(name, /text-transform:\s*uppercase/, "no forced caps");
  });

  it("links the three tabs to real hash routes", async () => {
    const header = await read(HEADER_PATH);

    const tabs = [
      ["Home", "#home", "home"],
      ["Events", "#events", "events"],
      ["Photos", "#photos", "photos"],
    ];

    for (const [label, href, page] of tabs) {
      assert.ok(header.includes(`label: "${label}"`), `${label} tab exists`);
      assert.ok(header.includes(`href: "${href}"`), `${href} href exists`);
      assert.equal(parseRoute(href).page, page, `${href} resolves to ${page}`);
    }
  });

  it("marks the active tab and labels the nav for assistive tech", async () => {
    const header = await read(HEADER_PATH);

    assert.match(header, /aria-current=\{route\.page === tab\.page \? "page" : undefined\}/);
    assert.match(header, /<nav aria-label="Primary"/);
    assert.match(header, /<header className="site-header"/);
  });

  it("pairs a Discord glyph with the visible join label", async () => {
    const header = await read(HEADER_PATH);

    assert.match(header, /<Icon name="discord" \/>/, "the button carries the Discord glyph");
    assert.match(header, /className="button primary header-join"/);
    assert.match(header, /href=\{DISCORD_URL\}/);
    assert.match(header, />Join Discord</, "the functional label is never hidden");
  });

  it("ships no file URLs, host paths or embedded font files", async () => {
    const header = await read(HEADER_PATH);
    const styles = await read(STYLES_PATH);

    for (const [label, text] of [["header", header], ["styles", styles]]) {
      assert.doesNotMatch(text, /file:\/\//, `${label}: no file URLs`);
      assert.doesNotMatch(text, /@font-face/, `${label}: fonts stay local to the system`);
      assert.doesNotMatch(text, /url\(["']?\//, `${label}: no absolute host paths`);
    }
  });
});

describe("KW Ringside palette and typography", () => {
  it("pins the December 18 palette", async () => {
    const styles = await read(STYLES_PATH);

    assert.match(styles, /--bg:\s*#111113/i, "near-black canvas");
    assert.match(styles, /--text:\s*#faf9f6/i, "offwhite type");
    assert.match(styles, /--red:\s*#ff474f/i, "KW red accent");
    assert.match(styles, /--line:\s*#323236/i, "divider colour");
  });

  it("uses 6vw gutters on desktop and 20px on phones", async () => {
    const styles = await read(STYLES_PATH);

    assert.match(styles, /--pad:\s*clamp\(20px,\s*6vw,\s*120px\)/, "desktop gutters track 6vw");

    const phone = mediaBlock(styles, PHONE);

    assert.match(phone, /--pad:\s*20px/, "phone gutters pin to 20px");
  });

  it("leans on a local Bahnschrift display face with narrow fallbacks", async () => {
    const styles = await read(STYLES_PATH);
    const display = styles.match(/--font-display:\s*([^;]+);/);

    assert.ok(display, "a display stack is defined");
    assert.match(display[1], /Bahnschrift/, "the local face is preferred first");
    assert.match(display[1], /Arial Narrow/, "a portable narrow fallback ships");
  });

  it("keeps body copy at normal weight", async () => {
    const styles = await read(STYLES_PATH);

    assert.match(styles, /font:\s*16px\/1\.5\s+var\(--font-body\)/, "body is regular-weight 16px");
    assert.match(styles, /--font-body:\s*Arial/, "the body face is a normal text family");
  });

  it("sets compact, bold, slanted display headings", async () => {
    const styles = await read(STYLES_PATH);
    const heading = ruleBody(styles, "h1,\nh2");

    assert.ok(heading, "the display heading rule exists");
    assert.match(heading, /text-transform:\s*uppercase/);
    assert.match(heading, /transform:\s*skew\(-8deg\)/, "the slight slant");
    assert.match(heading, /letter-spacing:\s*-0\.04em/);
  });
});

describe("KW Ringside header layout", () => {
  it("centres the tabs independently of the side widths", async () => {
    const styles = await read(STYLES_PATH);
    const bar = ruleBody(styles, ".header-bar");

    assert.ok(bar, "the header bar is styled");
    assert.match(bar, /display:\s*grid/);
    assert.match(bar, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*auto\s*minmax\(0,\s*1fr\)/);
    assert.match(styles, /--header-height:\s*86px/);
    assert.match(bar, /height:\s*var\(--header-height\)/);
    assert.match(bar, /padding:\s*0 var\(--pad\)/);
  });

  it("sizes the circular mark 46px desktop and 37px phone", async () => {
    const styles = await read(STYLES_PATH);
    const mark = ruleBody(styles, ".brand-mark");

    assert.ok(mark, "the brand mark is styled");
    assert.match(mark, /border-radius:\s*50%/, "the mark is a circle");
    assert.match(mark, /height:\s*46px/);
    assert.match(mark, /width:\s*46px/);

    const phone = mediaBlock(styles, PHONE);
    const phoneMark = ruleBody(phone, ".brand-mark");

    assert.ok(phoneMark, "the mark rescales on phones");
    assert.match(phoneMark, /height:\s*37px/);
    assert.match(phoneMark, /width:\s*37px/);
  });

  it("sets the wordmark to 27px desktop and 23px phone", async () => {
    const styles = await read(STYLES_PATH);
    const name = ruleBody(styles, ".brand-name");

    assert.ok(name, "the wordmark is styled");
    assert.match(name, /font-family:\s*var\(--font-display\)/);
    assert.match(name, /font-size:\s*27px/);
    assert.match(name, /font-weight:\s*700/);
    assert.match(name, /letter-spacing:\s*-1px/);

    const phone = mediaBlock(styles, PHONE);
    const phoneName = ruleBody(phone, ".brand-name");

    assert.ok(phoneName);
    assert.match(phoneName, /font-size:\s*23px/);
  });

  it("underlines the active tab in red", async () => {
    const styles = await read(STYLES_PATH);
    const active = ruleBody(styles, '.site-tabs a[aria-current="page"]');
    const underline = ruleBody(styles, '.site-tabs a[aria-current="page"]::after');

    assert.ok(active, "the active tab is recoloured");
    assert.match(active, /color:\s*var\(--red\)/);
    assert.ok(underline, "the active underline exists");
    assert.match(underline, /height:\s*3px/);
    assert.match(underline, /background:\s*var\(--red\)/);
    assert.match(underline, /bottom:\s*0/);
  });

  it("stacks brand + Discord above equal tabs on phones for ~115px", async () => {
    const styles = await read(STYLES_PATH);
    const phone = mediaBlock(styles, PHONE);
    const bar = ruleBody(phone, ".header-bar");

    assert.ok(bar, "the phone header wraps");
    assert.match(bar, /display:\s*flex/);
    assert.match(bar, /flex-wrap:\s*wrap/);

    const brand = ruleBody(phone, ".brand");

    assert.ok(brand);
    assert.match(phone, /--brand-height:\s*64px/);
    assert.match(brand, /height:\s*var\(--brand-height\)/);

    const tabs = ruleBody(phone, ".site-tabs");

    assert.ok(tabs, "row two is the tab strip");
    assert.match(phone, /--tabs-height:\s*50px/);
    assert.match(tabs, /height:\s*var\(--tabs-height\)/);
    assert.match(tabs, /order:\s*3/);
    assert.match(tabs, /flex-basis:\s*100%/);
    assert.match(tabs, /border-top:\s*1px solid var\(--line\)/);
  });

  it("keeps the Discord CTA red with white glyph and text, flat white on phones", async () => {
    const styles = await read(STYLES_PATH);
    const button = ruleBody(styles, ".button");

    assert.ok(button, "the shared button is styled");
    assert.match(button, /background:\s*var\(--red-strong\)/);
    assert.match(button, /color:\s*#fff/);
    assert.match(button, /padding:\s*16px 23px/, "shared button sizing");

    const join = ruleBody(styles, ".header-join");

    assert.ok(join, "the nav button is styled");
    assert.match(join, /padding:\s*13px 20px/, "the nav button keeps its shared size");
    assert.match(join, /gap:\s*8px/, "glyph and label breathe");

    const glyph = ruleBody(styles, ".header-join svg");

    assert.ok(glyph, "the glyph has a crisp fixed size");
    assert.match(glyph, /width:\s*18px/);
    assert.match(glyph, /height:\s*18px/);

    const phone = mediaBlock(styles, PHONE);
    const phoneJoin = ruleBody(phone, ".header-join");

    assert.ok(phoneJoin, "the phone Discord link is restyled");
    assert.match(phoneJoin, /background:\s*none/);
    assert.match(phoneJoin, /color:\s*var\(--text\)/, "white glyph and label on phones");
    assert.match(phoneJoin, /font-size:\s*14px/);
  });
});

describe("KW Ringside footer", () => {
  it("sits left with a top rule on desktop, centred on phones", async () => {
    const styles = await read(STYLES_PATH);
    const footer = ruleBody(styles, ".site-footer");

    assert.ok(footer, "the footer is styled");
    assert.match(footer, /border-top:\s*1px solid var\(--line\)/);
    assert.match(footer, /justify-content:\s*flex-start/, "desktop links sit left");

    const phone = mediaBlock(styles, PHONE);
    const phoneFooter = ruleBody(phone, ".site-footer");

    assert.ok(phoneFooter);
    assert.match(phoneFooter, /justify-content:\s*center/, "phones centre the footer");
  });

  it("separates footer links with small dots", async () => {
    const footer = await read(FOOTER_PATH);
    const styles = await read(STYLES_PATH);

    assert.match(footer, /footer-dot/, "the dots render between links");

    const dot = ruleBody(styles, ".footer-dot");

    assert.ok(dot, "the dot is styled");
    assert.match(dot, /border-radius:\s*50%/);
    assert.match(dot, /height:\s*3px/);
    assert.match(dot, /width:\s*3px/);
  });
});

describe("KW Ringside accessibility and motion", () => {
  it("keeps thin scrollbars and a visible focus ring", async () => {
    const styles = await read(STYLES_PATH);

    assert.match(styles, /scrollbar-width:\s*thin/, "accessible thin scrollbars");
    assert.match(styles, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--red\)/s);
  });

  it("honours reduced motion", async () => {
    const styles = await read(STYLES_PATH);

    assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
  });
});
