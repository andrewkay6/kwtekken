import { Fragment } from "react";
import { Icon, type IconName } from "./Icons";
import { DISCORD_URL, TWITCH_URL, YOUTUBE_URL } from "./links";

const LINKS: { href: string; icon: IconName; label: string }[] = [
  { href: YOUTUBE_URL, icon: "youtube", label: "YouTube" },
  { href: TWITCH_URL, icon: "twitch", label: "Twitch" },
  { href: DISCORD_URL, icon: "discord", label: "Discord" },
];

export function SiteFooter() {
  return (
    <footer className="site-footer">
      {LINKS.map((link, index) => (
        <Fragment key={link.label}>
          {index > 0 && <span aria-hidden="true" className="footer-dot" />}
          <a href={link.href} rel="noreferrer" target="_blank">
            <Icon name={link.icon} />
            <span>{link.label}</span>
          </a>
        </Fragment>
      ))}
    </footer>
  );
}