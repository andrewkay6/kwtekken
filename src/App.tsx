import Lenis from "lenis";
import { useEffect } from "react";
import eventsJson from "../public/events.json";
import videosJson from "../public/videos.json";
import Events from "./events/Events";
import Photos from "./gallery/Photos";
import { Home } from "./home/Home";
import {
  currentHash,
  parseRoute,
  subscribeToHashChange,
} from "./shell/router.mjs";
import { SiteFooter } from "./shell/SiteFooter";
import { SiteHeader } from "./shell/SiteHeader";
import { useHashRoute } from "./shell/useHashRoute";

type TournamentInfo = {
  name?: string | null;
  startAt?: number | null;
  venueAddress?: string | null;
  city?: string | null;
  region?: string | null;
};

type EventsFile = {
  sourceUrl?: string | null;
  generatedAt?: string | null;
  tournament?: TournamentInfo | null;
};

type VideosFile = {
  generatedAt?: string | null;
  playlistId?: string | null;
  playlistTitle?: string | null;
  videoIds?: string[] | null;
};

const STARTGG_BASE_URL = "https://www.start.gg";

const eventsFile = eventsJson as unknown as EventsFile;
const videosFile = videosJson as unknown as VideosFile;

// `npm run update` regenerates these two files from the start.gg and YouTube
// APIs; the browser only ever reads the checked-in display data, so no API
// credential is reachable from the bundle.
const feedEvent = {
  name: eventsFile.tournament?.name ?? "",
  startAt: eventsFile.tournament?.startAt ?? null,
  venueAddress: eventsFile.tournament?.venueAddress ?? "",
  city: eventsFile.tournament?.city ?? "",
  region: eventsFile.tournament?.region ?? "",
};

const sourceUrl = eventsFile.sourceUrl || STARTGG_BASE_URL;
const playlistId = videosFile.playlistId ?? "";
const videoIds = Array.isArray(videosFile.videoIds)
  ? videosFile.videoIds.filter(
      (videoId) => typeof videoId === "string" && videoId !== "",
    )
  : [];

function App() {
  const route = useHashRoute();

  // Scroll management: deep links land on their section; every other
  // navigation (including legacy #top) returns to the top of the page.
  useEffect(() => {
    const scrollToRoute = () => {
      const next = parseRoute(currentHash());
      const target = next.id ? document.getElementById(next.id) : null;

      if (target) {
        target.scrollIntoView({ block: "start" });
      } else {
        window.scrollTo({ top: 0 });
      }
    };

    scrollToRoute();

    return subscribeToHashChange(scrollToRoute);
  }, []);

  useEffect(() => {
    if (route.page !== "home") return;

    const prefersReducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    );
    if (prefersReducedMotion.matches) return;

    const lenis = new Lenis({
      autoRaf: true,
      duration: 1.15,
      smoothWheel: true,
      wheelMultiplier: 0.85,
    });

    return () => {
      lenis.destroy();
    };
  }, [route.page]);

  return (
    <div className="site-shell">
      <SiteHeader route={route} />

      <main className={`page-${route.page}`} id="main">
        {route.page === "home" && (
          <Home
            event={feedEvent}
            sourceUrl={sourceUrl}
            playlistId={playlistId}
            videoIds={videoIds}
          />
        )}

        {route.page === "events" && <Events id={route.id} />}

        {route.page === "photos" && <Photos id={route.id} />}
      </main>

      <SiteFooter />
    </div>
  );
}

export default App;