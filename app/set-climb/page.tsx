"use client";

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ClimbRequestError,
  loadClimb,
  saveClimb as saveClimbToApp,
  updateClimb as updateClimbInApp,
} from "../climbs/climb-api";
import {
  buildFilteredHref,
  parseClimbFilters,
} from "../climbs/climb-filters";
import { clearSessionClimbNavigationSnapshot } from "../climbs/climb-navigation-snapshot";
import { MAX_CLIMB_DESCRIPTION_LENGTH } from "../climbs/climb-description";
import {
  CLIMB_GRADES,
  nextSavedHoldRole,
  persistSavedClimb,
  isClimbVisibleToProfile,
  type SavedClimb,
  type SavedHoldRole,
} from "../climbs/saved-climbs";
import {
  loadWallHoldMap,
  type WallHold,
  type WallHoldMap,
} from "../climbs/wall-holds";
import { useActiveUser, useActiveWall } from "../user-profile-provider";
import { canManageClimb, isAdminUser } from "../user-access";
import WallPhoto from "../climbs/wall-photo";
import HoldOutlines from "../climbs/hold-outlines";
import CircuitHoldNumbers from "../climbs/circuit-hold-numbers";
import { hasCompleteCircuitSequence, missingCircuitOrders, nextCircuitOrder, setCircuitHolds } from "../climbs/climb-circuits";
import { findHoldAtPoint } from "../climbs/hold-geometry";

type DraftHold = {
  holdId: string;
  role: SavedHoldRole;
  circuitOrder?: number;
};

const MAX_LEGACY_HOLD_MATCH_DISTANCE = 3;
const MIN_LEGACY_HOLD_MATCH_GAP = 0.75;
const ratings = [1, 2, 3, 4, 5] as const;

function restoreDraftHolds(
  climb: SavedClimb,
  wallHolds: readonly WallHold[],
): DraftHold[] | null {
  const wallHoldsById = new Map(wallHolds.map((hold) => [hold.id, hold]));
  const usedIds = new Set<string>();
  const restored: DraftHold[] = [];

  for (const climbHold of climb.holds) {
    const savedSpot = climbHold.holdId
      ? wallHoldsById.get(climbHold.holdId)
      : undefined;
    if (savedSpot && !usedIds.has(savedSpot.id)) {
      usedIds.add(savedSpot.id);
      restored.push({ holdId: savedSpot.id, role: climbHold.role, circuitOrder: climbHold.circuitOrder });
      continue;
    }

    const matches = wallHolds
      .filter((hold) => !usedIds.has(hold.id))
      .map((hold) => ({
        hold,
        distance: Math.hypot(hold.x - climbHold.x, hold.y - climbHold.y),
      }))
      .sort((left, right) => left.distance - right.distance);
    const match = matches[0];
    const runnerUp = matches[1];
    if (
      !match ||
      match.distance > MAX_LEGACY_HOLD_MATCH_DISTANCE ||
      (runnerUp &&
        runnerUp.distance - match.distance < MIN_LEGACY_HOLD_MATCH_GAP)
    ) {
      return null;
    }

    usedIds.add(match.hold.id);
    restored.push({ holdId: match.hold.id, role: climbHold.role, circuitOrder: climbHold.circuitOrder });
  }

  return restored;
}

