import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  formatUserLogin, isImpostorSession, MAX_USER_NAME_LENGTH, parseUserLogin, parseUserProfile, parseUserProfileCookie,
  persistUserProfile, readUserProfile, refreshUserProfile, serializeUserProfileCookie,
  USER_PROFILE_COOKIE_KEY,
} from "../app/user-profile.ts";
import { createUserProfile, loadUserProfile } from "../app/user-api.ts";
import UserProfileProvider from "../app/user-profile-provider.tsx";
import { ClimbActivityProvider, ClimbDetailGrade, useClimbActivity } from "../app/climbs/climb-activity-context.tsx";
import ClimbListClient from "../app/climbs/climb-list-client.tsx";
import { parseClimbFilters } from "../app/climbs/climb-filters.ts";

const sheafy = { id: "profile-sheafy", name: "Sheafy" };
const softSheafy = { ...sheafy, softMode: true };

test("soft login recognizes a separate, case-insensitive prefix and validates the underlying name", () => {
  for (const name of ["soft Sheafy", "  SOFT   Sheafy  ", "Soft Sheafy"]) {
    assert.deepEqual(parseUserLogin(name), { name: "Sheafy", softMode: true, blindMode: false, darkMode: false });
  }
  assert.deepEqual(parseUserLogin("Sheafy"), { name: "Sheafy", softMode: false, blindMode: false, darkMode: false });
  assert.deepEqual(parseUserLogin("Softball"), { name: "Softball", softMode: false, blindMode: false, darkMode: false });
  assert.deepEqual(parseUserLogin("soft Zoë O’Connor"), { name: "Zoë O’Connor", softMode: true, blindMode: false, darkMode: false });
  assert.deepEqual(parseUserLogin(`soft ${"x".repeat(MAX_USER_NAME_LENGTH)}`), {
    name: "x".repeat(MAX_USER_NAME_LENGTH), softMode: true, blindMode: false, darkMode: false,
  });
  for (const invalid of [null, "", "soft", "soft   ", "soft You", "soft Bad\nName", "soft Bad\u200bName", `soft ${"x".repeat(51)}`]) {
    assert.equal(parseUserLogin(invalid), null);
  }
});

test("Sam without the onetrue prefix becomes imposter_sam", () => {
  const modes = { softMode: false, blindMode: false, darkMode: false };
  for (const name of ["Sam", "sam", "  SAM ", "soft Sam"]) {
    assert.equal(parseUserLogin(name)?.name, "imposter_sam");
  }
  assert.deepEqual(parseUserLogin("onetrue Sam"), { name: "Sam", ...modes, onetrue: true });
  assert.deepEqual(parseUserLogin("ONETRUE sam"), { name: "sam", ...modes, onetrue: true });
  assert.deepEqual(parseUserLogin("dark onetrue Sam"), { name: "Sam", ...modes, darkMode: true, onetrue: true });
  assert.deepEqual(parseUserLogin("onetrue soft Sam"), { name: "Sam", ...modes, softMode: true, onetrue: true });
  assert.deepEqual(parseUserLogin("onetrue Sheafy"), { name: "Sheafy", ...modes });
  assert.deepEqual(parseUserLogin("Samantha"), { name: "Samantha", ...modes });
  assert.deepEqual(parseUserLogin("imposter_sam"), { name: "imposter_sam", ...modes });
  assert.equal(parseUserLogin("onetrue"), null);
});

