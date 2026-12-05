"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useActiveUser } from "../../user-profile-provider";
import { climbActivityKey, type ClimbReference } from "../climb-activity";
import { loadClimb } from "../climb-api";
import GradeBadge from "../climb-grade";
import { clearSessionClimbNavigationSnapshot } from "../climb-navigation-snapshot";
import {
  loadClimbActivityDetail,
  removeClimbSend,
  saveClimbSend,
} from "../send-api";
import { CLIMB_GRADES, isClimbGrade } from "../saved-climbs";

type ClimbSummary = {
  name: string;
  grade: string;
};

type RatingState = {
  profileId: string | null;
  climbKey: string | null;
  status: "loading" | "ready" | "error";
  existingRating: number | null;
  sendCount: number;
};

const ratings = [1, 2, 3, 4, 5] as const;

export default function SentClimbClient({
  backHref,
  initialClimb,
  reference,
}: {
  backHref: string;
  initialClimb: ClimbSummary | null;
  reference: ClimbReference;
}) {
  const { profile } = useActiveUser();
  const { climbId, climbKind } = reference;
  const climbKey = climbActivityKey(reference);
  const [climb, setClimb] = useState<ClimbSummary | null | undefined>(
    climbKind === "demo" ? initialClimb : undefined,
  );
  const [ratingState, setRatingState] = useState<RatingState>({
    profileId: null,
    climbKey: null,
    status: "loading",
    existingRating: null,
    sendCount: 0,
  });
  const [grade, setGrade] = useState("");
  const [rating, setRating] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    if (!profile) return;
    const controller = new AbortController();
    let isActive = true;

    const climbRequest: Promise<ClimbSummary | null> =
      climbKind === "saved"
        ? loadClimb(climbId, controller.signal, profile.id).then((savedClimb) =>
            savedClimb && !savedClimb.isDraft
              ? { name: savedClimb.name, grade: savedClimb.grade }
              : null,
          )
        : Promise.resolve(initialClimb);
    const activityRequest = loadClimbActivityDetail(
      { climbId, climbKind },
      profile.id,
      controller.signal,
    );

    void Promise.allSettled([climbRequest, activityRequest]).then(
      ([climbResult, activityResult]) => {
        if (!isActive || controller.signal.aborted) return;
        const loadedClimb =
          climbResult.status === "fulfilled" ? climbResult.value : null;
        setClimb(loadedClimb);
        setActionError("");
        if (activityResult.status === "fulfilled") {
          const existingRating =
            activityResult.value.activity?.userRating ?? null;
          const existingGrade = activityResult.value.userGrade;
          setGrade(existingRating !== null ? existingGrade ?? "" : "");
          setRating(existingRating ?? 0);
          setRatingState({
            profileId: profile.id,
            climbKey,
            status: "ready",
            existingRating,
            sendCount: activityResult.value.activity?.ratingCount ?? 0,
          });
        } else {
          setGrade("");
          setRating(0);
          setRatingState({
            profileId: profile.id,
            climbKey,
            status: "error",
            existingRating: null,
            sendCount: 0,
          });
        }
      },
    );

    return () => {
      isActive = false;
      controller.abort();
    };
  }, [climbId, climbKind, climbKey, initialClimb, profile]);

  const isCurrentRatingState =
    ratingState.profileId === profile?.id && ratingState.climbKey === climbKey;
  const ratingStatus = isCurrentRatingState ? ratingState.status : "loading";
  const existingRating =
    ratingStatus === "ready" ? ratingState.existingRating : null;
  const displayedGrade = isCurrentRatingState ? grade : "";
  const displayedRating = isCurrentRatingState ? rating : 0;
  const visibleActionError = isCurrentRatingState ? actionError : "";
  const isBusy = isSaving || isRemoving;

  async function saveSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !profile ||
      !isClimbGrade(displayedGrade) ||
      displayedRating < 1 ||
      displayedRating > 5 ||
      isBusy
    ) {
      return;
    }

    setIsSaving(true);
    setActionError("");
    try {
      await saveClimbSend(
        reference,
        profile.id,
        displayedGrade,
        displayedRating,
      );
      clearSessionClimbNavigationSnapshot(window);
      window.location.replace(backHref);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "Your send could not be saved. Please try again.",
      );
      setIsSaving(false);
    }
  }

  async function removeSend() {
    if (
      !profile ||
      !climb ||
      existingRating === null ||
      isBusy ||
      !window.confirm(
        `Remove your send for “${climb.name}”? This removes your grade and rating from the logbook.`,
      )
    ) {
      return;
    }

    setIsRemoving(true);
    setActionError("");
    try {
      await removeClimbSend(reference, profile.id);
      clearSessionClimbNavigationSnapshot(window);
      window.location.replace(backHref);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "Your send could not be removed. Please try again.",
      );
      setIsRemoving(false);
    }
  }

  return (
    <main className="app-page sent-page">
      <header className="detail-header">
        <a className="back-link" href={backHref}>
          <span aria-hidden="true">&larr;</span>
          Climb
        </a>
        <span>Log Send</span>
      </header>

      {climb === undefined ? (
        <div className="empty-state" role="status">
          <p>Loading climb&hellip;</p>
        </div>
      ) : climb === null ? (
        <div className="empty-state">
          <h1>Climb not found</h1>
          <p>This climb may have been removed or is temporarily unavailable.</p>
          <a className="primary-button" href={backHref}>
            Back to Climb
          </a>
        </div>
      ) : (
        <section className="sent-content" aria-labelledby="sent-heading">
          <div className="sent-climb-heading">
            <h1 id="sent-heading">{climb.name}</h1>
            <GradeBadge
              className="detail-grade"
              grade={climb.grade}
              hasSends={ratingStatus === "ready" && ratingState.sendCount > 0}
              revealed={profile?.softMode === true || existingRating !== null}
            />
          </div>

          <form className="sent-form" onSubmit={saveSend}>
            <label className="sent-grade-control" htmlFor="send-grade-select">
              <span>What grade would you give this climb?</span>
              <span className="sent-grade-select">
                <select
                  disabled={isBusy || ratingStatus === "loading"}
                  id="send-grade-select"
                  name="grade"
                  onChange={(event) => {
                    setGrade(event.target.value);
                    setActionError("");
                  }}
                  required
                  value={displayedGrade}
                >
                  <option disabled value="">
                    {ratingStatus === "loading"
                      ? "Loading grade…"
                      : "Choose a grade"}
                  </option>
                  {CLIMB_GRADES.map((gradeOption) => (
                    <option key={gradeOption} value={gradeOption}>
                      {gradeOption}
                    </option>
                  ))}
                </select>
              </span>
            </label>

            <fieldset disabled={isBusy || ratingStatus === "loading"}>
              <legend>How many stars would you give this climb?</legend>
              <div className="star-rating-options">
                {ratings.map((value) => (
                  <span className="star-rating-choice" key={value}>
                    <input
                      aria-label={`${value} ${value === 1 ? "star" : "stars"}`}
                      checked={displayedRating === value}
                      className="star-radio-input"
                      id={`send-rating-${value}`}
                      name="rating"
                      onChange={() => {
                        setRating(value);
                        setActionError("");
                      }}
                      type="radio"
                      value={value}
                    />
                    <label
                      className={`star-rating-label${value <= displayedRating ? " star-rating-label--filled" : ""}`}
                      htmlFor={`send-rating-${value}`}
                    >
                      <span aria-hidden="true">&#9733;</span>
                    </label>
                  </span>
                ))}
              </div>
            </fieldset>

            <p className="selected-rating" aria-live="polite">
              {displayedRating > 0
                ? `${displayedRating} out of 5 stars`
                : null}
            </p>

            {ratingStatus === "loading" ? (
              <p className="sent-load-status" role="status">
                Loading your send details&hellip;
              </p>
            ) : ratingStatus === "error" ? (
              <p className="sent-load-status" role="status">
                Your previous send details could not be loaded. Choose your
                grade and rating to save.
              </p>
            ) : null}

            {visibleActionError ? (
              <p className="form-error" role="alert">
                {visibleActionError}
              </p>
            ) : null}

            <button
              className="primary-button sent-save-button"
              disabled={
                displayedRating === 0 ||
                !isClimbGrade(displayedGrade) ||
                isBusy ||
                ratingStatus === "loading"
              }
              type="submit"
            >
              {isSaving
                ? "Saving..."
                : existingRating !== null
                  ? "Update Send"
                  : "Save Send"}
            </button>

            {existingRating !== null ? (
              <button
                className="secondary-button sent-remove-button"
                disabled={isBusy}
                onClick={removeSend}
                type="button"
              >
                {isRemoving ? "Removing..." : "Remove Send"}
              </button>
            ) : null}
          </form>
        </section>
      )}
    </main>
  );
}
