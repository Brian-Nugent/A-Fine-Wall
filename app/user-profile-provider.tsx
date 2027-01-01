"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { createUserProfile, loadUserProfile } from "./user-api";
import {
  MAX_USER_NAME_LENGTH,
  MAX_USER_LOGIN_LENGTH,
  USER_PROFILE_COOKIE_KEY,
  USER_PROFILE_KEY,
  formatUserLogin,
  isImpostorSession,
  parseUserLogin,
  refreshUserProfile,
  persistUserProfile,
  readUserProfile,
  removeUserProfile,
  resolveCachedUserProfile,
  serializeUserProfileCookie,
  type UserProfile,
} from "./user-profile";
import { THEME_COLORS, themeForProfile, type Theme } from "./theme-preference";
import { WALLS, wallForProfile, type WallId } from "./walls";

type UserProfileContextValue = {
  profile: UserProfile | null;
  holdColorNames: { start: string; foot: string };
  changeUser(): void;
};

const UserProfileContext = createContext<UserProfileContextValue | null>(null);
const USER_PROFILE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((meta) => {
    meta.content = THEME_COLORS[theme];
  });
}

function syncUserProfileCookie(profile: UserProfile | null) {
  try {
    document.cookie = profile
      ? `${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(profile)}; Path=/; Max-Age=${USER_PROFILE_COOKIE_MAX_AGE}; SameSite=Lax`
      : `${USER_PROFILE_COOKIE_KEY}=; Path=/; Max-Age=0; SameSite=Lax`;
  } catch {
    // Profile state and local storage remain usable if cookies are blocked.
  }
}

export function useActiveUser() {
  const value = useContext(UserProfileContext);
  if (!value) throw new Error("An active user profile is required.");
  return value;
}

export function useActiveWall() {
  return wallForProfile(useContext(UserProfileContext)?.profile);
}

