import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { handleAppDataRequest } from "../worker/app-data.ts";
import { ACTIVE_USER_PROFILE_HEADER } from "../app/user-access.ts";
import { USER_PROFILE_COOKIE_KEY, serializeUserProfileCookie } from "../app/user-profile.ts";
import { isClimbVisibleToProfile, isSavedClimb, SAVED_CLIMBS_KEY } from "../app/climbs/saved-climbs.ts";
import { loadClimb, loadClimbs, saveClimb, updateClimb } from "../app/climbs/climb-api.ts";
import { loadSyncedClimbs } from "../app/climbs/synced-climbs.ts";
import {
  activeClimbFilterCount, buildFilteredHref, hasClimbFilterConstraints,
  parseClimbFilters, selectVisibleClimbs, serializeClimbFilters,
} from "../app/climbs/climb-filters.ts";
import GradeBadge from "../app/climbs/climb-grade.tsx";
import UserProfileProvider from "../app/user-profile-provider.tsx";
import FilterOptionsClient from "../app/climbs/filter/filter-options-client.tsx";
import SavedClimbDetail from "../app/climbs/saved/saved-climb-detail.tsx";

const spots = [{ id: "start", x: 20, y: 80, size: 5 }, { id: "finish", x: 70, y: 15, size: 5 }];
const alice = { id: "alice", name: "Alice" };
const draft = {
  id: "private-draft", name: "Private project", grade: "V5", setter: "Alice", createdAt: 100,
  description: "Still working on this", isDraft: true, draftOwnerId: alice.id,
  holds: spots.map(({ id, ...spot }, index) => ({ ...spot, holdId: id, role: index ? "finish" : "start" })),
};
const publicClimb = { ...draft, id: "published-climb", name: "Published climb", isDraft: false };
const filters = query => parseClimbFilters(new URLSearchParams(query));

function database(t) {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys = ON");
  t.after(() => sql.close());
  const db = {
    prepare(query) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: sql.prepare(query).all(...args).map(row => ({ ...row })) }; },
        async first() { const row = sql.prepare(query).get(...args); return row ? { ...row } : null; },
        async run() { sql.prepare(query).run(...args); return { success: true }; },
      };
    },
    async batch(statements) {
      sql.exec("BEGIN");
      try {
        const result = [];
        for (const statement of statements) result.push(await statement.all());
        sql.exec("COMMIT");
        return result;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  };
  const request = (path, method = "GET", body, profileId, extraHeaders = {}) => handleAppDataRequest(new Request(`https://wall.test${path}`, {
    method,
    headers: { Origin: "https://wall.test", "Content-Type": "application/json", ...(profileId ? { [ACTIVE_USER_PROFILE_HEADER]: profileId } : {}), ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), db);
  return { db, sql, request };
}

async function setup(t) {
  const state = database(t);
  assert.equal((await state.request("/api/profiles")).status, 200);
  state.sql.exec("INSERT INTO profiles VALUES ('alice','Alice',1),('alias','ALICE',2),('bob','Bob',3),('admin','Admin',4)");
  state.sql.prepare("UPDATE wall_configuration SET holds_json = ?, updated_at = 42 WHERE id = 1").run(JSON.stringify(spots));
  const create = (climb, profileId = alice.id, extras = {}) => {
    const payload = { ...climb };
    delete payload.draftOwnerId;
    return state.request("/api/climbs", "POST", { climb: payload, profileId, expectedWallUpdatedAt: 42, ...extras });
  };
  const edit = (changes = {}, profileId = alice.id) => state.request(`/api/climbs/${draft.id}`, "PUT", {
    name: draft.name, grade: draft.grade, holds: draft.holds, expectedWallUpdatedAt: 42, profileId, ...changes,
  });
  return { ...state, create, edit };
}

test("drafts appear only for their canonical owner, including direct links and cookie-based reads", async t => {
  const { request, create, sql } = await setup(t);
  assert.equal((await create(publicClimb)).status, 201);
  const response = await create(draft, "alias");
  assert.equal(response.status, 201);
  const saved = (await response.json()).climb;
  assert.equal(saved.isDraft, true);
  assert.equal(saved.draftOwnerId, "alice");
  assert.equal(isSavedClimb(saved), true);
  assert.equal(sql.prepare("SELECT draft_profile_id FROM climbs WHERE id = ?").get(draft.id).draft_profile_id, "alice");
  for (const profileId of [undefined, "bob", "admin", "missing-profile"]) {
    const list = await request("/api/climbs", "GET", undefined, profileId);
    assert.deepEqual((await list.json()).climbs.map(climb => climb.id), [publicClimb.id]);
    assert.equal((await request(`/api/climbs/${draft.id}`, "GET", undefined, profileId)).status, 404);
  }
  for (const profileId of [alice.id, "alias"]) {
    const list = await request("/api/climbs", "GET", undefined, profileId);
    assert.equal((await list.json()).climbs.length, 2);
    assert.equal((await request(`/api/climbs/${draft.id}`, "GET", undefined, profileId)).status, 200);
  }
  const cookie = `${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(alice)}`;
  assert.equal((await request(`/api/climbs/${draft.id}`, "GET", undefined, undefined, { Cookie: cookie })).status, 200);
});

test("draft edits stay private until an explicit publish, preserving the climb and its identity", async t => {
  const { request, create, edit, sql } = await setup(t);
  await create(draft);
  for (const actor of ["bob", "admin"]) {
    assert.equal((await edit({ isDraft: false }, actor)).status, 404);
    assert.equal((await request(`/api/climbs/${draft.id}`, "DELETE", { profileId: actor })).status, 404);
    assert.equal((await create({ ...draft, name: "Guessed draft" }, actor)).status, 404);
  }
  for (const changes of [{}, { isDraft: true }]) {
    const response = await edit({ ...changes, description: "More setting" }, "alias");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).climb.isDraft, true);
    assert.equal((await request(`/api/climbs/${draft.id}`)).status, 404);
  }
  const response = await edit({ isDraft: false });
  assert.equal(response.status, 200);
  const published = (await response.json()).climb;
  assert.equal(published.id, draft.id);
  assert.equal(published.createdAt, draft.createdAt);
  assert.equal(published.description, "More setting");
  assert.deepEqual(published.holds, draft.holds);
  assert.equal(published.isDraft, undefined);
  assert.equal(published.draftOwnerId, undefined);
  assert.equal(sql.prepare("SELECT draft_profile_id FROM climbs WHERE id = ?").get(draft.id).draft_profile_id, null);
  assert.equal((await request(`/api/climbs/${draft.id}`)).status, 200);
  assert.equal((await edit({ isDraft: true })).status, 400);
});