test("saved Sam sessions without the onetrue flag are signed out", () => {
  const sam = { id: "profile-sam", name: "Sam" };
  const trueSam = { ...sam, onetrue: true };
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  persistUserProfile(storage, sam);
  assert.equal(readUserProfile(storage), null);
  assert.equal(parseUserProfileCookie(`${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie({ ...sam, darkMode: true })}`), null);
  assert.equal(parseUserProfile(JSON.stringify({ ...sam, name: "sam", onetrue: "true" })), null);
  assert.equal(isImpostorSession(refreshUserProfile(sam, { ...sheafy, id: sam.id })), true);
  persistUserProfile(storage, trueSam);
  assert.deepEqual(readUserProfile(storage), trueSam);
  assert.deepEqual(parseUserProfileCookie(`${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(trueSam)}`), trueSam);
  assert.deepEqual(refreshUserProfile(sam, trueSam), trueSam);
  assert.equal(formatUserLogin({ ...trueSam, darkMode: true }), "dark onetrue Sam");
  assert.deepEqual(parseUserLogin(formatUserLogin({ ...trueSam, darkMode: true })), { name: "Sam", softMode: false, blindMode: false, darkMode: true, onetrue: true });
  assert.deepEqual(readUserProfile({ getItem: () => JSON.stringify({ id: "imp", name: "imposter_sam" }) }), { id: "imp", name: "imposter_sam" });
});

test("soft mode survives storage, cookies, and identity refresh; ordinary login clears it", () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  persistUserProfile(storage, softSheafy);
  assert.deepEqual(readUserProfile(storage), softSheafy);
  assert.deepEqual(parseUserProfileCookie(`${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(softSheafy)}`), softSheafy);
  assert.deepEqual(refreshUserProfile(sheafy, softSheafy), softSheafy);
  assert.deepEqual(refreshUserProfile({ ...sheafy, id: "canonical-id" }, softSheafy), { ...softSheafy, id: "canonical-id" });
  assert.deepEqual(refreshUserProfile(softSheafy, sheafy), sheafy);
  persistUserProfile(storage, sheafy);
  assert.deepEqual(readUserProfile(storage), sheafy);
  for (const softMode of [false, "true", 1]) {
    assert.deepEqual(parseUserProfile(JSON.stringify({ ...sheafy, softMode })), sheafy);
  }
});

test("login client keeps the session flag while profile reads remain canonical", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    if (options.method === "POST") {
      assert.equal(JSON.parse(options.body).name, "soft Sheafy");
      return Response.json({ profile: softSheafy });
    }
    return Response.json({ profile: sheafy });
  };
  try {
    assert.deepEqual(await createUserProfile("soft Sheafy"), softSheafy);
    assert.deepEqual(await loadUserProfile(sheafy.id), sheafy);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function renderWithProfile(profile, child) {
  return renderToStaticMarkup(createElement(UserProfileProvider, { initialProfile: profile }, child));
}

function SendState() {
  const { hasSent } = useClimbActivity();
  return createElement("span", { "data-has-sent": String(hasSent) });
}

test("soft mode reveals unsent detail grades immediately without marking the climb sent", () => {
  const detail = createElement(ClimbActivityProvider, { reference: { climbKind: "saved", climbId: "unsent-route" } },
    createElement(ClimbDetailGrade, { grade: "V6", className: "detail-grade" }), createElement(SendState));
  const normal = renderWithProfile(sheafy, detail);
  assert.match(normal, /Grade hidden until sent/);
  assert.doesNotMatch(normal, />V6</);
  const soft = renderWithProfile(softSheafy, detail);
  assert.match(soft, />V6<\/span>/);
  assert.match(soft, /climb-grade--gray detail-grade/);
  assert.match(soft, /No logged sends/);
  assert.doesNotMatch(soft, /Grade hidden until sent/);
  assert.match(soft, /data-has-sent="false"/);
  const signedOut = renderWithProfile(null, detail);
  assert.doesNotMatch(signedOut, />V6</);
});

test("main climb heading labels soft mode while displaying the canonical user name", () => {
  const list = createElement(ClimbListClient, { initialFilters: parseClimbFilters(new URLSearchParams()) });
  const soft = renderWithProfile(softSheafy, list);
  assert.match(soft, /<h1 id="climbs-heading">Climbs<\/h1><span class="soft-mode-label">soft mode enabled<\/span>/);
  assert.match(soft, /Using Sheafy/);
  assert.doesNotMatch(soft, /Using soft Sheafy/);
  assert.doesNotMatch(renderWithProfile(sheafy, list), /soft mode enabled/);
});
