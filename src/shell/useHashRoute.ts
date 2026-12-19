import { useSyncExternalStore } from "react";
import { currentHash, parseRoute, subscribeToHashChange } from "./router.mjs";
import type { Route } from "./router.mjs";

function subscribeToRouteChanges(onStoreChange: () => void): () => void {
  return subscribeToHashChange(() => {
    onStoreChange();
  });
}

function getSnapshot(): string {
  return currentHash();
}

function getServerSnapshot(): string {
  return "";
}

/** Reactive hash route: #home (default), #events[/<id>], #photos[/<id>]. */
export function useHashRoute(): Route {
  const hash = useSyncExternalStore(
    subscribeToRouteChanges,
    getSnapshot,
    getServerSnapshot,
  );

  return parseRoute(hash);
}