import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import UserProfileProvider, { useActiveUser } from "../app/user-profile-provider.tsx";
import SetClimbPage from "../app/set-climb/page.tsx";
import SavedClimbDetail from "../app/climbs/saved/saved-climb-detail.tsx";
import { parseClimbFilters } from "../app/climbs/climb-filters.ts";
import {
  formatUserLogin, MAX_USER_LOGIN_LENGTH, MAX_USER_NAME_LENGTH, parseUserLogin,
  parseUserProfile, parseUserProfileCookie, persistUserProfile, readUserProfile,
  refreshUserProfile, serializeUserProfileCookie, USER_PROFILE_COOKIE_KEY,
} from "../app/user-profile.ts";
import { createUserProfile, loadUserProfile } from "../app/user-api.ts";

function ColorNames() {
  const { holdColorNames } = useActiveUser();
  return createElement("span", { "data-start-color": holdColorNames.start, "data-foot-color": holdColorNames.foot });
}
function render(profile, child = createElement(ColorNames)) {
  return renderToStaticMarkup(createElement(UserProfileProvider, { initialProfile: profile }, child));
}
const tony = { id: "tony-pep", name: "Tony Pep" };
const blindTony = { ...tony, blindMode: true };

test("blind mode enables the accessible palette for any user, including alongside soft mode", () => {
  for (const profile of [blindTony, { id: "alex", name: "Alex", blindMode: true }, { ...blindTony, softMode: true }]) {
    const html = render(profile);
    assert.match(html, /data-hold-palette="accessible"/);
    assert.match(html, /data-start-color="dark green"/);
    assert.match(html, /data-foot-color="orange"/);
  }
});

test("users without blind mode and signed-out screens keep the standard hold colors", () => {
  for (const profile of [null, tony, { ...tony, name: "tony pep" }, { ...tony, softMode: true }, { id: "other", name: "Admin" }]) {
    const html = render(profile);
    assert.doesNotMatch(html, /data-hold-palette=/);
    assert.match(html, /data-start-color="green"/);
    assert.match(html, /data-foot-color="yellow"/);
  }
});

test("climb setting instructions match the active user's hold colors", () => {
  const accessible = render(blindTony, createElement(SetClimbPage));
  assert.match(accessible, /again for an orange foothold, then for a dark green start/);
  assert.match(accessible, /optional orange footholds, one or more dark green start holds/);
  assert.doesNotMatch(accessible, /yellow foothold|a green start/);
  const normal = render({ id: "other", name: "Alex" }, createElement(SetClimbPage));
  assert.match(normal, /again for a yellow foothold, then for a green start/);
  assert.doesNotMatch(normal, /orange foothold|dark green start/);
});

test("saved climb descriptions use the viewer's palette regardless of who set the climb", () => {
  const climb = {
    id: "palette-test", name: "Palette test", setter: "Alex", grade: "V3", createdAt: 1,
    holds: ["start", "foot", "hand", "finish"].map((role, index) => ({ role, x: 20 + index * 10, y: 30, size: 5 })),
  };
  const detail = createElement(SavedClimbDetail, {
    backHref: "/climbs", climbId: climb.id, initialClimb: climb,
    filters: parseClimbFilters(new URLSearchParams()),
  });
  const accessible = render(blindTony, detail);
  assert.match(accessible, /1 dark green-outlined start hold/);
  assert.match(accessible, /1 orange-outlined foothold/);
  const normal = render({ id: "other", name: "Alex" }, detail);
  assert.match(normal, /1 green-outlined start hold/);
  assert.match(normal, /1 yellow-outlined foothold/);
});

test("blind login accepts a separate case-insensitive prefix and combines with soft in either order", () => {
  for (const input of ["blind Tony Pep", "  BLIND   Tony Pep  "]) {
    assert.deepEqual(parseUserLogin(input), { name: "Tony Pep", softMode: false, blindMode: true, darkMode: false });
  }
  for (const input of ["blind soft Tony Pep", "SoFt BlInD Tony Pep"]) {
    assert.deepEqual(parseUserLogin(input), { name: "Tony Pep", softMode: true, blindMode: true, darkMode: false });
  }
  for (const modes of ["blind soft dark", "blind dark soft", "soft blind dark", "soft dark blind", "dark blind soft", "dark soft blind"]) {
    assert.deepEqual(parseUserLogin(`${modes} Tony Pep`), { name: "Tony Pep", softMode: true, blindMode: true, darkMode: true });
  }
  assert.deepEqual(parseUserLogin("Blindness"), { name: "Blindness", softMode: false, blindMode: false, darkMode: false });
  const longest = `soft dark blind onetrue ${"x".repeat(MAX_USER_NAME_LENGTH)}`;
  assert.equal(longest.length, MAX_USER_LOGIN_LENGTH);
  assert.equal(parseUserLogin(longest).name.length, MAX_USER_NAME_LENGTH);
  for (const input of ["blind", "soft blind", "blind soft", "blind You", "blind Bad\nName", "blind Bad\u200bName", `blind ${"x".repeat(51)}`]) {
    assert.equal(parseUserLogin(input), null);
  }
});

test("blind mode persists through storage, cookies, profile refresh, and editing the login", () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  for (const session of [blindTony, { ...blindTony, softMode: true }, { ...blindTony, darkMode: true }, { ...blindTony, softMode: true, darkMode: true }]) {
    persistUserProfile(storage, session);
    assert.deepEqual(readUserProfile(storage), session);
    assert.deepEqual(parseUserProfileCookie(`${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(session)}`), session);
    assert.deepEqual(refreshUserProfile(tony, session), session);
    assert.deepEqual(refreshUserProfile({ ...tony, id: "canonical-id" }, session), { ...session, id: "canonical-id" });
    const login = parseUserLogin(formatUserLogin(session));
    assert.equal(login.name, session.name);
    assert.equal(login.blindMode, true);
    assert.equal(login.softMode, session.softMode === true);
    assert.equal(login.darkMode, session.darkMode === true);
  }
  assert.deepEqual(refreshUserProfile(blindTony, tony), tony);
  for (const blindMode of [false, "true", 1]) {
    assert.deepEqual(parseUserProfile(JSON.stringify({ ...tony, blindMode })), tony);
  }
});

test("login API client keeps blind mode while profile reads stay independent of browser preferences", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const session of [blindTony, { ...blindTony, softMode: true }, { ...blindTony, darkMode: true }, { ...blindTony, softMode: true, darkMode: true }]) {
      const login = formatUserLogin(session);
      globalThis.fetch = async (_url, options) => {
        if (options.method === "POST") {
          assert.equal(JSON.parse(options.body).name, login);
          return Response.json({ profile: session });
        }
        return Response.json({ profile: tony });
      };
      assert.deepEqual(await createUserProfile(login), session);
      assert.deepEqual(await loadUserProfile(tony.id), tony);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