export default function UserProfileProvider({
  children,
  initialProfile,
}: {
  children: ReactNode;
  initialProfile: UserProfile | null;
}) {
  const [profile, setProfile] = useState<UserProfile | null>(initialProfile);
  const [status, setStatus] = useState<"loading" | "ready">(
    initialProfile ? "ready" : "loading",
  );
  const [isEditing, setIsEditing] = useState(false);
  const [name, setName] = useState("");
  const [selectedWallId, setSelectedWallId] = useState<WallId>(wallForProfile(initialProfile).id);
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeProfile = useRef<UserProfile | null>(initialProfile);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let isActive = true;
    let savedProfile = initialProfile;

    try {
      savedProfile = resolveCachedUserProfile(
        readUserProfile(window.localStorage),
        initialProfile,
      );
    } catch {
      // The server-provided cookie remains a usable cache if storage is blocked.
    }

    syncUserProfileCookie(savedProfile);
    if (wallForProfile(savedProfile).id !== wallForProfile(initialProfile).id) {
      window.location.replace("/climbs");
      return () => controller.abort();
    }

    queueMicrotask(() => {
      if (!isActive) return;
      activeProfile.current = savedProfile;
      setProfile(savedProfile);
      setSelectedWallId(wallForProfile(savedProfile).id);
      setStatus("ready");
    });

    if (savedProfile) {
      const sessionProfile = savedProfile;
      loadUserProfile(sessionProfile.id, controller.signal, wallForProfile(sessionProfile).id)
        .then((currentProfile) => {
          // A same-user mode change is also a new login: ignore older refreshes.
          if (!isActive || activeProfile.current !== sessionProfile) return;
          const refreshedProfile = currentProfile
            ? refreshUserProfile(currentProfile, sessionProfile)
            : null;
          if (!refreshedProfile || isImpostorSession(refreshedProfile)) {
            try {
              removeUserProfile(window.localStorage);
            } catch {
              // The in-memory profile can still be replaced below.
            }
            syncUserProfileCookie(null);
            activeProfile.current = null;
            setProfile(null);
            return;
          }

          activeProfile.current = refreshedProfile;
          setProfile((current) =>
            current?.id === refreshedProfile.id &&
            current.name === refreshedProfile.name &&
            current.softMode === refreshedProfile.softMode &&
            current.blindMode === refreshedProfile.blindMode &&
            current.darkMode === refreshedProfile.darkMode &&
            current.wallId === refreshedProfile.wallId
              ? current
              : refreshedProfile,
          );
          try {
            persistUserProfile(window.localStorage, refreshedProfile);
          } catch {
            // The current session can continue without browser persistence.
          }
          syncUserProfileCookie(refreshedProfile);
        })
        .catch((loadError: unknown) => {
          if (loadError instanceof DOMException && loadError.name === "AbortError") {
            return;
          }
          // Keep the cached profile during a temporary connection problem.
        });
    }

    function syncStoredProfile() {
      let nextProfile: UserProfile | null;
      try {
        nextProfile = readUserProfile(window.localStorage);
      } catch {
        nextProfile = null;
      }
      syncUserProfileCookie(nextProfile);
      if (wallForProfile(nextProfile).id !== wallForProfile(activeProfile.current).id) {
        window.location.replace("/climbs");
        return;
      }
      activeProfile.current = nextProfile;
      setProfile(nextProfile);
      setIsEditing(false);
    }

    function handleStorage(event: StorageEvent) {
      if (event.key === USER_PROFILE_KEY) syncStoredProfile();
    }

    function handlePageShow(event: PageTransitionEvent) {
      if (event.persisted) syncStoredProfile();
    }

    window.addEventListener("storage", handleStorage);
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      isActive = false;
      controller.abort();
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [initialProfile]);

  const theme = themeForProfile(profile);
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (status !== "ready" || (profile && !isEditing)) return;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [isEditing, profile, status]);

  function changeUser() {
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setName(profile ? formatUserLogin(profile) : "");
    setSelectedWallId(wallForProfile(profile).id);
    setError("");
    setIsEditing(true);
  }

  function restoreFocus() {
    const returnTarget = returnFocusRef.current;
    returnFocusRef.current = null;
    requestAnimationFrame(() => {
      if (returnTarget?.isConnected) returnTarget.focus();
    });
  }

  function cancelChangeUser() {
    setError("");
    setIsEditing(false);
    restoreFocus();
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!parseUserLogin(name)) {
      setError(`Enter a name using ${MAX_USER_NAME_LENGTH} characters or fewer.`);
      return;
    }

    setIsSaving(true);
    setError("");
    try {
      const nextProfile = await createUserProfile(name, selectedWallId);
      const wallChanged = wallForProfile(nextProfile).id !== wallForProfile(profile).id;
      activeProfile.current = nextProfile;
      try {
        persistUserProfile(window.localStorage, nextProfile);
      } catch {
        // Keep the selected profile for this session if storage is unavailable.
      }
      syncUserProfileCookie(nextProfile);
      if (wallChanged) {
        window.location.assign("/climbs");
        return;
      }
      setProfile(nextProfile);
      setIsEditing(false);
      restoreFocus();
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : "Your name could not be saved. Please try again.",
      );
    } finally {
      setIsSaving(false);
    }
  }

  const gate =
    status === "ready" && (!profile || isEditing) ? (
      <main className="profile-gate">
        <section className="profile-card" aria-labelledby="profile-heading">
          <p className="profile-kicker">A Fine Wall</p>
          <h1 id="profile-heading">{profile ? "Change user" : "What's your name?"}</h1>
          <p>Your name will appear on the climbs you set.</p>

          <form className="profile-form" onSubmit={saveProfile}>
            <label htmlFor="user-name-input">Name</label>
            <input
              autoComplete="name"
              id="user-name-input"
              maxLength={MAX_USER_LOGIN_LENGTH}
              onChange={(event) => setName(event.target.value)}
              placeholder="Your name"
              ref={inputRef}
              required
              type="text"
              value={name}
            />
            <label htmlFor="user-wall-input">Wall</label>
            <select
              id="user-wall-input"
              onChange={event => setSelectedWallId(event.target.value as WallId)}
              value={selectedWallId}
            >
              {WALLS.map(wall => <option key={wall.id} value={wall.id}>{wall.name}</option>)}
            </select>
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="profile-actions">
              {profile ? (
                <button
                  className="secondary-button"
                  disabled={isSaving}
                  onClick={cancelChangeUser}
                  type="button"
                >
                  Cancel
                </button>
              ) : null}
              <button className="primary-button" disabled={isSaving} type="submit">
                {isSaving ? "Saving..." : profile ? "Save User" : "Enter"}
              </button>
            </div>
          </form>
        </section>
      </main>
    ) : null;
  const isGateOpen = status === "loading" || gate !== null;
  const accessibleHoldColors = profile?.blindMode === true;

  return (
    <UserProfileContext.Provider
      value={{ profile, changeUser, holdColorNames: accessibleHoldColors
        ? { start: "dark green", foot: "orange" }
        : { start: "green", foot: "yellow" } }}
    >
      <div
        aria-hidden={isGateOpen ? "true" : undefined}
        className="profile-app"
        data-wall-id={wallForProfile(profile).id}
        data-hold-palette={accessibleHoldColors ? "accessible" : undefined}
        inert={isGateOpen ? true : undefined}
      >
        {children}
      </div>
      {gate}
    </UserProfileContext.Provider>
  );
}
