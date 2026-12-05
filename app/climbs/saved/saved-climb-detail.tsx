"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  ClimbRequestError,
  deleteClimb,
  loadClimb,
  setRockoApproval,
} from "../climb-api";
import {
  climbActivityKey,
  type ClimbActivity,
  type ClimbReference,
} from "../climb-activity";
import {
  readSavedClimbs,
  removeSavedClimb,
  persistSavedClimbs,
  isClimbVisibleToProfile,
  type SavedClimb,
} from "../saved-climbs";
import {
  loadWallHolds,
  resolveSavedHold,
  type WallHold,
} from "../wall-holds";
import WallPhoto from "../wall-photo";
import HoldOutlines from "../hold-outlines";
import CircuitHoldNumbers from "../circuit-hold-numbers";
import ClimbPhotoNavigation from "../climb-photo-navigation";
import SaveToList from "../../lists/save-to-list";
import { loadClimbLists } from "../../lists/list-api";
import ClimbActivityPanel from "../climb-activity-panel";
import { ClimbActivityProvider, ClimbDetailGrade } from "../climb-activity-context";
import {
  buildFilteredHref,
  requiresClimbActivity,
  selectVisibleClimbs,
  serializeClimbFilters,
  type ClimbFilters,
} from "../climb-filters";
import {
  adjacentClimbReferencesInOrder,
  clearSessionClimbNavigationSnapshot,
  readSessionClimbNavigationSnapshot,
  type NavigationClimbReference,
} from "../climb-navigation-snapshot";
import { loadClimbActivities } from "../send-api";
import { readClimbListPosition, rememberClimbListPosition } from "../climb-list-position";
import { loadSyncedClimbs } from "../synced-climbs";
import { canManageClimb, isAdminUser } from "../../user-access";
import { useActiveUser } from "../../user-profile-provider";

type ClimbNavigationTarget = {
  href: string;
  reference: NavigationClimbReference;
};

type NavigationState = {
  entries: readonly NavigationClimbReference[];
  filters: string;
  profileId: string | null;
};

function navigationHref(
  reference: ClimbReference | null,
  filters: ClimbFilters,
) {
  if (!reference) return null;
  return reference.climbKind === "saved"
    ? buildFilteredHref("/climbs/saved", filters, {
        id: reference.climbId,
      })
    : buildFilteredHref(`/climbs/${reference.climbId}`, filters);
}

function navigationTarget(
  reference: NavigationClimbReference | null,
  filters: ClimbFilters,
): ClimbNavigationTarget | null {
  const href = navigationHref(reference, filters);
  return reference && href ? { href, reference } : null;
}

function readBrowserClimb(climbId: string, profileId?: string) {
  try {
    return (
      readSavedClimbs(window.localStorage).find(
        (item) => item.id === climbId && isClimbVisibleToProfile(item, profileId),
      ) ?? null
    );
  } catch {
    return null;
  }
}

async function loadClimbWithBrowserFallback(climbId: string, profileId?: string) {
  const browserClimb = readBrowserClimb(climbId, profileId);

  try {
    return (await loadClimb(climbId, undefined, profileId)) ?? browserClimb;
  } catch (error) {
    if (error instanceof ClimbRequestError && error.status === 410) {
      try {
        removeSavedClimb(window.localStorage, climbId);
      } catch {
        // The durable tombstone still prevents this copy from returning.
      }
      return null;
    }
    if (browserClimb) return browserClimb;
    throw error;
  }
}

function DetailShell({
  backHref,
  children,
  endAction,
  status,
}: {
  backHref: string;
  children: ReactNode;
  endAction?: ReactNode;
  status?: string;
}) {
  const [isLeaving, setIsLeaving] = useState(false);

  function leaveForClimbs(event: ReactMouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    event.preventDefault();
    if (isLeaving) return;
    setIsLeaving(true);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => window.location.assign(backHref));
    });
  }

  return (
    <main className="app-page detail-page">
      <header className="detail-header">
        <a
          aria-busy={isLeaving ? "true" : undefined}
          aria-disabled={isLeaving ? "true" : undefined}
          className={`back-link${isLeaving ? " back-link--loading" : ""}`}
          href={backHref}
          onClick={leaveForClimbs}
        >
          {isLeaving ? (
            <>
              <span aria-hidden="true" className="back-link-spinner" />
              Loading climbs&hellip;
            </>
          ) : (
            <>
              <span aria-hidden="true">&larr;</span>
              Climbs
            </>
          )}
        </a>
        {endAction ?? (status ? <span>{status}</span> : null)}
      </header>
      {children}
    </main>
  );
}

