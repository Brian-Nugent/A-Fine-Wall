import assert from "node:assert/strict";
import test from "node:test";
import {
  CLIMB_LIST_POSITION_KEY,
  climbListRowId,
  readClimbListPosition,
  rememberClimbListPosition,
  restoreClimbListPosition,
} from "../app/climbs/climb-list-position.ts";

const now = 1_800_000_000_000;
const position = {
  profileId: "profile-alex",
  filters: "order=stars&circuits=only",
  searchQuery: "Test circuit",
  reference: { climbKind: "saved", climbId: "climb-42" },
  scrollY: 2300,
  rowTop: 180,
};

function browser(row = null) {
  const storage = new Map();
  return {
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    document: {
      getElementById(id) {
        assert.equal(id, climbListRowId(position.reference));
        return row;
      },
    },
    scrollY: 0,
    innerHeight: 800,
    scrollTo(options) { this.scrollY = options.top; },
  };
}

test("remembers search and position only for the same profile and filtered list", () => {
  const host = browser();
  rememberClimbListPosition(host, position, now);
  const saved = readClimbListPosition(host, position.profileId, position.filters, now);
  assert.equal(saved.searchQuery, position.searchQuery);
  assert.deepEqual(saved.reference, position.reference);
  assert.equal(saved.scrollY, position.scrollY);
  assert.equal(saved.rowTop, position.rowTop);
  assert.equal(readClimbListPosition(host, "profile-other", position.filters, now), null);
  assert.equal(readClimbListPosition(host, position.profileId, "", now), null);
});

test("ignores stale or malformed return positions and unavailable session storage", () => {
  const host = browser();
  for (const value of [
    null, {}, { ...position, savedAt: now + 1 },
    { ...position, savedAt: now - 6 * 60 * 60 * 1000 - 1 },
    { ...position, savedAt: now, scrollY: -1 },
    { ...position, savedAt: now, rowTop: "180" },
    { ...position, savedAt: now, reference: { climbKind: "saved", climbId: "bad/id" } },
  ]) {
    host.sessionStorage.setItem(CLIMB_LIST_POSITION_KEY, JSON.stringify(value));
    assert.equal(readClimbListPosition(host, position.profileId, position.filters, now), null);
  }
  host.sessionStorage.setItem(CLIMB_LIST_POSITION_KEY, "invalid json");
  assert.equal(readClimbListPosition(host, position.profileId, position.filters, now), null);
  const blocked = { get sessionStorage() { throw new Error("Storage blocked"); } };
  assert.equal(readClimbListPosition(blocked, position.profileId, position.filters, now), null);
  assert.doesNotThrow(() => rememberClimbListPosition(blocked, position, now));
});

test("returns to the viewed climb at its old viewport offset even when its list position changes", () => {
  const host = browser({ getBoundingClientRect: () => ({ top: 2900, height: 80 }) });
  host.scrollY = 100;
  rememberClimbListPosition(host, position, now);
  restoreClimbListPosition(host, position);
  assert.equal(host.scrollY, 2820);
  assert.equal(host.sessionStorage.getItem(CLIMB_LIST_POSITION_KEY), null);
});

test("falls back to the old scroll position when a send, deletion, or filter removes the climb", () => {
  const host = browser();
  restoreClimbListPosition(host, position);
  assert.equal(host.scrollY, position.scrollY);
});

test("keeps the climb visible after the viewport becomes shorter", () => {
  const host = browser({ getBoundingClientRect: () => ({ top: 2900, height: 80 }) });
  host.innerHeight = 200;
  restoreClimbListPosition(host, position);
  assert.equal(host.scrollY, 2780);
});