test("drafts cannot leak through sends, approval, lists, invalid owner fields, or stale device reuploads", async t => {
  const { request, create, edit, sql } = await setup(t);
  assert.equal((await create(draft, alice.id, { sendRating: 4 })).status, 400);
  assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM climbs").get().count, 0);
  await create(draft);
  assert.equal((await create({ ...draft, id: "invalid-draft", isDraft: "yes" })).status, 400);
  assert.equal((await edit({ isDraft: "yes" })).status, 400);
  const spoofed = { climb: draft, expectedWallUpdatedAt: 42, profileId: "bob" };
  assert.equal((await request("/api/climbs", "POST", spoofed)).status, 400);
  for (const actor of ["bob", "admin", alice.id]) {
    const send = { climbKind: "saved", climbId: draft.id, profileId: actor, grade: "V5", rating: 4 };
    assert.equal((await request("/api/sends", "POST", send)).status, actor === alice.id ? 409 : 404);
    const detail = await request(`/api/sends?profileId=${actor}&climbKind=saved&climbId=${draft.id}`);
    assert.equal(detail.status, actor === alice.id ? 200 : 404);
  }
  assert.equal((await request(`/api/climbs/${draft.id}/rocko-approval`, "PUT", { profileId: "admin", rockoApproved: true })).status, 404);
  for (const actor of [alice.id, "bob"]) {
    const list = (await (await request(`/api/lists?profileId=${actor}`, "POST", { name: "Projects" })).json()).list;
    const response = await request(`/api/lists/${list.id}/climbs/${draft.id}?profileId=${actor}`, "PUT");
    assert.equal(response.status, actor === alice.id ? 200 : 404);
    const lists = (await (await request(`/api/lists?profileId=${actor}`)).json()).lists;
    assert.deepEqual(lists[0].climbIds, actor === alice.id ? [draft.id] : []);
  }
  assert.equal((await request(`/api/climbs/${draft.id}`, "DELETE", { profileId: alice.id })).status, 204);
  assert.equal((await create(draft)).status, 410);
});

