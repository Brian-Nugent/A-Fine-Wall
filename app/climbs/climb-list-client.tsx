"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  climbActivityKey,
  formatAverageRating,
  type ClimbActivity,
  type ClimbReference,
} from "./climb-activity";
import { climbs } from "./data";
import GradeBadge from "./climb-grade";
import {
  activeClimbFilterCount,
  buildFilteredHref,
  hasClimbFilterConstraints,
  requiresClimbActivity,
  selectVisibleClimbs,
  serializeClimbFilters,
  type ClimbFilters,
} from "./climb-filters";
import { clearSessionClimbNavigationSnapshot, writeSessionClimbNavigationSnapshot } from "./climb-navigation-snapshot";
import {
  climbListRowId,
  readClimbListPosition,
  rememberClimbListPosition,
  restoreClimbListPosition,
  type ClimbListPosition,
} from "./climb-list-position";
import {
  getClimbListState,
  matchesClimbSearch,
} from "./climb-list-state";
import type { SavedClimb } from "./saved-climbs";
import { isClimbVisibleToProfile } from "./saved-climbs";
import { loadClimbActivities } from "./send-api";
import { loadSyncedClimbs } from "./synced-climbs";
import { useActiveUser, useActiveWall } from "../user-profile-provider";
import { isAdminUser } from "../user-access";
import { useClimbLists } from "../lists/use-climb-lists";
import { DEFAULT_CLIMB_FILTERS } from "./climb-filters";
import { PULL_REFRESH_THRESHOLD } from "./pull-to-refresh-gesture";
import { usePullToRefresh } from "./use-pull-to-refresh";

function ClimbRow({
  activity,
  activityStatus,
  climb,
  href,
  rowId,
  onOpen,
}: {
  activity: ClimbActivity | null;
  activityStatus: "loading" | "ready" | "error";
  climb: Pick<
    SavedClimb,
    "name" | "grade" | "setter" | "outdated" | "rockoApproved" | "isDraft"
  >;
  href: string;
  rowId: string;
  onOpen(event: ReactMouseEvent<HTMLAnchorElement>): void;
}) {
  const { profile } = useActiveUser();
  let ratingLabel = "Rating loading";
  let ratingContent = (
    <>
      <span aria-hidden="true">&#9733;</span> &mdash;
    </>
  );
  if (activityStatus === "error") {
    ratingLabel = "Rating unavailable";
    ratingContent = <>Rating unavailable</>;
  } else if (activityStatus === "ready" && activity) {
    const average = formatAverageRating(activity.averageRating);
    ratingLabel = `Average rating ${average} out of 5 from ${activity.ratingCount} ${activity.ratingCount === 1 ? "rating" : "ratings"}`;
    ratingContent = (
      <>
        <span aria-hidden="true">&#9733;</span> {average} ({activity.ratingCount})
      </>
    );
  } else if (activityStatus === "ready") {
    ratingLabel = "No ratings yet";
    ratingContent = (
      <>
        <span aria-hidden="true">&#9734;</span> No ratings
      </>
    );
  }

  return (
    <li>
      <a className="climb-row" href={href} id={rowId} onClick={onOpen}>
        <span className="climb-row-copy">
          <strong>
            <span className="climb-name-text">{climb.name}</span>
            {climb.outdated ? (
              <span className="outdated-tag">Outdated</span>
            ) : null}
            {climb.rockoApproved ? (
              <span
                aria-label="Rocko Approved"
                className="rocko-approved-icon"
                role="img"
                title="Rocko Approved"
              />
            ) : null}
            {activity?.userRating ? (
              <span
                aria-label="Sent by you"
                className="sent-check"
                title="Sent by you"
              >
                <span aria-hidden="true">&#10003;</span>
              </span>
            ) : null}
          </strong>
          <span className="climb-row-subline">
            <span className="climb-row-setter">Set by {climb.setter}</span>
            <span aria-hidden="true">&middot;</span>
            <span aria-label={ratingLabel} className="climb-row-rating">
              {ratingContent}
            </span>
          </span>
        </span>
        <span className="climb-row-meta">
          <GradeBadge
            isDraft={climb.isDraft}
            grade={climb.grade}
            hasSends={activityStatus === "ready" && (activity?.ratingCount ?? 0) > 0}
            revealed={profile?.softMode === true || (activityStatus === "ready" && activity?.userRating != null)}
          />
          <span aria-hidden="true">&rarr;</span>
        </span>
      </a>
    </li>
  );
}

