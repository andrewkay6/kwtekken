// Events page: the between-events split (next local + past events), the
// upcoming featured block with its registration action, and the event
// detail (summary header, featured match with play badge, the adjacent
// Matches list and the verified extras).
//
// The detail page reuses the existing shared highlights loader and validator
// (src/home/highlights.mjs, unchanged): the manifest is loaded once per
// visit and its clips are shown for an event only when the manifest
// provably belongs to that event. Nothing here requests an mp4 or embeds a
// player — the play badge and every match row are full-match YouTube links
// built from the validated video id. All page logic stays in the plain-ESM
// modules so the offline suite exercises exactly what the browser runs.

import { Fragment, useEffect, useMemo, useState } from "react";
import archiveJson from "../../public/archive.json";
import eventsJson from "../../public/events.json";
import { photoSections } from "../content/photos";
import { loadHighlightsManifest, watchMatchUrl } from "../home/highlights.mjs";
import type { HighlightClip, HighlightsValidation } from "../home/highlights.mjs";
import { DISCORD_URL } from "../shell/links";
import { routeHref } from "../shell/router.mjs";
import { formatClockTime } from "../shell/time.mjs";
import type { EventMatchList, EventModel, EventModelRow } from "./events.mjs";
import {
  buildEventMatchList,
  buildEventModel,
  formatFullDateLabel,
  pickGroupPhoto,
  splitEventTitle,
  youtubePlaylistUrl,
} from "./events.mjs";
import "./events.css";

type EventsProps = {
  /** Deep-link id from #events/<id>; null or absent shows the event list. */
  id?: string | null;
};

const PHOTO_SECTION_IDS = photoSections.map((section) => section.id);

function externalLinkProps() {
  return {
    "data-tooltip": "Opens in new tab",
    rel: "noreferrer",
    target: "_blank",
  };
}

function Chevron({ direction }: { direction: "left" | "right" }) {
  return (
    <svg
      aria-hidden="true"
      className="events-chevron"
      height="24"
      viewBox="0 0 24 24"
      width="24"
    >
      <path
        d={direction === "right" ? "m9 5 7 7-7 7" : "m15 5-7 7 7 7"}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.2"
      />
    </svg>
  );
}

function CalendarIcon() {
  return (
    <svg aria-hidden="true" height="20" viewBox="0 0 24 24" width="20">
      <path
        d="M8 3.5v4M16 3.5v4M4.5 10h15"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.8"
      />
      <rect
        x="4.5"
        y="5.5"
        width="15"
        height="14"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      />
    </svg>
  );
}

