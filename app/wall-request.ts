import { DEFAULT_WALL_ID, isWallId, type WallId } from "./walls";

export function activeWallId(): WallId {
  // Read the rendered session, not another tab's possibly newer storage value.
  const wallId = typeof document === "undefined"
    ? null
    : document.querySelector(".profile-app")?.getAttribute("data-wall-id");
  return isWallId(wallId) ? wallId : DEFAULT_WALL_ID;
}

export function wallUrl(path: string, wallId: WallId = activeWallId(), explicitWall = false) {
  const url = new URL(path, "https://wall.invalid");
  if (wallId === DEFAULT_WALL_ID && !explicitWall && !url.searchParams.has("wall")) return path;
  url.searchParams.set("wall", wallId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function wallFetch(path: string, options?: RequestInit, wallId: WallId = activeWallId()) {
  // Always identify Wise Wall explicitly, including after another tab changes
  // the shared session cookie. Fine Wall keeps its existing API URLs.
  const headers = new Headers(options?.headers);
  headers.set("X-A-Fine-Wall-Id", wallId);
  return fetch(wallUrl(path, wallId), { ...options, headers });
}