export default function ClimbListClient({
  initialFilters,
}: {
  initialFilters: ClimbFilters;
}) {
  const { profile, changeUser } = useActiveUser();
  const wall = useActiveWall();
  const lists = useClimbLists(profile?.id, Boolean(initialFilters.listId));
  const selectedList = lists.lists.find(list => list.id === initialFilters.listId);
  const listUnavailable = Boolean(initialFilters.listId && (lists.error || (lists.ready && !selectedList)));
  const clearFiltersHref = buildFilteredHref("/climbs", { ...DEFAULT_CLIMB_FILTERS, listId: initialFilters.listId });
  const [savedClimbs, setSavedClimbs] = useState<SavedClimb[]>([]);
  const [loadStatus, setLoadStatus] = useState<"loading" | "ready">(
    "loading",
  );
  const [sharedLoadFailed, setSharedLoadFailed] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [isChoosingClimb, setIsChoosingClimb] = useState(false);
  const [returnPosition, setReturnPosition] = useState<ClimbListPosition | null>(null);
  const hasRestoredPosition = useRef(false);
  const serializedFilters = serializeClimbFilters(initialFilters);
  const [refreshError, setRefreshError] = useState("");
  const refreshController = useRef<AbortController | null>(null);
  const [activityState, setActivityState] = useState<{
    profileId: string | null;
    status: "loading" | "ready" | "error";
    activities: ClimbActivity[];
  }>({ profileId: null, status: "loading", activities: [] });

  useEffect(() => {
    if (!profile?.id) return;
    let active = true;
    const profileId = profile.id;
    function loadPosition(resetSearch = false) {
      const position = readClimbListPosition(window, profileId, serializedFilters);
      queueMicrotask(() => {
        if (!active) return;
        hasRestoredPosition.current = false;
        setIsChoosingClimb(false);
        setReturnPosition(position);
        if (position || resetSearch) setSearchQuery(position?.searchQuery ?? "");
      });
    }
    function restoreCachedPage(event: PageTransitionEvent) {
      if (event.persisted) loadPosition();
    }
    loadPosition(true);
    window.addEventListener("pageshow", restoreCachedPage);
    return () => {
      active = false;
      window.removeEventListener("pageshow", restoreCachedPage);
    };
  }, [profile?.id, serializedFilters]);

  useEffect(() => {
    if (!profile) return;

    const controller = new AbortController();
    let isActive = true;
    queueMicrotask(() => {
      if (!isActive) return;
      setLoadStatus("loading");
      setSharedLoadFailed(false);
    });

    void loadSyncedClimbs(profile, window.localStorage, controller.signal)
      .then((result) => {
        if (!isActive) return;
        setSavedClimbs(result.climbs);
        setSharedLoadFailed(result.sharedUnavailable);
        setLoadStatus("ready");
      })
      .catch(() => {
        if (!isActive) return;
        setSavedClimbs([]);
        setSharedLoadFailed(true);
        setLoadStatus("ready");
      });

    return () => {
      isActive = false;
      controller.abort();
    };
  }, [profile]);

  useEffect(() => {
    if (!profile) return;
    const controller = new AbortController();
    let isActive = true;

    void loadClimbActivities(profile.id, controller.signal)
      .then((activities) => {
        if (!isActive) return;
        setActivityState({
          profileId: profile.id,
          status: "ready",
          activities,
        });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (!isActive) return;
        setActivityState({
          profileId: profile.id,
          status: "error",
          activities: [],
        });
      });

    return () => {
      isActive = false;
      controller.abort();
    };
  }, [profile]);

  const activityStatus =
    activityState.profileId === profile?.id
      ? activityState.status
      : "loading";
  const activitiesByClimb = new Map(
    (activityStatus === "ready" ? activityState.activities : []).map(
      (activity) => [climbActivityKey(activity), activity],
    ),
  );
  const needsActivityData = requiresClimbActivity(initialFilters);
  const activityOptionsUnavailable =
    needsActivityData && activityStatus === "error";
  const availableClimbs = [
    ...savedClimbs.filter(climb => isClimbVisibleToProfile(climb, profile?.id)).map((climb) => ({
      activity:
        activitiesByClimb.get(
          climbActivityKey({ climbKind: "saved", climbId: climb.id }),
        ) ?? null,
      climb,
      createdAt: climb.createdAt,
      grade: climb.grade,
      href: buildFilteredHref("/climbs/saved", initialFilters, {
        id: climb.id,
      }),
      holds: climb.holds,
      id: climb.id,
      key: `saved-${climb.id}`,
      outdated: climb.outdated === true,
      rockoApproved: climb.rockoApproved === true,
      isCircuit: climb.isCircuit === true,
      isDraft: climb.isDraft === true,
      reference: {
        climbKind: "saved",
        climbId: climb.id,
      } satisfies ClimbReference,
      setter: climb.setter,
    })),
    ...climbs.map((climb) => ({
      activity:
        activitiesByClimb.get(
          climbActivityKey({ climbKind: "demo", climbId: climb.slug }),
        ) ?? null,
      climb,
      createdAt: 0,
      grade: climb.grade,
      href: buildFilteredHref(`/climbs/${climb.slug}`, initialFilters),
      holds: climb.holds,
      id: climb.slug,
      key: `demo-${climb.slug}`,
      outdated: false,
      rockoApproved: false,
      isCircuit: false,
      isDraft: false,
      reference: {
        climbKind: "demo",
        climbId: climb.slug,
      } satisfies ClimbReference,
      setter: climb.setter,
    })),
  ];
  const allClimbs = initialFilters.listId
    ? availableClimbs.filter(entry => entry.reference.climbKind === "saved" && selectedList?.climbIds.includes(entry.id))
    : availableClimbs;
  const filteredClimbs = selectVisibleClimbs(allClimbs, initialFilters);
  const normalizedSearchQuery = searchQuery.trim();
  const hasSearchQuery = normalizedSearchQuery.length > 0;
  const searchedClimbs = filteredClimbs.filter((entry) =>
    matchesClimbSearch(entry.climb.name, searchQuery),
  );
  const currentClimbCount = allClimbs.filter(
    (entry) => !entry.outdated || entry.isDraft,
  ).length;
  const totalClimbs = initialFilters.showOutdated
    ? allClimbs.length
    : currentClimbCount;
  const hasOnlyHiddenOutdatedClimbs =
    !initialFilters.showOutdated &&
    allClimbs.length > 0 &&
    currentClimbCount === 0;
  const visibleClimbs = searchedClimbs.length;
  const activeFilterCount = activeClimbFilterCount(initialFilters);
  const hasFilterConstraints = hasClimbFilterConstraints(initialFilters);
  const isLoadingClimbs =
    Boolean(initialFilters.listId && !lists.ready && !lists.error) ||
    loadStatus === "loading" ||
    (needsActivityData && activityStatus === "loading");
  const listState = getClimbListState({
    hasActiveFilters: hasFilterConstraints || hasSearchQuery,
    isLoading: isLoadingClimbs,
    totalClimbs,
    visibleClimbs,
  });

  useEffect(() => {
    queueMicrotask(() => setRefreshError(""));
    return () => {
      refreshController.current?.abort();
      refreshController.current = null;
    };
  }, [profile]);

  const refreshClimbs = useCallback(async () => {
    if (!profile || refreshController.current) return;
    const controller = new AbortController();
    refreshController.current = controller;
    setRefreshError("");
    try {
      const [climbResult, activityResult] = await Promise.allSettled([
        loadSyncedClimbs(profile, window.localStorage, controller.signal),
        loadClimbActivities(profile.id, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      if (climbResult.status !== "fulfilled" || climbResult.value.sharedUnavailable || activityResult.status !== "fulfilled") {
        throw new Error("Refresh unavailable");
      }
      setSavedClimbs(climbResult.value.climbs);
      setSharedLoadFailed(false);
      setActivityState({ profileId: profile.id, status: "ready", activities: activityResult.value });
      clearSessionClimbNavigationSnapshot(window);
    } catch {
      if (!controller.signal.aborted) setRefreshError("Could not refresh climbs. Check your connection and pull down to try again.");
    } finally {
      if (refreshController.current === controller) refreshController.current = null;
    }
  }, [profile, setRefreshError, setSavedClimbs, setSharedLoadFailed, setActivityState]);
  const { pageRef, pullDistance, isRefreshing } = usePullToRefresh(
    refreshClimbs, Boolean(profile) && !isLoadingClimbs && activityStatus !== "loading",
  );
  const showRefreshIndicator = isRefreshing || pullDistance > 0;
  const canChooseClimb = Boolean(profile) && !isLoadingClimbs && !isRefreshing &&
    !isChoosingClimb && !listUnavailable && !activityOptionsUnavailable && visibleClimbs > 0;

  useEffect(() => {
    if (
      !returnPosition || hasRestoredPosition.current ||
      returnPosition.profileId !== profile?.id || returnPosition.filters !== serializedFilters ||
      returnPosition.searchQuery !== searchQuery ||
      isLoadingClimbs || activityStatus === "loading"
    ) return;
    const frame = requestAnimationFrame(() => {
      restoreClimbListPosition(window, returnPosition);
      hasRestoredPosition.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [returnPosition, profile?.id, serializedFilters, searchQuery, isLoadingClimbs, activityStatus]);

  function rememberClimbOrder(event: ReactMouseEvent<HTMLElement>, reference: ClimbReference) {
    if (!profile || isLoadingClimbs || activityOptionsUnavailable) return;

    writeSessionClimbNavigationSnapshot(
      window,
      profile.id,
      serializeClimbFilters(initialFilters),
      searchedClimbs.map((entry) => entry.reference),
    );
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      rememberClimbListPosition(window, {
        profileId: profile.id,
        filters: serializedFilters,
        searchQuery,
        reference,
        scrollY: window.scrollY,
        rowTop: document.getElementById(climbListRowId(reference))?.getBoundingClientRect().top ?? event.currentTarget.getBoundingClientRect().top,
      });
    }
  }

  function openLuckyClimb(event: ReactMouseEvent<HTMLButtonElement>) {
    if (!canChooseClimb) return;
    const selected = searchedClimbs[Math.floor(Math.random() * searchedClimbs.length)];
    if (!selected) return;
    setIsChoosingClimb(true);
    rememberClimbOrder(event, selected.reference);
    window.location.assign(selected.href);
  }

  function reloadClimbList(event: ReactMouseEvent<HTMLAnchorElement>) {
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
    window.location.reload();
  }

  return (
    <main className="app-page climbs-page" ref={pageRef}>
      <header className="list-header">
        <a
          className="small-brand"
          href={buildFilteredHref("/climbs", initialFilters)}
          onClick={reloadClimbList}
        >
          A Fine Wall
        </a>
        <div className="list-header-actions">
          <a className="wall-photo-link" href="/lists">My Lists</a>
          {isAdminUser(profile) ? (
            <a className="wall-photo-link" href="/wall-photo">
              Wall Setup
            </a>
          ) : null}
          <a className="set-climb-link" href="/set-climb">
            Set Climb
          </a>
        </div>
      </header>

      <div className="climb-refresh-indicator" style={{ height: isRefreshing ? PULL_REFRESH_THRESHOLD : pullDistance }}>
        {showRefreshIndicator ? (
          <div className="climb-refresh-status" role="status">
            {isRefreshing
              ? <span aria-hidden="true" className="climb-refresh-spinner" />
              : <span aria-hidden="true">&darr;</span>}
            <span>{isRefreshing ? "Refreshing climbs…" : pullDistance >= PULL_REFRESH_THRESHOLD ? "Release to refresh" : "Pull down to refresh"}</span>
          </div>
        ) : null}
      </div>

      <section
        aria-busy={isLoadingClimbs || isRefreshing ? "true" : undefined}
        aria-labelledby="climbs-heading"
      >
        <div className="section-heading">
          <div className="section-heading-copy">
            <div className="climbs-title-line">
              <h1 id="climbs-heading">Climbs</h1>
              {profile?.softMode ? <span className="soft-mode-label">soft mode enabled</span> : null}
            </div>
            <p className="active-wall-name">{wall.name}</p>
            <button
              aria-label={`Change user. Current user: ${profile?.name ?? "not selected"}`}
              className="user-switch-button"
              onClick={changeUser}
              type="button"
            >
              Using {profile?.name ?? "no user"}
            </button>
          </div>
          <div className="section-heading-tools">
            <p aria-live="polite" id="climb-search-results">
              {isLoadingClimbs
                ? "Loading climbs..."
                : hasFilterConstraints || hasSearchQuery
                ? `${visibleClimbs} of ${totalClimbs} climbs`
                : `${totalClimbs} climbs`}
            </p>
            <div
              className={`filter-pill${activeFilterCount > 0 ? " filter-pill--active" : ""}`}
            >
              {activeFilterCount > 0 ? (
                <a
                  aria-label="Clear all filters"
                  className="filter-clear-link"
                  href={clearFiltersHref}
                  title="Clear all filters"
                >
                  <span aria-hidden="true">&times;</span>
                </a>
              ) : null}
              <a
                className="filter-link"
                href={buildFilteredHref("/climbs/filter", initialFilters)}
              >
                Filter
                {activeFilterCount > 0 ? (
                  <span
                    aria-label={`${activeFilterCount} active filter groups`}
                    className="filter-link-count"
                  >
                    {activeFilterCount}
                  </span>
                ) : null}
              </a>
            </div>
          </div>
        </div>

        {initialFilters.listId ? <div className="active-list-heading"><strong>{selectedList?.name ?? "Saved list"}</strong><a href="/lists">My Lists</a><a href="/climbs">All Climbs</a></div> : null}
        {listUnavailable ? <div className="climb-sync-notice" role="alert">{lists.error || "This list is not available for your current user."} {lists.error ? <button className="text-button" onClick={lists.reload} type="button">Retry</button> : null}</div> : null}

        <div className="lucky-climb-action">
          <button
            aria-busy={isChoosingClimb || undefined}
            aria-describedby="climb-search-results"
            className="secondary-button lucky-climb-button"
            disabled={!canChooseClimb}
            onClick={openLuckyClimb}
            type="button"
          >
            {isChoosingClimb ? "Opening climb…" : "I'm Feeling Lucky"}
          </button>
        </div>

        <div aria-label="Search climbs" className="climb-search" role="search">
          <label className="sr-only" htmlFor="climb-search-input">
            Search climbs by name
          </label>
          <div className="climb-search-control">
            <input
              aria-describedby="climb-search-results"
              autoComplete="off"
              className="climb-search-input"
              enterKeyHint="search"
              id="climb-search-input"
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search climbs"
              spellCheck={false}
              type="search"
              value={searchQuery}
            />
            {searchQuery.length > 0 ? (
              <button
                aria-label="Clear climb search"
                className="climb-search-clear"
                onClick={() => setSearchQuery("")}
                type="button"
              >
                <span aria-hidden="true">&times;</span>
              </button>
            ) : null}
          </div>
        </div>

        {sharedLoadFailed ? (
          <div className="climb-sync-notice" role="status">
            Showing climbs saved on this device. Shared climbs could not be
            refreshed.
          </div>
        ) : null}

        {refreshError ? <div className="climb-sync-notice" role="status">{refreshError}</div> : null}

        {activityStatus === "error" ? (
          <div className="climb-rating-notice" role="status">
            {activityOptionsUnavailable
              ? "Difficulty, sent, rating, or ascent options could not be applied because climb activity could not be loaded. Refresh or clear those options."
              : "Ratings could not be loaded. The climb list is still available."}
          </div>
        ) : null}

        {!listUnavailable && !isLoadingClimbs && !activityOptionsUnavailable && visibleClimbs > 0 ? (
          <ul className="climb-list">
            {searchedClimbs.map((entry) => (
              <ClimbRow
                activity={entry.activity}
                activityStatus={activityStatus}
                climb={entry.climb}
                href={entry.href}
                key={entry.key}
                rowId={climbListRowId(entry.reference)}
                onOpen={(event) => rememberClimbOrder(event, entry.reference)}
              />
            ))}
          </ul>
        ) : null}

        {listUnavailable || activityOptionsUnavailable ? null : listState === "loading" ? (
          <div className="climb-filter-loading" role="status">
            Loading climbs&hellip;
          </div>
        ) : listState === "empty" && hasOnlyHiddenOutdatedClimbs ? (
          <div className="climb-filter-empty">
            <h2>No current climbs</h2>
            <p>Every saved climb uses at least one hold that has been deleted.</p>
            <a
              className="secondary-button"
              href={buildFilteredHref("/climbs", {
                ...initialFilters,
                showOutdated: true,
              })}
            >
              Show Outdated Climbs
            </a>
          </div>
        ) : listState === "empty" ? (
          <div className="climb-filter-empty">
            <h2>{initialFilters.listId ? "No climbs in this list yet" : "No climbs yet"}</h2>
            <p>{initialFilters.listId ? "Open a climb and choose “Save to list” to add it here." : "Set the first climb on this wall to get started."}</p>
            <a className="primary-button" href={initialFilters.listId ? "/climbs" : "/set-climb"}>
              {initialFilters.listId ? "Browse Climbs" : "Set Climb"}
            </a>
          </div>
        ) : listState === "filtered-empty" && hasSearchQuery ? (
          <div className="climb-filter-empty">
            <h2>No climbs match your search</h2>
            <p>
              {hasFilterConstraints
                ? "Try another climb name or adjust your active filters."
                : `No climb names contain “${normalizedSearchQuery}”.`}
            </p>
            <button
              className="secondary-button"
              onClick={() => setSearchQuery("")}
              type="button"
            >
              Clear Search
            </button>
          </div>
        ) : listState === "filtered-empty" ? (
          <div className="climb-filter-empty">
            <h2>No climbs match these filters</h2>
            <a className="secondary-button" href={clearFiltersHref}>
              Clear Filters
            </a>
          </div>
        ) : null}
      </section>
    </main>
  );
}
