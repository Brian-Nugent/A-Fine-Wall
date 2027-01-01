import { isSameUserName } from "./user-access";
import { isWallId, type WallId } from "./walls";
export const USER_PROFILE_KEY = "a-fine-wall:user-profile:v1";
export const USER_PROFILE_COOKIE_KEY = "a-fine-wall-user-profile-v1";
export const MAX_USER_NAME_LENGTH = 50;
export const MAX_USER_LOGIN_LENGTH = MAX_USER_NAME_LENGTH + "soft dark blind onetrue ".length;

const IMPOSTER_SOURCE_NAME = "Sam";
const IMPOSTER_NAME = "imposter_sam";

const profileIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export type UserProfile = {
  id: string;
  name: string;
  wallId?: WallId;
  // Preferences for this browser, never part of the shared identity.
  softMode?: boolean;
  blindMode?: boolean;
  darkMode?: boolean;
  onetrue?: boolean;
};

type StorageReader = {
  getItem(key: string): string | null;
};

type StorageWriter = StorageReader & {
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export function normalizeUserName(value: unknown): string | null {
  if (typeof value !== "string" || hasUnsafeNameCharacter(value)) return null;

  const name = value.trim().replace(/\s+/g, " ");
  return name &&
    name.toLocaleLowerCase("en-US") !== "you" &&
    name.length <= MAX_USER_NAME_LENGTH
    ? name
    : null;
}

export function parseUserLogin(
  value: unknown,
): { name: string; softMode: boolean; darkMode: boolean; blindMode: boolean; onetrue?: true } | null {
  if (typeof value !== "string" || hasUnsafeNameCharacter(value)) return null;
  let input = value.trim().replace(/\s+/g, " ");
  let softMode = false;
  let darkMode = false;
  let blindMode = false;
  let onetrue = false;
  // Each prefix may appear once, in any order.
  for (;;) {
    const modifier = /^(soft|dark|blind|onetrue)(?: |$)/i.exec(input);
    if (!modifier) break;
    const prefix = modifier[1].toLowerCase();
    if (prefix === "soft" && !softMode) softMode = true;
    else if (prefix === "dark" && !darkMode) darkMode = true;
    else if (prefix === "blind" && !blindMode) blindMode = true;
    else if (prefix === "onetrue" && !onetrue) onetrue = true;
    else break;
    input = input.slice(modifier[0].length);
  }
  let name = normalizeUserName(input);
  if (!name) return null;
  const isSam = isSameUserName(name, IMPOSTER_SOURCE_NAME);
  if (isSam && !onetrue) name = IMPOSTER_NAME;
  return { name, softMode, darkMode, blindMode, ...(isSam && onetrue ? { onetrue: true as const } : {}) };
}

/** Session-only mode flags carried alongside the shared identity. */
export function sessionModes(value: { softMode?: unknown; darkMode?: unknown; blindMode?: unknown; onetrue?: unknown; wallId?: unknown }) {
  return {
    ...(value.softMode === true ? { softMode: true } : {}),
    ...(value.darkMode === true ? { darkMode: true } : {}),
    ...(value.blindMode === true ? { blindMode: true } : {}),
    ...(value.onetrue === true ? { onetrue: true } : {}),
    ...(value.wallId === "eric" ? { wallId: "eric" as const } : {}),
  };
}

export function isImpostorSession(profile: Pick<UserProfile, "name" | "onetrue">) {
  return profile.onetrue !== true && isSameUserName(profile.name, IMPOSTER_SOURCE_NAME);
}

export function formatUserLogin(profile: UserProfile) {
  return `${profile.softMode ? "soft " : ""}${profile.darkMode ? "dark " : ""}${profile.blindMode ? "blind " : ""}${profile.onetrue ? "onetrue " : ""}${profile.name}`;
}

/** Refresh shared identity details without losing this session's mode preferences. */
export function refreshUserProfile(profile: UserProfile, session: UserProfile): UserProfile {
  return { id: profile.id, name: profile.name, ...sessionModes(session) };
}

function hasUnsafeNameCharacter(value: string) {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    );
  });
}

export function isProfileId(value: unknown): value is string {
  return typeof value === "string" && profileIdPattern.test(value);
}

export function parseUserProfile(raw: string | null): UserProfile | null {
  if (!raw) return null;

  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;

    const profile = value as Record<string, unknown>;
    const name = normalizeUserName(profile.name);
    if (!isProfileId(profile.id) || !name || (profile.wallId !== undefined && !isWallId(profile.wallId))) return null;

    const session = { id: profile.id, name, ...sessionModes(profile) };
    return isImpostorSession(session) ? null : session;
  } catch {
    return null;
  }
}

export function serializeUserProfileCookie(profile: UserProfile) {
  return encodeURIComponent(JSON.stringify(profile));
}

export function parseUserProfileCookie(
  cookieHeader: string | null,
): UserProfile | null {
  if (!cookieHeader) return null;

  const encodedProfile = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${USER_PROFILE_COOKIE_KEY}=`))
    ?.slice(USER_PROFILE_COOKIE_KEY.length + 1);
  if (!encodedProfile) return null;

  try {
    return parseUserProfile(decodeURIComponent(encodedProfile));
  } catch {
    return null;
  }
}

export function resolveCachedUserProfile(
  browserProfile: UserProfile | null,
  serverProfile: UserProfile | null,
) {
  return browserProfile ?? serverProfile;
}

export function readUserProfile(storage: StorageReader): UserProfile | null {
  return parseUserProfile(storage.getItem(USER_PROFILE_KEY));
}

export function persistUserProfile(
  storage: StorageWriter,
  profile: UserProfile,
) {
  storage.setItem(USER_PROFILE_KEY, JSON.stringify(profile));
}

export function removeUserProfile(storage: StorageWriter) {
  storage.removeItem(USER_PROFILE_KEY);
}