test("draft-only filtering round-trips and ordinary browsing includes drafts with a DRAFT label", () => {
  const selection = filters("drafts=mine&list=projects&order=stars&circuits=only");
  assert.equal(selection.draftsOnly, true);
  assert.equal(activeClimbFilterCount(selection), 3);
  assert.equal(hasClimbFilterConstraints(selection), true);
  assert.equal(serializeClimbFilters(selection), "list=projects&circuits=only&drafts=mine&order=stars");
  assert.match(buildFilteredHref("/climbs/saved", selection, { id: draft.id }), /drafts=mine/);
  const entries = [draft, publicClimb, { ...draft, id: "outdated-draft", outdated: true }].map(climb => ({ ...climb, activity: null }));
  assert.equal(selectVisibleClimbs(entries, filters("")).length, 3);
  assert.deepEqual(selectVisibleClimbs(entries, filters("drafts=mine")).map(climb => climb.id).sort(), [draft.id, "outdated-draft"].sort());
  const badge = renderToStaticMarkup(createElement(GradeBadge, { grade: "V5", hasSends: false, revealed: true, isDraft: true }));
  assert.match(badge, />DRAFT</);
  assert.doesNotMatch(badge, /V5|climb-grade--/);
  const page = renderToStaticMarkup(createElement(UserProfileProvider, { initialProfile: alice }, createElement(FilterOptionsClient, { initialFilters: filters("drafts=mine") })));
  assert.match(page, /id="drafts-only-climbs"[^>]*checked/);
  assert.match(page, /Show only my drafts/);
});

test("draft detail hides its grade and send controls and never renders for another profile", () => {
  const detail = createElement(SavedClimbDetail, { backHref: "/climbs", climbId: draft.id, initialClimb: draft, filters: filters("") });
  const render = profile => renderToStaticMarkup(createElement(UserProfileProvider, { initialProfile: profile }, detail));
  const owner = render({ ...alice, softMode: true });
  assert.match(owner, />DRAFT</);
  assert.match(owner, /Only you can see this draft/);
  assert.doesNotMatch(owner, />V5<|Log Send|Log a send/);
  const other = render({ id: "bob", name: "Bob" });
  assert.match(other, /Climb not found/);
  assert.doesNotMatch(other, /Private project|Still working on this|>DRAFT</);
});

test("client reads identify the viewer, writes carry draft status, and browser fallback excludes other users' drafts", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, ...options });
    return Response.json(String(url) === "/api/climbs" && options.method !== "POST" ? { climbs: [draft] } : { climb: draft });
  });
  await loadClimbs(undefined, alice.id);
  await loadClimb(draft.id, undefined, alice.id);
  await saveClimb(draft, 42, alice.id);
  await updateClimb({ ...draft, isDraft: false }, 42, alice.id);
  for (const request of requests.slice(0, 2)) assert.equal(new Headers(request.headers).get(ACTIVE_USER_PROFILE_HEADER), alice.id);
  assert.equal(JSON.parse(requests[2].body).climb.isDraft, true);
  assert.equal(JSON.parse(requests[2].body).climb.draftOwnerId, undefined);
  assert.equal(JSON.parse(requests[3].body).isDraft, false);
  const values = new Map([[SAVED_CLIMBS_KEY, JSON.stringify([draft, publicClimb])]]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline"); });
  assert.equal((await loadSyncedClimbs(alice, storage)).climbs.length, 2);
  const other = await loadSyncedClimbs({ id: "bob", name: "Bob" }, storage);
  assert.deepEqual(other.climbs.map(climb => climb.id), [publicClimb.id]);
  assert.equal(JSON.parse(values.get(SAVED_CLIMBS_KEY)).some(climb => climb.id === draft.id), true);
  assert.equal(isClimbVisibleToProfile(draft, undefined), false);
  assert.equal(isSavedClimb({ ...draft, draftOwnerId: undefined }), false);
});

test("the migration and runtime upgrade preserve all existing published climbs", async t => {
  for (const migrate of [false, true]) {
    const { sql, request } = database(t);
    sql.exec("CREATE TABLE climbs (id TEXT PRIMARY KEY, name TEXT NOT NULL, grade TEXT NOT NULL, setter TEXT NOT NULL, created_at INTEGER NOT NULL, holds_json TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', rocko_approved INTEGER NOT NULL DEFAULT 0, is_circuit INTEGER NOT NULL DEFAULT 0)");
    sql.prepare("INSERT INTO climbs (id,name,grade,setter,created_at,holds_json) VALUES (?,?,?,?,?,?)")
      .run(publicClimb.id, publicClimb.name, publicClimb.grade, publicClimb.setter, publicClimb.createdAt, JSON.stringify(publicClimb.holds));
    if (migrate) sql.exec(readFileSync(new URL("../drizzle/0010_add_climb_drafts.sql", import.meta.url), "utf8"));
    const response = await request("/api/climbs");
    assert.equal(response.status, 200);
    const climbs = (await response.json()).climbs;
    assert.equal(climbs.length, 1);
    assert.equal(climbs[0].isDraft, undefined);
    assert.equal(sql.prepare("SELECT draft_profile_id FROM climbs").get().draft_profile_id, null);
  }
});
