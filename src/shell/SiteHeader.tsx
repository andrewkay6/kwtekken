import { Icon } from "./Icons";
import { DISCORD_URL } from "./links";
import type { Route, RoutePage } from "./router.mjs";

const TABS: { href: string; label: string; page: RoutePage }[] = [
  { href: "#home", label: "Home", page: "home" },
  { href: "#events", label: "Events", page: "events" },
  { href: "#photos", label: "Photos", page: "photos" },
];

export function SiteHeader({ route }: { route: Route }) {
  return (
    <header className="site-header">
      <div className="header-bar">
        <a className="brand" href="#home" aria-label="KW Tekken home">
          <img
            alt=""
            className="brand-mark"
            height="46"
            src="/favicon.png"
            width="46"
          />
          <span className="brand-name">KW Tekken</span>
        </a>

        <nav aria-label="Primary" className="site-tabs">
          {TABS.map((tab) => (
            <a
              aria-current={route.page === tab.page ? "page" : undefined}
              href={tab.href}
              key={tab.page}
            >
              {tab.label}
            </a>
          ))}
        </nav>

        <a
          className="button primary header-join"
          href={DISCORD_URL}
          rel="noreferrer"
          target="_blank"
        >
          <Icon name="discord" />
          <span className="header-join-label">Join Discord</span>
        </a>
      </div>
    </header>
  );
}