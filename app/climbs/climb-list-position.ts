import { isProfileId } from "../user-profile";
import { activeWallId } from "../wall-request";
import { wallStorageKey } from "../walls";
import type { NavigationClimbReference } from "./climb-navigation-snapshot";

export const CLIMB_LIST_POSITION_KEY = "a-fine-wall:climb-list-position:v1";
const MAX_POSITION_AGE_MS = 6 * 60 * 60 * 1_000;

export type ClimbListPosition = {
  profileId: string;
  filters: string;
  searchQuery: string;
  reference: NavigationClimbReference;
  scrollY: number;
  rowTop: number;
};

type SessionStorageHost = {
  readonly sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
};

export function climbListRowId(reference: NavigationClimbReference) {
  return `climb-row-${reference.climbKind}-${reference.climbId}`;
}

export function readClimbListPosition(
  host: SessionStorageHost,
  profileId: string,
  filters: string,
  now = Date.now(),
): ClimbListPosition | null {
  try {
    const raw = host.sessionStorage.getItem(wallStorageKey(CLIMB_LIST_POSITION_KEY, activeWallId()));
    if (!raw || raw.length > 64_000) return null;
    const value = JSON.parse(raw);
    if (
      !value || typeof value !== "object" ||
      !isProfileId(value.profileId) || value.profileId !== profileId ||
      value.filters !== filters || typeof value.searchQuery !== "string" ||
      !value.reference ||
      !["saved", "demo"].includes(value.reference.climbKind) ||
      !isProfileId(value.reference.climbId) ||
      !Number.isFinite(value.scrollY) || value.scrollY < 0 ||
      !Number.isFinite(value.rowTop) ||
      !Number.isFinite(value.savedAt) || value.savedAt > now ||
      now - value.savedAt > MAX_POSITION_AGE_MS
    ) return null;
    return value;
  } catch {
    return null;
  }
}

export function rememberClimbListPosition(
  host: SessionStorageHost,
  position: ClimbListPosition,
  savedAt = Date.now(),
) {
  try {
    host.sessionStorage.setItem(
      wallStorageKey(CLIMB_LIST_POSITION_KEY, activeWallId()),
      JSON.stringify({ ...position, savedAt }),
    );
  } catch {
    // Navigation still works when browser storage is unavailable.
  }
}

export function restoreClimbListPosition(host: Window, position: ClimbListPosition) {
  const row = host.document.getElementById(climbListRowId(position.reference));
  // Keep the same climb in view even when new climbs or rating changes move it.
  // If it was deleted or filtered out, return to the previous place in the list.
  const rowTop = row
    ? Math.max(0, Math.min(position.rowTop, host.innerHeight - row.getBoundingClientRect().height))
    : 0;
  host.scrollTo({
    top: row ? Math.max(0, host.scrollY + row.getBoundingClientRect().top - rowTop) : position.scrollY,
    behavior: "instant",
  });
  try {
    host.sessionStorage.removeItem(wallStorageKey(CLIMB_LIST_POSITION_KEY, activeWallId()));
  } catch {
    // The component also guards against restoring more than once.
  }
}
