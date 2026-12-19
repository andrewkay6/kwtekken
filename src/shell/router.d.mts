export type RoutePage = "home" | "events" | "photos";

export interface Route {
  page: RoutePage;
  id: string | null;
}

/** Minimal window-like surface the router needs; handy for tests. */
export interface HashTarget {
  location: { hash: string };
  addEventListener(type: "hashchange", listener: () => void): void;
  removeEventListener(type: "hashchange", listener: () => void): void;
}

export declare const HOME: "home";
export declare const EVENTS: "events";
export declare const PHOTOS: "photos";
export declare const PAGES: RoutePage[];

export declare function parseRoute(rawHash: string | null | undefined): Route;
export declare function routeHref(page: RoutePage, id?: string | null): string;
export declare function currentHash(win?: HashTarget): string;
export declare function subscribeToHashChange(
  onChange: (hash: string) => void,
  win?: HashTarget,
): () => void;