function PinIcon() {
  return (
    <svg aria-hidden="true" height="20" viewBox="0 0 24 24" width="20">
      <path
        d="M12 21.5s-7-5.9-7-11a7 7 0 1 1 14 0c0 5.1-7 11-7 11Z"
        fill="none"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.8"
      />
      <circle cx="12" cy="10.5" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path
        d="M8 5.5v13a.7.7 0 0 0 1.07.6l10.2-6.5a.7.7 0 0 0 0-1.2L9.07 4.9A.7.7 0 0 0 8 5.5Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** Plain "TagA vs TagB" form for link labels and match rows. */
function clipTagNames(clip: HighlightClip): string {
  return clip.players.map((player) => player.tag).join(" vs ");
}

/**
 * The featured match poster. Assets live under media/highlights/<version>/
 * on the staged Pages candidate; when a poster cannot be served the frame
 * degrades to the dark panel instead of showing a broken image.
 */
function HighlightPoster({ poster }: { poster: string }) {
  const [failed, setFailed] = useState(false);

  if (failed) return <span aria-hidden="true" className="events-poster-fallback" />;

  return (
    <img
      alt=""
      className="events-poster"
      decoding="async"
      loading="lazy"
      onError={() => setFailed(true)}
      src={`/${poster}`}
    />
  );
}

function displayName(name: string) {
  const match = /^Basement Brawl #?(\d+)\b/i.exec(name);
  return match ? `Basement Brawl #${match[1]}` : name;
}

function PastEventsArchive({ rows }: { rows: EventModelRow[] }) {
  if (rows.length === 0) return null;

  return (
    <div className="events-archive">
      <h2>Past events</h2>
      <ul className="events-rows">
        {rows.map((row) => (
          <li key={row.id}>
            <a className="events-row" href={routeHref("events", row.id)}>
              <time className="events-row-date" dateTime={row.date ?? undefined}>
                {row.dateLabel}
              </time>
              <span className="events-row-name">{displayName(row.name)}</span>
              <Chevron direction="right" />
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EventsList({ model }: { model: EventModel }) {
  const { featured, featuredUpcoming, rows } = model;
  const groupPhoto = pickGroupPhoto(photoSections);
  const eventImage = featured?.imageUrl || groupPhoto?.src;
  const featuredTime =
    featured && featured.startAt !== null ? formatClockTime(featured.startAt) : "";

  return (
    <section aria-label="Events" className="page events-page" id="events">
      <div className="events-grid">
        <div className="events-primary">
          {featuredUpcoming && featured ? (
            <>
              <figure className="events-figure">
                {eventImage ? (
                  <img
                    alt=""
                    className="events-figure-image"
                    src={eventImage}
                  />
                ) : null}
                <h2>{featured.name}</h2>
              </figure>
              <div className="events-info">
                <p>
                  <CalendarIcon />
                  {featured.dateLabel}
                  {featuredTime ? ` · ${featuredTime}` : ""}
                </p>
                {featured.venue ? (
                  <p>
                    <PinIcon />
                    {featured.venue}
                  </p>
                ) : null}
                {featured.sourceUrl ? (
                  <a
                    className="button primary events-cta"
                    href={featured.sourceUrl}
                    {...externalLinkProps()}
                  >
                    Register on start.gg
                  </a>
                ) : null}
              </div>
            </>
          ) : (
            <>
              {groupPhoto ? (
                <figure className="events-figure events-group">
                  <img
                    alt={groupPhoto.alt ?? ""}
                    className="events-figure-image"
                    src={groupPhoto.src}
                  />
                </figure>
              ) : null}
              <div className="events-info">
                <h2 className="events-next-title">Next local</h2>
                <p>
                  <CalendarIcon />
                  Date to be announced
                </p>
                <a
                  className="button primary events-cta"
                  href={DISCORD_URL}
                  {...externalLinkProps()}
                >
                  Join Discord
                </a>
              </div>
            </>
          )}
        </div>
        <PastEventsArchive rows={rows} />
      </div>
    </section>
  );
}

/** Wide featured match: poster, centred play badge linking to the match. */
function FeaturedMatch({ matchList }: { matchList: EventMatchList }) {
  const clip = matchList.featured;
  const watchUrl = watchMatchUrl(clip.videoId);
  const names = clipTagNames(clip);

  return (
    <article className="events-featured">
      <figure className="events-featured-figure">
        <HighlightPoster poster={clip.poster} />
        {watchUrl ? (
          <a
            aria-label={`Watch ${names} on YouTube`}
            className="events-play"
            href={watchUrl}
            {...externalLinkProps()}
          >
            <PlayIcon />
          </a>
        ) : null}
        {matchList.eventName !== "" ? (
          <em className="events-featured-event">{matchList.eventName}</em>
        ) : null}
        <code className="events-featured-round">{clip.round}</code>
      </figure>
      <div className="events-featured-caption">
        <h3>
          {clip.players.map((player, index) => (
            <Fragment key={`${index}-${player.tag}`}>
              {index > 0 ? <span className="events-vs"> vs </span> : null}
              {player.tag}
            </Fragment>
          ))}
        </h3>
      </div>
    </article>
  );
}

/** The adjacent Matches list: the complete validated library in order. */
function MatchesList({ matchList }: { matchList: EventMatchList }) {
  const [expanded, setExpanded] = useState(false);
  const { matches, featured } = matchList;
  const others = matches.filter((clip) => clip.id !== featured.id);
  const canExpand = others.length > 4;
  const visible = expanded ? matches : others.slice(0, 4);
  if (!others.length) return null;

  return (
    <div className="events-matches">
      <div className="events-match-heading">
        <h2>Matches</h2>
        {canExpand && (
          <button type="button" aria-controls="event-tracks" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show fewer" : `All ${matches.length} matches`}
            <Chevron direction="right" />
          </button>
        )}
      </div>
      <ul className="events-tracks" id="event-tracks">
        {visible.map((clip) => {
          const watchUrl = watchMatchUrl(clip.videoId);
          const row = (
            <>
              <span className="events-track-names">{clipTagNames(clip)}</span>
              <small>{clip.round}</small>
              <Chevron direction="right" />
            </>
          );

          return (
            <li key={clip.id}>
              {watchUrl ? (
                <a
                  className="events-track"
                  href={watchUrl}
                  {...externalLinkProps()}
                >
                  {row}
                </a>
              ) : (
                <span className="events-track">{row}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function EventDetail({ detail }: { detail: EventModelRow | null }) {
  const [manifest, setManifest] = useState<HighlightsValidation | null>(null);

  useEffect(() => {
    if (!detail) return undefined;

    let alive = true;

    // The shared highlights loader: lazy, memoized for the visit, and it
    // never throws — absent, empty and failed data all resolve to a not-ok
    // result the page falls back on.
    loadHighlightsManifest().then((result) => {
      if (alive) setManifest(result);
    });

    return () => {
      alive = false;
    };
  }, [detail]);

  const matchList = useMemo(
    () => (detail ? buildEventMatchList(detail, manifest) : null),
    [detail, manifest],
  );

  if (!detail) {
    return (
      <section
        aria-labelledby="events-detail-missing"
        className="page events-page"
        id="events"
      >
        <div className="events-missing">
          <h1 id="events-detail-missing">Event not found</h1>
          <p>There is no verified page for that event id yet.</p>
          <div className="events-missing-actions">
            <a className="button secondary" href={routeHref("events")}>
              All events
            </a>
            <a
              className="button primary"
              href={DISCORD_URL}
              rel="noreferrer"
              target="_blank"
            >
              Join Discord
            </a>
          </div>
        </div>
      </section>
    );
  }

  const photoSection = detail.photoSection
    ? photoSections.find((section) => section.id === detail.photoSection)
    : undefined;
  const vodUrl = detail.vodPlaylistId
    ? youtubePlaylistUrl(detail.vodPlaylistId)
    : null;
  const title = splitEventTitle(displayName(detail.name));
  const dateLabel = detail.date ? formatFullDateLabel(detail.date) : "";

  return (
    <section
      aria-labelledby="events-detail-title"
      className="page events-page events-detail"
      id="events"
    >
      <a className="events-back" href={routeHref("events")}>
        <Chevron direction="left" />
        All events
      </a>

      <header className="events-summary">
        <h1 id="events-detail-title">
          {title.before}
          {title.number !== "" ? (
            <i className="events-title-number">{title.number}</i>
          ) : null}
          {title.after}
        </h1>
        {dateLabel !== "" ? <small>{dateLabel}</small> : null}
        {detail.hasResults && detail.sourceUrl ? (
          <a
            className="button primary events-summary-action"
            href={detail.sourceUrl}
            {...externalLinkProps()}
          >
            Results &amp; bracket
          </a>
        ) : null}
      </header>

      {matchList ? (
        <div className="events-split">
          <FeaturedMatch matchList={matchList} />
          <MatchesList key={detail.id} matchList={matchList} />
        </div>
      ) : null}

      {matchList === null && manifest !== null
        ? detail.hasVod && vodUrl ? (
            <section
              aria-label="Video on demand"
              className="events-detail-section"
            >
              <h2>VODs</h2>
              <a
                className="button secondary"
                href={vodUrl}
                {...externalLinkProps()}
              >
                Watch on YouTube
              </a>
            </section>
          ) : !detail.hasResults && !detail.hasPhotos ? (
            <p className="events-detail-empty">
              Nothing verified for this event yet. Brackets and VODs appear
              here once they are published — meanwhile, the{" "}
              <a
                className="text-link"
                href={DISCORD_URL}
                rel="noreferrer"
                target="_blank"
              >
                Discord
              </a>{" "}
              has the latest.
            </p>
          ) : null
        : null}

      {detail.hasPhotos && photoSection && matchList ? (
        <a className="events-album-link" href={routeHref("photos", photoSection.id)}>
          Event photos ({photoSection.photos.length}) <Chevron direction="right" />
        </a>
      ) : detail.hasPhotos && photoSection ? (
        <section aria-label="Event photos" className="events-detail-section">
          <h2>Photos</h2>
          <div
            aria-label={`${photoSection.title} photo gallery`}
            className="photo-mosaic events-detail-photos"
          >
            {photoSection.photos.map((photo) => (
              <figure className="photo-tile" key={photo.id}>
                <img
                  alt={photo.alt}
                  className="event-photo"
                  loading="lazy"
                  src={photo.src}
                />
              </figure>
            ))}
          </div>
        </section>
      ) : null}
    </section>
  );
}

export default function Events({ id = null }: EventsProps) {
  const model = useMemo(
    () =>
      buildEventModel({
        archive: archiveJson,
        feed: eventsJson,
        nowSeconds: Math.floor(Date.now() / 1000),
        photoSectionIds: PHOTO_SECTION_IDS,
        selectedId: id,
      }),
    [id],
  );

  if (id) return <EventDetail detail={model.detail} />;

  return <EventsList model={model} />;
}