function ClimbOptions({
  canChangeApproval,
  canManage,
  climbId,
  editHref,
  isApproving,
  isDeleting,
  isNavigating,
  onChangeApproval,
  onDelete,
  rockoApproved,
}: {
  canChangeApproval: boolean;
  canManage: boolean;
  climbId: string;
  editHref: string;
  isApproving: boolean;
  isDeleting: boolean;
  isNavigating: boolean;
  onChangeApproval(rockoApproved: boolean): void;
  onDelete(): void;
  rockoApproved: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [showLists, setShowLists] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const saveListButtonRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!isOpen) return;

    function closeFromOutside(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !containerRef.current?.contains(event.target)
      ) {
        setIsOpen(false);
      }
    }

    function closeWithEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setIsOpen(false);
      buttonRef.current?.focus();
    }

    document.addEventListener("pointerdown", closeFromOutside);
    document.addEventListener("keydown", closeWithEscape);
    return () => {
      document.removeEventListener("pointerdown", closeFromOutside);
      document.removeEventListener("keydown", closeWithEscape);
    };
  }, [isOpen]);

  const approvalActionLabel = isApproving
    ? rockoApproved
      ? "Removing Rocko's Approval…"
      : "Giving Rocko's Approval…"
    : rockoApproved
      ? "Remove Rocko's Approval"
      : "Give Rocko's Approval";

  return (
    <div className="climb-options" ref={containerRef}>
      <button
        aria-controls={popoverId}
        aria-expanded={isOpen}
        aria-label="Climb options"
        className="climb-options-button"
        disabled={isApproving || isDeleting || isNavigating}
        onClick={() => {
          setShowLists(false);
          setIsOpen((current) => !current);
        }}
        ref={buttonRef}
        type="button"
      >
        <span aria-hidden="true">&#8942;</span>
      </button>
      {isOpen ? (
        <div
          className={`climb-options-popover${showLists ? " climb-options-popover--lists" : ""}`}
          id={popoverId}
        >
          {showLists ? (
            <SaveToList
              climbId={climbId}
              onBack={() => {
                setShowLists(false);
                requestAnimationFrame(() => saveListButtonRef.current?.focus());
              }}
            />
          ) : (
            <>
              <button
                className="climb-option"
                onClick={() => setShowLists(true)}
                ref={saveListButtonRef}
                type="button"
              >
                Save to list
              </button>
              {canChangeApproval ? (
                <button
                  className="climb-option"
                  disabled={isApproving || isDeleting || isNavigating}
                  onClick={() => {
                    setIsOpen(false);
                    onChangeApproval(!rockoApproved);
                  }}
                  type="button"
                >
                  {approvalActionLabel}
                </button>
              ) : null}
              {canManage ? (
                <>
                  <a
                    aria-disabled={isNavigating ? "true" : undefined}
                    className="climb-option"
                    href={editHref}
                    onClick={(event) => {
                      if (isNavigating) event.preventDefault();
                    }}
                    tabIndex={isNavigating ? -1 : undefined}
                  >
                    Edit climb
                  </a>
                  <button
                    className="climb-option climb-option--delete"
                    disabled={isApproving || isDeleting || isNavigating}
                    onClick={() => {
                      setIsOpen(false);
                      onDelete();
                    }}
                    type="button"
                  >
                    {isDeleting ? "Deleting…" : "Delete climb"}
                  </button>
                </>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

export default function SavedClimbDetail({
  backHref,
  climbId,
  filters,
  initialClimb,
}: {
  backHref: string;
  climbId: string;
  filters: ClimbFilters;
  initialClimb?: SavedClimb;
}) {
  const { profile, holdColorNames } = useActiveUser();
  const [activeClimbId, setActiveClimbId] = useState(climbId);
  const [climb, setClimb] = useState<SavedClimb | null | undefined>(
    initialClimb,
  );
  const [wallHolds, setWallHolds] = useState<WallHold[]>([]);
  const [navigationState, setNavigationState] = useState<NavigationState>({
    entries: [],
    filters: "",
    profileId: null,
  });
  const [isNavigating, setIsNavigating] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isApproving, setIsApproving] = useState(false);
  const [actionError, setActionError] = useState("");
  const activeClimbIdRef = useRef(climbId);
  const climbCacheRef = useRef<Map<string, SavedClimb | null>>(
    new Map(initialClimb ? [[`${profile?.id ?? ""}:${climbId}`, initialClimb]] : []),
  );
  const pendingClimbLoadsRef = useRef<
    Map<string, Promise<SavedClimb | null>>
  >(new Map());
  const transitionTokenRef = useRef(0);
  const isNavigatingRef = useRef(false);

  const removeUnavailableClimbFromNavigation = useCallback(
    (unavailableClimbId: string) => {
      setNavigationState((current) => ({
        ...current,
        entries: current.entries.filter(
          (entry) =>
            entry.climbKind !== "saved" ||
            entry.climbId !== unavailableClimbId,
        ),
      }));
      clearSessionClimbNavigationSnapshot(window);
    },
    [],
  );

  const ensureClimbCached = useCallback((targetClimbId: string) => {
    const cacheKey = `${profile?.id ?? ""}:${targetClimbId}`;
    if (climbCacheRef.current.has(cacheKey)) {
      return Promise.resolve(
        climbCacheRef.current.get(cacheKey) ?? null,
      );
    }

    const pending = pendingClimbLoadsRef.current.get(cacheKey);
    if (pending) return pending;

    const request = loadClimbWithBrowserFallback(targetClimbId, profile?.id)
      .then((loadedClimb) => {
        climbCacheRef.current.set(cacheKey, loadedClimb);
        pendingClimbLoadsRef.current.delete(cacheKey);
        return loadedClimb;
      })
      .catch((error: unknown) => {
        pendingClimbLoadsRef.current.delete(cacheKey);
        throw error;
      });
    pendingClimbLoadsRef.current.set(cacheKey, request);
    return request;
  }, [profile?.id]);

  useEffect(() => {
    if (initialClimb) return;

    let isActive = true;
    void ensureClimbCached(climbId)
      .then((loadedClimb) => {
        if (isActive && activeClimbIdRef.current === climbId) {
          setClimb(loadedClimb);
        }
      })
      .catch(() => {
        // Keep the quiet preparing state if neither shared nor local data loads.
      });

    return () => {
      isActive = false;
    };
  }, [climbId, ensureClimbCached, initialClimb]);

  useEffect(() => {
    const controller = new AbortController();
    loadWallHolds(controller.signal)
      .then(setWallHolds)
      .catch(() => {
        // Coordinate snapshots keep the climb view usable if spots are offline.
      });
    return () => controller.abort();
  }, []);

  const serializedFilters = serializeClimbFilters(filters);

  useEffect(() => {
    if (!profile?.id || climb?.id !== activeClimbId || !isClimbVisibleToProfile(climb, profile.id)) return;
    const position = readClimbListPosition(window, profile.id, serializedFilters) ?? {
      profileId: profile.id,
      filters: serializedFilters,
      searchQuery: "",
      scrollY: 0,
      rowTop: 0,
    };
    function rememberViewedClimb() {
      rememberClimbListPosition(window, {
        ...position,
        reference: { climbKind: "saved", climbId: activeClimbId },
      });
    }
    rememberViewedClimb();
    // Also re-arm restoration when leaving a detail page revived by browser Back/Forward.
    window.addEventListener("pagehide", rememberViewedClimb);
    return () => window.removeEventListener("pagehide", rememberViewedClimb);
  }, [activeClimbId, climb, profile?.id, serializedFilters]);

  useEffect(() => {
    let isActive = true;
    queueMicrotask(() => {
      if (isActive) setIsNavigating(false);
    });
    return () => {
      isActive = false;
      transitionTokenRef.current += 1;
      isNavigatingRef.current = false;
    };
  }, [profile?.id, serializedFilters]);

  useEffect(() => {
    if (!profile) return;

    const snapshot = readSessionClimbNavigationSnapshot(
      window,
      profile.id,
      serializedFilters,
    );
    const snapshotAdjacent = snapshot
      ? adjacentClimbReferencesInOrder(snapshot.entries, {
          climbKind: "saved",
          climbId,
        })
      : null;
    if (snapshot && snapshotAdjacent !== null) {
      let isActive = true;
      queueMicrotask(() => {
        if (!isActive) return;
        setNavigationState({
          entries: snapshot.entries,
          filters: serializedFilters,
          profileId: profile.id,
        });
      });
      return () => {
        isActive = false;
      };
    }

    const controller = new AbortController();
    let isActive = true;
    const needsActivity = requiresClimbActivity(filters);
    const syncedClimbsRequest = loadSyncedClimbs(
      profile,
      window.localStorage,
      controller.signal,
    );
    const activitiesRequest: Promise<ClimbActivity[]> = needsActivity
      ? loadClimbActivities(profile.id, controller.signal)
      : Promise.resolve([]);

    const listsRequest = filters.listId ? loadClimbLists(profile.id, controller.signal) : Promise.resolve([]);
    Promise.all([syncedClimbsRequest, activitiesRequest, listsRequest])
      .then(([syncedClimbs, activities, lists]) => {
        if (!isActive) return;

        const activitiesByClimb = new Map(
          activities.map((activity) => [
            climbActivityKey(activity),
            activity,
          ]),
        );
        const visibleClimbs = selectVisibleClimbs(
          syncedClimbs.climbs.filter(item => !filters.listId || lists.find(list => list.id === filters.listId)?.climbIds.includes(item.id)).map((item) => ({
            ...item,
            activity:
              activitiesByClimb.get(
                climbActivityKey({
                  climbKind: "saved",
                  climbId: item.id,
                }),
              ) ?? null,
          })),
          filters,
        );

        setNavigationState({
          entries: visibleClimbs.map((item) => ({
            climbKind: "saved",
            climbId: item.id,
          })),
          filters: serializedFilters,
          profileId: profile.id,
        });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (isActive) {
          setNavigationState({
            entries: [],
            filters: serializedFilters,
            profileId: profile.id,
          });
        }
      });

    return () => {
      isActive = false;
      controller.abort();
    };
  }, [climbId, filters, profile, serializedFilters]);

  const navigationEntries =
    navigationState.profileId === profile?.id &&
    navigationState.filters === serializedFilters
      ? navigationState.entries
      : [];
  const adjacentReferences = adjacentClimbReferencesInOrder(
    navigationEntries,
    { climbKind: "saved", climbId: activeClimbId },
  );
  const navigationTargets = {
    previous: navigationTarget(adjacentReferences?.previous ?? null, filters),
    next: navigationTarget(adjacentReferences?.next ?? null, filters),
  };
  const previousSavedId =
    navigationTargets.previous?.reference.climbKind === "saved"
      ? navigationTargets.previous.reference.climbId
      : null;
  const nextSavedId =
    navigationTargets.next?.reference.climbKind === "saved"
      ? navigationTargets.next.reference.climbId
      : null;

  useEffect(() => {
    for (const targetClimbId of [previousSavedId, nextSavedId]) {
      if (!targetClimbId) continue;
      void ensureClimbCached(targetClimbId)
        .then((loadedClimb) => {
          if (!loadedClimb) {
            removeUnavailableClimbFromNavigation(targetClimbId);
          }
        })
        .catch(() => {
          // Clicking the arrow retries if an eager load fails.
        });
    }
  }, [
    ensureClimbCached,
    nextSavedId,
    previousSavedId,
    removeUnavailableClimbFromNavigation,
  ]);

  const transitionToTarget = useCallback(async (
    target: ClimbNavigationTarget,
  ) => {
    if (target.reference.climbKind !== "saved") {
      window.location.assign(target.href);
      return;
    }
    if (
      target.reference.climbId === activeClimbIdRef.current ||
      isNavigatingRef.current ||
      isDeleting ||
      isApproving
    ) {
      return;
    }

    const transitionToken = transitionTokenRef.current + 1;
    transitionTokenRef.current = transitionToken;
    isNavigatingRef.current = true;
    setIsNavigating(true);

    try {
      const nextClimb = await ensureClimbCached(target.reference.climbId);
      if (transitionTokenRef.current !== transitionToken) return;
      if (!nextClimb || nextClimb.id !== target.reference.climbId) {
        removeUnavailableClimbFromNavigation(target.reference.climbId);
        return;
      }

      try {
        // Keep the visible climb URL canonical without adding shallow entries
        // that would compete with Vinext's router during Back/Forward traversal.
        window.history.replaceState(window.history.state, "", target.href);
      } catch {
        window.location.assign(target.href);
        return;
      }

      activeClimbIdRef.current = nextClimb.id;
      setActiveClimbId(nextClimb.id);
      setClimb(nextClimb);
      setActionError("");
      setIsDeleting(false);
      setIsApproving(false);
    } catch {
      if (transitionTokenRef.current !== transitionToken) return;
      window.location.assign(target.href);
    } finally {
      if (transitionTokenRef.current === transitionToken) {
        isNavigatingRef.current = false;
        setIsNavigating(false);
      }
    }
  }, [
    ensureClimbCached,
    isApproving,
    isDeleting,
    removeUnavailableClimbFromNavigation,
  ]);

  function navigateToClimb(direction: "previous" | "next") {
    const target = navigationTargets[direction];
    if (target) void transitionToTarget(target);
  }

  async function handleDeleteClimb(climbToDelete: SavedClimb) {
    if (isNavigatingRef.current) return;
    if (!profile || !canManageClimb(profile, climbToDelete.setter)) {
      setActionError("You can only delete climbs you set.");
      return;
    }

    if (
      !window.confirm(
        `Delete “${climbToDelete.name}”? This removes it from every device and cannot be undone.`,
      )
    ) {
      return;
    }

    setIsDeleting(true);
    setActionError("");
    try {
      await deleteClimb(climbToDelete.id, profile.id);
      try {
        removeSavedClimb(window.localStorage, climbToDelete.id);
      } catch {
        // The durable deletion prevents a stale browser copy from returning.
      }
      clearSessionClimbNavigationSnapshot(window);
      window.location.replace(backHref);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "This climb could not be deleted. Please try again.",
      );
      setIsDeleting(false);
    }
  }

  async function handleSetRockoApproval(
    climbToUpdate: SavedClimb,
    rockoApproved: boolean,
  ) {
    if (isNavigatingRef.current) return;
    if (!profile || !isAdminUser(profile)) {
      setActionError("Only Admin can change Rocko's approval.");
      return;
    }

    setIsApproving(true);
    setActionError("");
    try {
      const updatedClimb = await setRockoApproval(
        climbToUpdate.id,
        profile.id,
        rockoApproved,
      );
      climbCacheRef.current.set(`${profile.id}:${updatedClimb.id}`, updatedClimb);
      if (activeClimbIdRef.current === updatedClimb.id) {
        setClimb(updatedClimb);
      }
      try {
        const browserClimbs = readSavedClimbs(window.localStorage);
        if (browserClimbs.some((item) => item.id === updatedClimb.id)) {
          persistSavedClimbs(
            window.localStorage,
            browserClimbs.map((item) =>
              item.id === updatedClimb.id
                ? {
                    ...item,
                    ...updatedClimb,
                  }
                : item,
            ),
          );
        }
      } catch {
        // The shared database remains the durable source of approval.
      }
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "Rocko's approval could not be changed. Please try again.",
      );
    } finally {
      setIsApproving(false);
    }
  }

  if (climb === undefined) {
    return (
      <DetailShell backHref={backHref}>
        <p aria-live="polite" className="sr-only">
          Preparing the selected climb.
        </p>
      </DetailShell>
    );
  }

  if (climb === null || !isClimbVisibleToProfile(climb, profile?.id)) {
    return (
      <DetailShell backHref={backHref} status="Not found">
        <div className="empty-state">
          <h1>Climb not found</h1>
          <p>This climb may have been removed or is temporarily unavailable.</p>
          <a className="primary-button" href={backHref}>
            View Climbs
          </a>
        </div>
      </DetailShell>
    );
  }

  const resolvedHolds = climb.holds.map((hold) =>
    resolveSavedHold(hold, wallHolds),
  );
  const startCount = resolvedHolds.filter((hold) => hold.role === "start").length;
  const handCount = resolvedHolds.filter((hold) => hold.role === "hand").length;
  const footCount = resolvedHolds.filter((hold) => hold.role === "foot").length;
  const finishCount = resolvedHolds.filter((hold) => hold.role === "finish").length;
  const editHref = buildFilteredHref("/set-climb", filters, {
    edit: climb.id,
  });
  const canManage = canManageClimb(profile, climb.setter);
  const canChangeApproval = isAdminUser(profile) && !climb.isDraft;

  return (
    <DetailShell
      backHref={backHref}
      endAction={
        <ClimbOptions
          canChangeApproval={canChangeApproval}
          canManage={canManage}
          climbId={climb.id}
          editHref={editHref}
          isApproving={isApproving}
          isDeleting={isDeleting}
          isNavigating={isNavigating}
          key={climb.id}
          onChangeApproval={(rockoApproved) =>
            handleSetRockoApproval(climb, rockoApproved)
          }
          onDelete={() => handleDeleteClimb(climb)}
          rockoApproved={Boolean(climb.rockoApproved)}
        />
      }
    >
      <ClimbActivityProvider reference={{ climbKind: "saved", climbId: climb.id }}>
        <section aria-labelledby="climb-name">
          <div className="detail-title">
            <div className="detail-title-line">
              <div className="detail-name-and-setter">
                <h1 id="climb-name">{climb.name}</h1>
                <p className="climb-setter">Set by {climb.setter}</p>
              </div>
              <ClimbDetailGrade className="detail-grade" grade={climb.grade} isDraft={climb.isDraft} />
            </div>
            {climb.description ? <p className="climb-description">{climb.description}</p> : null}
            <div className="detail-meta-line">
              <div className="detail-status-tags">
                {climb.outdated ? (
                  <span className="outdated-tag">Outdated</span>
                ) : null}
                <span
                  className="rocko-approved-tag"
                  aria-hidden={!climb.rockoApproved}
                >
                  Rocko Approved
                </span>
              </div>
            </div>
          </div>

          {climb.isDraft ? <p className="climb-sync-notice" role="status">Only you can see this draft. Choose Edit Climb to continue setting or publish it.</p> : null}
          {climb.outdated ? (
            <div className="climb-outdated-notice" role="status">
              <strong>This climb is outdated</strong>
              <span>
                At least one hold used by this climb has been deleted from the
                current wall setup.
              </span>
            </div>
          ) : null}

          {actionError ? (
            <p className="form-error climb-action-error" role="alert">
              {actionError}
            </p>
          ) : null}

          <figure className="wall-map wall-map--route">
            <WallPhoto
              className="wall-photo"
              alt="Climbing wall with the route holds marked"
              highlightedHolds={resolvedHolds}
              draggable={false}
              width="1086"
              height="1448"
            />
            <HoldOutlines holds={resolvedHolds} />
            {resolvedHolds.map((hold, index) => hold.outline ? null : (
              <span
                aria-hidden="true"
                className={`hold-marker hold-marker--${hold.role}`}
                key={hold.holdId || `${hold.x}-${hold.y}-${index}`}
                style={{
                  left: `${hold.x}%`,
                  top: `${hold.y}%`,
                  width: `${hold.size}%`,
                }}
              />
            ))}
            <CircuitHoldNumbers holds={resolvedHolds} enabled={climb.isCircuit === true} />
            <ClimbPhotoNavigation
              hasPrevious={navigationTargets.previous !== null}
              hasNext={navigationTargets.next !== null}
              busy={isNavigating || isDeleting || isApproving}
              onNavigate={navigateToClimb}
            />
            <figcaption className="sr-only">
              {climb.name} uses {startCount} {holdColorNames.start}-outlined start{" "}
              {startCount === 1 ? "hold" : "holds"}, {handCount} blue-outlined
              climbing {handCount === 1 ? "hold" : "holds"}, {footCount}{" "}
              {holdColorNames.foot}-outlined {footCount === 1 ? "foothold" : "footholds"}, and{" "}
              {finishCount} red-outlined finish{" "}
              {finishCount === 1 ? "hold" : "holds"}.
              {climb.isCircuit ? " Follow the numbered blue handholds in order for this circuit." : ""}
            </figcaption>
          </figure>

          {!climb.isDraft ? <ClimbActivityPanel
            filters={filters}
            reference={{ climbKind: "saved", climbId: climb.id }}
          /> : null}
        </section>
      </ClimbActivityProvider>
    </DetailShell>
  );
}