function makeClimbId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export default function SetClimbPage() {
  const { profile, holdColorNames } = useActiveUser();
  const wall = useActiveWall();
  const footholdArticle = holdColorNames.foot === "orange" ? "an" : "a";
  const holdRoleAccessibleLabels: Record<SavedHoldRole, string> = {
    hand: "Blue climbing hold",
    foot: `${holdColorNames.foot.replace(/^./, first => first.toUpperCase())} foothold`,
    start: `${holdColorNames.start.replace(/^./, first => first.toUpperCase())} start hold`,
    finish: "Red finish hold",
  };
  const holdRoleActions: Record<SavedHoldRole, string> = {
    hand: "add it as a blue climbing hold",
    foot: `make it ${footholdArticle} ${holdColorNames.foot} foothold`,
    start: `make it a ${holdColorNames.start} start`,
    finish: "make it a red finish",
  };
  const [editId, setEditId] = useState<string | null>(null);
  const [editingClimb, setEditingClimb] = useState<SavedClimb | null>(null);
  const [editLoadStatus, setEditLoadStatus] = useState<
    "loading" | "ready" | "not-found" | "error"
  >("loading");
  const [editLoadError, setEditLoadError] = useState("");
  const [backHref, setBackHref] = useState("/climbs");
  const [step, setStep] = useState<"holds" | "details">("holds");
  const [wallHolds, setWallHolds] = useState<WallHold[]>([]);
  const [wallRevision, setWallRevision] = useState<number | null>(null);
  const [holdMapStatus, setHoldMapStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [selectedHolds, setSelectedHolds] = useState<DraftHold[]>([]);
  const [isCircuit, setIsCircuit] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [grade, setGrade] = useState("");
  const [logSend, setLogSend] = useState(false);
  const [rating, setRating] = useState(0);
  const [ratingError, setRatingError] = useState("");
  const [nameError, setNameError] = useState("");
  const [gradeError, setGradeError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [hasSaveConflict, setHasSaveConflict] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const gradeSelectRef = useRef<HTMLSelectElement>(null);
  const firstRatingRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!profile) return;

    const controller = new AbortController();
    const searchParams = new URLSearchParams(window.location.search);
    const requestedEditId = searchParams.get("edit")?.trim() || null;
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      setEditId(requestedEditId);
      setBackHref(
        buildFilteredHref("/climbs", parseClimbFilters(searchParams)),
      );
    });

    async function loadEditor() {
      let wallMap: WallHoldMap;
      try {
        wallMap = await loadWallHoldMap(controller.signal);
        setWallHolds(wallMap.holds);
        setWallRevision(wallMap.updatedAt);
        setHoldMapStatus("ready");
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setHoldMapStatus("error");
        if (requestedEditId) {
          setEditLoadError("The wall hold spots could not be loaded for editing.");
          setEditLoadStatus("error");
        }
        return;
      }

      if (!requestedEditId) {
        setEditLoadStatus("ready");
        return;
      }

      try {
        const savedClimb = await loadClimb(requestedEditId, controller.signal, profile?.id);
        if (!savedClimb) {
          setEditLoadStatus("not-found");
          return;
        }
        if (!canManageClimb(profile, savedClimb.setter)) {
          setEditLoadError("You can only edit climbs you set.");
          setEditLoadStatus("error");
          return;
        }

        const restoredHolds = restoreDraftHolds(savedClimb, wallMap.holds);
        if (!restoredHolds) {
          setEditLoadError(
            "This climb uses an older hold layout that cannot be matched safely. Adjust the preset hold spots and try again.",
          );
          setEditLoadStatus("error");
          return;
        }

        setEditingClimb(savedClimb);
        setIsCircuit(savedClimb.isCircuit === true);
        setSelectedHolds(restoredHolds);
        setName(savedClimb.name);
        setDescription(savedClimb.description ?? "");
        setGrade(savedClimb.setterGrade ?? savedClimb.grade);
        setEditLoadStatus("ready");
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setEditLoadError(
          error instanceof Error
            ? error.message
            : "This climb could not be loaded for editing.",
        );
        setEditLoadStatus("error");
      }
    }

    void loadEditor();

    return () => controller.abort();
  }, [profile]);

  function cycleHold(holdId: string) {
    setSelectedHolds((current) => {
      const selected = current.find((hold) => hold.holdId === holdId);
      if (!selected) return [...current, {
        holdId, role: "hand",
        ...(isCircuit ? { circuitOrder: nextCircuitOrder(current) } : {}),
      }];

      return current.flatMap((hold) => {
        if (hold.holdId !== holdId) return [hold];
        const nextRole = nextSavedHoldRole(selected.role);
        return nextRole ? [{ holdId: hold.holdId, role: nextRole }] : [];
      });
    });
  }

  function chooseNearestHold(event: ReactMouseEvent<HTMLButtonElement>) {
    if (event.detail === 0 || holdMapStatus !== "ready") return;

    const bounds = event.currentTarget.getBoundingClientRect();
    const clientX = event.clientX - bounds.left;
    const clientY = event.clientY - bounds.top;
    const nearest = findHoldAtPoint(wallHolds, clientX, clientY, bounds.width, bounds.height);
    if (nearest) cycleHold(nearest.id);
  }

  const startCount = selectedHolds.filter(
    (hold) => hold.role === "start",
  ).length;
  const footCount = selectedHolds.filter(
    (hold) => hold.role === "foot",
  ).length;
  const finishCount = selectedHolds.filter(
    (hold) => hold.role === "finish",
  ).length;
  const missingNumbers = isCircuit ? missingCircuitOrders(selectedHolds) : [];
  const canFinish = startCount > 0 && finishCount > 0 &&
    (!isCircuit || hasCompleteCircuitSequence(selectedHolds));

  async function saveClimb(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSaving) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const isDraft = submitter instanceof HTMLButtonElement && submitter.value === "draft";
    setSaveError("");
    setHasSaveConflict(false);

    const trimmedName = name.trim();
    const nextNameError = trimmedName ? "" : "Please enter a name.";
    const nextGradeError = grade ? "" : "Please select a grade.";
    const nextRatingError = !isDraft && !editingClimb && logSend && rating === 0
      ? "Choose a star rating to log your send."
      : "";
    setNameError(nextNameError);
    setGradeError(nextGradeError);
    setRatingError(nextRatingError);

    if (nextNameError || nextGradeError || nextRatingError) {
      if (nextNameError) {
        nameInputRef.current?.focus();
      } else if (nextGradeError) {
        gradeSelectRef.current?.focus();
      } else {
        firstRatingRef.current?.focus();
      }
      return;
    }

    if (
      !profile ||
      (editingClimb && !canManageClimb(profile, editingClimb.setter)) ||
      !canFinish ||
      wallRevision === null
    ) {
      return;
    }

    const climb: SavedClimb = {
      id: editingClimb?.id ?? makeClimbId(),
      name: trimmedName,
      description: description.trim(),
      grade,
      isDraft,
      ...(isDraft ? { draftOwnerId: profile.id } : {}),
      ...(isCircuit ? { isCircuit: true } : {}),
      setter: editingClimb?.setter ?? profile.name,
      profileId: editingClimb?.profileId ?? profile.id,
      createdAt: editingClimb?.createdAt ?? Date.now(),
      holds: selectedHolds.flatMap((selection) => {
        const hold = wallHolds.find((item) => item.id === selection.holdId);
        return hold
          ? [{
              holdId: hold.id,
              x: hold.x,
              y: hold.y,
              size: hold.size,
              ...(hold.outline ? { outline: hold.outline } : {}),
              role: selection.role,
              ...(selection.circuitOrder !== undefined ? { circuitOrder: selection.circuitOrder } : {}),
            }]
          : [];
      }),
    };

    setIsSaving(true);
    try {
      const savedClimb = editingClimb
        ? await updateClimbInApp(climb, wallRevision, profile.id)
        : await saveClimbToApp(climb, wallRevision, profile.id, {
            sendRating: !isDraft && logSend ? rating : undefined,
          });
      try {
        persistSavedClimb(window.localStorage, {
          ...savedClimb,
          profileId: profile.id,
        });
      } catch {
        // The durable app copy was saved; the browser copy is only a fallback.
      }
      clearSessionClimbNavigationSnapshot(window);
      window.location.assign(
        buildFilteredHref(
          "/climbs/saved",
          parseClimbFilters(new URLSearchParams(window.location.search)),
          { id: savedClimb.id },
        ),
      );
    } catch (error) {
      setHasSaveConflict(
        error instanceof ClimbRequestError &&
          error.status === 409 &&
          /wall spots changed/i.test(error.message),
      );
      setSaveError(
        error instanceof Error
          ? error.message
          : "This climb could not be saved. Please try again.",
      );
      setIsSaving(false);
    }
  }

  function reloadWall() {
    if (
      !window.confirm(
        "Reload the latest wall spots? This unsaved climb draft will be discarded.",
      )
    ) {
      return;
    }

    window.location.reload();
  }

  if (editingClimb && !isClimbVisibleToProfile(editingClimb, profile?.id)) {
    return <main className="app-page set-page"><h1>Climb not found</h1><a className="back-link" href={backHref}>Climbs</a></main>;
  }

  return (
    <main className="app-page set-page">
      <header className="detail-header">
        <a className="back-link" href={backHref}>
          <span aria-hidden="true">&larr;</span>
          Climbs
        </a>
        <span>{editId ? "Edit Climb" : "Set Climb"}</span>
      </header>

      {editId && editLoadStatus !== "ready" ? (
        <div className="empty-state">
          {editLoadStatus === "loading" ? (
            <p>Loading climb&hellip;</p>
          ) : editLoadStatus === "not-found" ? (
            <>
              <h1>Climb not found</h1>
              <p>This climb may have been removed.</p>
              <a className="primary-button" href={backHref}>
                View Climbs
              </a>
            </>
          ) : (
            <>
              <h1>Climb could not be edited</h1>
              <p>{editLoadError}</p>
              <a className="primary-button" href={backHref}>
                View Climbs
              </a>
            </>
          )}
        </div>
      ) : step === "holds" ? (
        <>
          <section className="set-intro" aria-labelledby="set-climb-heading">
            <h1 id="set-climb-heading">
              {editingClimb ? "Edit the holds" : "Choose your holds"}
            </h1>
            <p>
              {`Tap a hold for a blue circle, again for ${footholdArticle} ${holdColorNames.foot} foothold, then for a ${holdColorNames.start} start and a red finish. A fifth tap clears it.`}
            </p>
            <div className="climb-circuit-option">
              <label className="climb-send-toggle" htmlFor="climb-is-circuit">
                <span>Set a circuit</span>
                <input
                  aria-describedby="climb-circuit-description"
                  checked={isCircuit}
                  className="climb-send-switch"
                  id="climb-is-circuit"
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    setIsCircuit(enabled);
                    setSelectedHolds(current => setCircuitHolds(current, enabled));
                  }}
                  role="switch"
                  type="checkbox"
                />
              </label>
              <p className="climb-send-description" id="climb-circuit-description">
                Number blue handholds in the order they should be used. New handholds take the lowest available number.
              </p>
            </div>
            {isAdminUser(profile) ? (
              <a
                className="change-photo-link"
                href="/wall-photo"
                onClick={(event) => {
                  if (
                    selectedHolds.length > 0 &&
                    !window.confirm(
                      "Changing the wall photo will clear the holds you selected. Continue?",
                    )
                  ) {
                    event.preventDefault();
                  }
                }}
              >
                Wall Setup
              </a>
            ) : null}
          </section>

          {holdMapStatus === "loading" ? (
            <div className="set-wall-notice" role="status">
              Loading hold spots&hellip;
            </div>
          ) : null}
          {holdMapStatus === "error" ? (
            <div className="set-wall-notice">
              <p>The preset hold spots could not be loaded.</p>
              <a className="secondary-button" href="/set-climb">
                Retry
              </a>
            </div>
          ) : null}
          {holdMapStatus === "ready" && wallHolds.length === 0 ? (
            <div className="set-wall-notice">
              <p>Mark the holds on your wall before setting a climb.</p>
              {isAdminUser(profile) ? (
                <a className="secondary-button" href="/wall-holds">
                  Mark Hold Spots
                </a>
              ) : (
                <p>Ask Admin to mark the wall holds.</p>
              )}
            </div>
          ) : null}

          <figure className={`wall-map set-wall${selectedHolds.length > 0 ? " wall-map--route" : ""}`}>
            <WallPhoto
              className="wall-photo"
              alt="Climbing wall used to set the route"
              highlightedHolds={wallHolds.filter(hold => selectedHolds.some(selection => selection.holdId === hold.id))}
              width="1086"
              height="1448"
              draggable="false"
            />
            <button
              aria-hidden="true"
              className="wall-hold-choice-layer"
              onClick={chooseNearestHold}
              tabIndex={-1}
              type="button"
            />
            <HoldOutlines holds={wallHolds.map(hold => ({ ...hold, role: selectedHolds.find(item => item.holdId === hold.id)?.role ?? "available" }))} />
            {wallHolds.map((hold) => {
              const selection = selectedHolds.find(
                (item) => item.holdId === hold.id,
              );
              const nextRole = selection
                ? nextSavedHoldRole(selection.role)
                : "hand";
              const nextAction = nextRole
                ? holdRoleActions[nextRole]
                : "clear it";
              const accessibleLabel = selection
                ? `${holdRoleAccessibleLabels[selection.role]}${selection.circuitOrder !== undefined ? `, circuit handhold ${selection.circuitOrder}` : ""}. Tap to ${nextAction}.`
                : `Available hold spot. Tap to ${nextAction}.`;

              return (
                <button
                  aria-label={accessibleLabel}
                  aria-pressed={Boolean(selection)}
                  className={`hold-choice hold-choice--${selection?.role || "available"}${hold.outline ? " hold-choice--outlined" : ""}`}
                  key={hold.id}
                  onClick={() => cycleHold(hold.id)}
                  style={{
                    left: `${hold.x}%`,
                    top: `${hold.y}%`,
                    "--hold-size": hold.size,
                  } as CSSProperties}
                  type="button"
                />
              );
            })}
            <CircuitHoldNumbers enabled={isCircuit} holds={selectedHolds.flatMap(selection => {
              const hold = wallHolds.find(item => item.id === selection.holdId);
              return hold ? [{ ...hold, ...selection }] : [];
            })} />
            <figcaption className="sr-only">
              {`Preset hold spots on ${wall.name}. Choose blue climbing holds, optional ${holdColorNames.foot} footholds, one or more ${holdColorNames.start} start holds, and one or more red finish holds.`}
            </figcaption>
          </figure>

          <div className="set-toolbar">
            <div className="selection-status" id="climb-selection-status" aria-live="polite">
              <strong>{selectedHolds.length} holds</strong>
              <span>
                {startCount === 0 || finishCount === 0
                  ? "Need a start and finish"
                  : missingNumbers.length > 0
                    ? `Missing circuit ${missingNumbers.length === 1 ? "hold" : "holds"}: ${missingNumbers.join(", ")}`
                    : `${startCount} start / ${footCount} ${footCount === 1 ? "foothold" : "footholds"} / ${finishCount} finish`}
              </span>
            </div>
            <div className="set-toolbar-actions">
              <button
                className="text-button"
                disabled={selectedHolds.length === 0}
                onClick={() => setSelectedHolds((current) => current.slice(0, -1))}
                type="button"
              >
                Remove Last
              </button>
              <button
                className="text-button"
                disabled={selectedHolds.length === 0}
                onClick={() => setSelectedHolds([])}
                type="button"
              >
                Clear
              </button>
              <button
                className="compact-primary-button"
                aria-describedby="climb-selection-status"
                disabled={!canFinish || holdMapStatus !== "ready"}
                onClick={() => setStep("details")}
                type="button"
              >
                Done
              </button>
            </div>
          </div>
        </>
      ) : (
        <section className="finish-step" aria-labelledby="finish-heading">
          <h1 id="finish-heading">
            {editingClimb ? "Edit climb details" : "Name your climb"}
          </h1>
          <p>{selectedHolds.length} holds selected{isCircuit ? " · Circuit" : ""}</p>
          <p className="setter-attribution">
            Set by{" "}
            <strong>{editingClimb?.setter ?? profile?.name ?? "your user"}</strong>
          </p>

          <form className="climb-form" noValidate onSubmit={saveClimb}>
            <label htmlFor="climb-name-input">Name</label>
            <input
              aria-describedby={nameError ? "climb-name-error" : undefined}
              aria-invalid={nameError ? "true" : undefined}
              autoComplete="off"
              disabled={isSaving}
              id="climb-name-input"
              maxLength={50}
              onChange={(event) => {
                setName(event.target.value);
                if (nameError) setNameError("");
              }}
              placeholder="e.g. 85 Degrees"
              ref={nameInputRef}
              required
              type="text"
              value={name}
            />
            {nameError ? (
              <p className="form-error" id="climb-name-error" role="alert">
                {nameError}
              </p>
            ) : null}

            <label htmlFor="climb-description-input">Description (optional)</label>
            <textarea
              disabled={isSaving}
              id="climb-description-input"
              maxLength={MAX_CLIMB_DESCRIPTION_LENGTH}
              rows={4}
              placeholder="Share beta, rules, or the story behind this climb."
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />

            <label htmlFor="climb-grade-select">Grade</label>
            <select
              aria-describedby={gradeError ? "climb-grade-error" : undefined}
              aria-invalid={gradeError ? "true" : undefined}
              id="climb-grade-select"
              disabled={isSaving}
              onChange={(event) => {
                setGrade(event.target.value);
                if (gradeError) setGradeError("");
              }}
              ref={gradeSelectRef}
              required
              value={grade}
            >
              <option value="">Choose a grade</option>
              {CLIMB_GRADES.map((gradeOption) => (
                <option key={gradeOption} value={gradeOption}>
                  {gradeOption}
                </option>
              ))}
            </select>
            {gradeError ? (
              <p className="form-error" id="climb-grade-error" role="alert">
                {gradeError}
              </p>
            ) : null}

            {!editingClimb ? (
              <div className="climb-send-option">
                <label className="climb-send-toggle" htmlFor="climb-log-send">
                  <span>Log my send</span>
                  <input
                    aria-describedby="climb-log-send-description"
                    checked={logSend}
                    className="climb-send-switch"
                    disabled={isSaving}
                    id="climb-log-send"
                    onChange={(event) => {
                      setLogSend(event.target.checked);
                      setRatingError("");
                    }}
                    role="switch"
                    type="checkbox"
                  />
                </label>
                <p className="climb-send-description" id="climb-log-send-description">
                  Add this climb to your logbook when you save.
                </p>

                {logSend ? (
                  <>
                    <fieldset
                      aria-describedby={ratingError ? "climb-rating-error" : undefined}
                      className="climb-send-rating"
                      disabled={isSaving}
                    >
                      <legend>How many stars would you give this climb?</legend>
                      <div className="star-rating-options">
                        {ratings.map((value) => (
                          <span className="star-rating-choice" key={value}>
                            <input
                              aria-label={`${value} ${value === 1 ? "star" : "stars"}`}
                              checked={rating === value}
                              className="star-radio-input"
                              id={`climb-send-rating-${value}`}
                              name="rating"
                              onChange={() => {
                                setRating(value);
                                setRatingError("");
                              }}
                              ref={value === 1 ? firstRatingRef : undefined}
                              required
                              type="radio"
                              value={value}
                            />
                            <label
                              className={`star-rating-label${value <= rating ? " star-rating-label--filled" : ""}`}
                              htmlFor={`climb-send-rating-${value}`}
                            >
                              <span aria-hidden="true">&#9733;</span>
                            </label>
                          </span>
                        ))}
                      </div>
                    </fieldset>
                    <p className="selected-rating" aria-live="polite">
                      {rating > 0 ? `${rating} out of 5 stars` : "Choose your rating"}
                    </p>
                    {ratingError ? (
                      <p className="form-error" id="climb-rating-error" role="alert">
                        {ratingError}
                      </p>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : null}

            {saveError ? (
              <div className="form-error climb-save-error" role="alert">
                <p>{saveError}</p>
                {hasSaveConflict ? (
                  <button
                    className="climb-reload-button"
                    onClick={reloadWall}
                    type="button"
                  >
                    Reload Wall
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="form-actions">
              <button
                className="secondary-button"
                disabled={isSaving}
                onClick={() => setStep("holds")}
                type="button"
              >
                Back to holds
              </button>
              <button className="primary-button" disabled={isSaving} type="submit">
                {isSaving
                  ? "Saving..."
                  : editingClimb
                    ? editingClimb.isDraft ? "Publish Climb" : "Save Changes"
                    : logSend
                      ? "Save Climb & Log Send"
                      : "Save Climb"}
              </button>
            </div>
            {!editingClimb || editingClimb.isDraft ? (
              <div className="draft-save-option">
                <button className="secondary-button" disabled={isSaving} name="saveAction" type="submit" value="draft">
                  Save as Draft
                </button>
                <p className="climb-send-description">Only you can see a draft. Edit it later to keep setting or publish it.</p>
              </div>
            ) : null}
          </form>
        </section>
      )}
    </main>
  );
}
