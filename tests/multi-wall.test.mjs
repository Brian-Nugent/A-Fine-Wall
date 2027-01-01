import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { handleWallAppDataRequest, requestWallId } from "../worker/walls.ts";
import { handleWallPhotoRequest, wallDisplayPhotoKey } from "../worker/wall-photo.ts";
import { ACTIVE_USER_PROFILE_HEADER } from "../app/user-access.ts";
import {
  parseUserProfile, parseUserProfileCookie, serializeUserProfileCookie, refreshUserProfile,
  USER_PROFILE_COOKIE_KEY,
} from "../app/user-profile.ts";
import { createUserProfile } from "../app/user-api.ts";
import { wallForProfile, wallStorageKey } from "../app/walls.ts";
import { wallFetch } from "../app/wall-request.ts";
import { readSavedClimbs, persistSavedClimb, removeSavedClimb, SAVED_CLIMBS_KEY } from "../app/climbs/saved-climbs.ts";
import { loadSyncedClimbs } from "../app/climbs/synced-climbs.ts";
import { loadSavedClimbForPage } from "../app/climbs/saved/server-climb.ts";

function database(t) {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys = ON");
  t.after(() => sql.close());
  return {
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
}

async function setup(t) {
  const databases = { DB: database(t), ERIC_DB: database(t) };
  const request = (wall, path, method = "GET", body, extraHeaders = {}) => {
    const url = new URL(path, "https://wall.test");
    url.searchParams.set("wall", wall);
    return handleWallAppDataRequest(new Request(url, {
      method, headers: { Origin: url.origin, "Content-Type": "application/json", ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), databases);
  };
  const walls = {};
  for (const wall of ["fine", "eric"]) {
    const response = await request(wall, "/api/profiles", "POST", { name: "Admin" });
    assert.equal(response.status, 201);
    const { profile } = await response.json();
    const holds = [{ id: `${wall}-start`, x: 20, y: 80, size: 5 }, { id: `${wall}-finish`, x: 70, y: 15, size: 5 }];
    const written = await request(wall, "/api/wall-holds", "PUT", { profileId: profile.id, holds, expectedUpdatedAt: 0 });
    assert.equal(written.status, 200);
    const map = await written.json();
    walls[wall] = { profile, holds, revision: map.updatedAt };
  }
  const create = (wall, id = "same-id") => {
    const { profile, holds, revision } = walls[wall];
    return request(wall, "/api/climbs", "POST", {
      profileId: profile.id, expectedWallUpdatedAt: revision,
      climb: { id, name: `${wall} route`, setter: profile.name, grade: "V3", createdAt: 1,
        holds: holds.map(({ id, ...hold }, index) => ({ ...hold, holdId: id, role: index ? "finish" : "start" })) },
    });
  };
  return { databases, request, walls, create };
}

test("wall selection defaults legacy sessions to Fine Wall and survives cookies and identity refresh", () => {
  const legacy = { id: "user", name: "Alex", darkMode: true };
  const eric = { ...legacy, wallId: "eric" };
  assert.equal(wallForProfile(parseUserProfile(JSON.stringify(legacy))).name, "Fine Wall");
  assert.deepEqual(parseUserProfile(JSON.stringify(eric)), eric);
  assert.deepEqual(parseUserProfileCookie(`${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(eric)}`), eric);
  assert.deepEqual(refreshUserProfile({ id: "canonical", name: "Alex" }, eric), { ...eric, id: "canonical" });
  assert.equal(parseUserProfile(JSON.stringify({ ...legacy, wallId: "unknown" })), null);
  const cookie = `${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(eric)}`;
  assert.equal(requestWallId(new Request("https://wall.test/api/climbs", { headers: { Cookie: cookie } })), "eric");
  assert.equal(requestWallId(new Request("https://wall.test/api/climbs?wall=fine", { headers: { Cookie: cookie } })), "fine");
  assert.equal(requestWallId(new Request("https://wall.test/api/climbs", { headers: { Cookie: cookie, "X-A-Fine-Wall-Id": "fine" } })), "fine");
});

test("server rendering preloads from the wall selected in the session cookie", async t => {
  const { env } = await import("cloudflare:workers");
  const previous = { DB: env.DB, ERIC_DB: env.ERIC_DB };
  t.after(() => { env.DB = previous.DB; env.ERIC_DB = previous.ERIC_DB; });
  const { databases, walls, create } = await setup(t);
  Object.assign(env, databases);
  await create("fine");
  await create("eric");
  for (const wall of ["fine", "eric"]) {
    const profile = { ...walls[wall].profile, ...(wall === "eric" ? { wallId: wall } : {}) };
    const cookie = `${USER_PROFILE_COOKIE_KEY}=${serializeUserProfileCookie(profile)}`;
    const climb = await loadSavedClimbForPage("same-id", cookie);
    assert.equal(climb.name, `${wall} route`);
    assert.deepEqual(climb.holds.map(hold => hold.holdId), walls[wall].holds.map(hold => hold.id));
  }
});

test("each wall isolates profiles, holds, climbs, sends, lists, and deletion tombstones", async t => {
  const { request, walls, create } = await setup(t);
  assert.notEqual(walls.fine.profile.id, walls.eric.profile.id);
  assert.equal((await create("fine")).status, 201);
  assert.equal((await create("eric")).status, 201);
  assert.equal((await create("fine", "fine-only")).status, 201);
  for (const [wall, rating] of [["fine", 2], ["eric", 5]]) {
    const { climb } = await (await request(wall, "/api/climbs/same-id")).json();
    assert.equal(climb.name, `${wall} route`);
    assert.deepEqual(climb.holds.map(hold => hold.holdId), walls[wall].holds.map(hold => hold.id));
    const sent = await request(wall, "/api/sends", "POST", {
      climbKind: "saved", climbId: climb.id, profileId: walls[wall].profile.id, grade: "V3", rating,
    });
    assert.equal(sent.status, 200);
    const listResponse = await request(wall, `/api/lists?profileId=${walls[wall].profile.id}`, "POST", { name: `${wall} favorites` });
    assert.equal(listResponse.status, 201);
    const { list } = await listResponse.json();
    const added = await request(wall, `/api/lists/${list.id}/climbs/same-id?profileId=${walls[wall].profile.id}`, "PUT");
    assert.equal(added.status, 200);
    const { lists } = await (await request(wall, `/api/lists?profileId=${walls[wall].profile.id}`)).json();
    assert.equal(lists.length, 1);
    assert.equal(lists[0].name, `${wall} favorites`);
    assert.deepEqual(lists[0].climbIds, ["same-id"]);
  }
  assert.equal((await request("eric", "/api/climbs/fine-only")).status, 404);
  assert.equal((await request("eric", `/api/profiles/${walls.fine.profile.id}`)).status, 404);
  for (const [wall, rating] of [["fine", 2], ["eric", 5]]) {
    const { activities } = await (await request(wall, `/api/sends?profileId=${walls[wall].profile.id}`)).json();
    assert.equal(activities.length, 1);
    assert.equal(activities[0].averageRating, rating);
    assert.equal(activities[0].ratingCount, 1);
  }
  assert.equal((await request("fine", "/api/climbs/same-id", "DELETE", { profileId: walls.fine.profile.id })).status, 204);
  assert.equal((await create("fine")).status, 410);
  assert.equal((await request("eric", "/api/climbs/same-id")).status, 200);
  const { activities } = await (await request("eric", `/api/sends?profileId=${walls.eric.profile.id}`)).json();
  assert.equal(activities[0].averageRating, 5);
  const ericMap = await (await request("eric", "/api/wall-holds")).json();
  assert.deepEqual(ericMap.holds, walls.eric.holds);
});

test("missing or invalid wall bindings fail instead of falling back to Fine Wall", async t => {
  const databases = { DB: database(t) };
  assert.equal((await handleWallAppDataRequest(new Request("https://wall.test/api/climbs?wall=eric"), databases)).status, 503);
  assert.equal((await handleWallAppDataRequest(new Request("https://wall.test/api/climbs?wall=typo"), databases)).status, 400);
  const fine = await handleWallAppDataRequest(new Request("https://wall.test/api/climbs"), databases);
  assert.equal(fine.status, 200);
  assert.deepEqual((await fine.json()).climbs, []);
});

test("wall photos and display derivatives have independent keys even for matching ETags", async t => {
  const { databases, walls } = await setup(t);
  const stored = new Map();
  const bucket = {
    async put(key, bytes, options) { stored.set(key, { bytes, contentType: options.httpMetadata.contentType }); return { httpEtag: '"same-etag"' }; },
    async get(key) {
      const value = stored.get(key);
      return value ? { body: new Response(value.bytes).body, httpEtag: '"same-etag"', httpMetadata: { contentType: value.contentType } } : null;
    },
    async head(key) { const value = await this.get(key); return value ? { ...value, body: undefined } : null; },
    async delete(key) { stored.delete(key); },
  };
  const photoRequest = (wall, method, bytes, display = false) => handleWallPhotoRequest(new Request(`https://wall.test/api/wall-photo${display ? "?view=display" : ""}`, {
    method, headers: { Origin: "https://wall.test", "Content-Type": "image/png", "If-Match": '"same-etag"', [ACTIVE_USER_PROFILE_HEADER]: walls[wall].profile.id },
    ...(bytes ? { body: bytes } : {}),
  }), bucket, wall === "fine" ? databases.DB : databases.ERIC_DB, wall);
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  assert.equal((await photoRequest("eric", "GET")).status, 404);
  for (const wall of ["fine", "eric"]) {
    assert.equal((await photoRequest(wall, "POST", image)).status, 200);
    assert.equal((await photoRequest(wall, "POST", image, true)).status, 200);
  }
  assert.ok(stored.has("wall/current"));
  assert.ok(stored.has("walls/eric/current"));
  assert.notEqual(wallDisplayPhotoKey('"same-etag"'), wallDisplayPhotoKey('"same-etag"', "eric"));
  assert.equal(stored.size, 4);
  assert.equal((await photoRequest("eric", "DELETE")).status, 204);
  assert.equal((await photoRequest("eric", "GET")).status, 404);
  assert.equal((await photoRequest("fine", "GET")).status, 200);
});

test("browser caches preserve legacy Fine Wall climbs and keep Wise Wall data separate", () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const common = { id: "same-id", grade: "V3", setter: "Alex", createdAt: 1,
    holds: [{ x: 20, y: 80, size: 5, role: "start" }, { x: 70, y: 15, size: 5, role: "finish" }] };
  persistSavedClimb(storage, { ...common, name: "Fine route" }, "fine");
  persistSavedClimb(storage, { ...common, name: "Eric route" }, "eric");
  assert.ok(values.has(SAVED_CLIMBS_KEY));
  assert.ok(values.has(wallStorageKey(SAVED_CLIMBS_KEY, "eric")));
  assert.equal(readSavedClimbs(storage, "fine")[0].name, "Fine route");
  assert.equal(readSavedClimbs(storage, "eric")[0].name, "Eric route");
  removeSavedClimb(storage, common.id, "eric");
  assert.deepEqual(readSavedClimbs(storage, "eric"), []);
  assert.equal(readSavedClimbs(storage, "fine").length, 1);
});

test("Wise Wall login and offline synchronization identify the wall and never upload Fine Wall cache entries", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return Response.json({ profile: { id: "eric-alex", name: "Alex" } });
  });
  const profile = await createUserProfile("Alex", "eric");
  assert.equal(profile.wallId, "eric");
  assert.match(calls[0].url, /wall=eric/);
  assert.equal(new Headers(calls[0].options.headers).get("X-A-Fine-Wall-Id"), "eric");
  await wallFetch("/api/climbs", {}, "fine");
  assert.equal(new Headers(calls[1].options.headers).get("X-A-Fine-Wall-Id"), "fine");
  await wallFetch("/api/climbs?wall=eric", {}, "fine");
  assert.equal(new URL(calls[2].url, "https://wall.test").searchParams.get("wall"), "fine");
  const legacy = { id: "legacy-fine", name: "Fine-only cached climb", grade: "V3", setter: "Alex", profileId: "fine-owner", createdAt: 1,
    holds: [{ x: 20, y: 80, size: 5, role: "start" }, { x: 70, y: 15, size: 5, role: "finish" }] };
  const values = new Map([[SAVED_CLIMBS_KEY, JSON.stringify([legacy])]]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (options.method === "POST") throw new Error("Must not upload to the wrong wall");
    return Response.json({ climbs: [] });
  };
  const result = await loadSyncedClimbs(profile, storage);
  assert.deepEqual(result.climbs, []);
  assert.equal(readSavedClimbs(storage, "fine")[0].id, legacy.id);
  assert.match(calls.at(-1).url, /wall=eric/);
});
