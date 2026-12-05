import { isClimbDescription } from "../app/climbs/climb-description";
import { normalizeListName, type ClimbList } from "../app/lists/climb-lists";
import {
  isClimbKind,
  isDemoClimbId,
  isSavedClimbId,
  type ClimbKind,
} from "../app/climbs/climb-activity";
import {
  isAdminUserName,
  isSameUserName,
  ACTIVE_USER_PROFILE_HEADER,
} from "../app/user-access";

import { isHoldOutline, type HoldPoint } from "../app/climbs/hold-geometry";
import { parseUserLogin, parseUserProfileCookie } from "../app/user-profile";
import { hasCompleteCircuitSequence, hasValidCircuitHolds, isCircuitOrder } from "../app/climbs/climb-circuits";

const WALL_HOLDS_PATH = "/api/wall-holds";
const CLIMBS_PATH = "/api/climbs";
const PROFILES_PATH = "/api/profiles";
const SENDS_PATH = "/api/sends";
const WALL_CONFIGURATION_ID = 1;
const MAX_PROFILE_BODY_BYTES = 4 * 1024;
const MAX_SEND_BODY_BYTES = 4 * 1024;
const MAX_WALL_HOLDS_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CLIMB_BODY_BYTES = 512 * 1024;
const MAX_WALL_HOLDS = 1_000;
const MAX_CLIMB_HOLDS = 200;
const MAX_LEGACY_HOLD_MATCH_DISTANCE = 3;
const MIN_LEGACY_HOLD_MATCH_GAP = 0.75;

const holdRoles = new Set(["start", "hand", "foot", "finish"]);
const recordIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const gradePattern = /^V(?:[0-9]|1[0-7])$/;

type WallHold = {
  id: string;
  x: number;
  y: number;
  size: number;
  outline?: HoldPoint[];
};

type ClimbHold = {
  holdId?: string;
  x: number;
  y: number;
  size: number;
  outline?: HoldPoint[];
  role: "start" | "hand" | "foot" | "finish";
  circuitOrder?: number;
};

type Climb = {
  id: string;
  name: string;
  description?: string;
  grade: string;
  setter: string;
  createdAt: number;
  holds: ClimbHold[];
  rockoApproved: boolean;
  isCircuit?: boolean;
  isDraft?: boolean;
  draftOwnerId?: string;
};

type ResolvedClimb = Climb & {
  outdated: boolean;
};

type ClimbForRead = ResolvedClimb & {
  setterGrade: string;
};

type Profile = {
  id: string;
  name: string;
  createdAt: number;
};

type ProfileRow = {
  id: string;
  name: string;
  created_at: number;
};

type WallConfigurationRow = {
  holds_json: string;
  updated_at: number;
};

type ClimbRow = {
  id: string;
  name: string;
  description: string;
  grade: string;
  setter: string;
  created_at: number;
  holds_json: string;
  rocko_approved: number;
  is_circuit: number;
  draft_profile_id: string | null;
};

type TableInfoRow = {
  name: string;
};

type SendAggregateRow = {
  climb_kind: string;
  climb_id: string;
  average_rating: number;
  rating_count: number;
  user_rating?: number | null;
};

type ClimbSendRow = {
  climb_kind: string;
  climb_id: string;
  profile_id: string;
  grade: string | null;
  rating: number;
  sent_at: number;
  updated_at: number;
};

type ClimbLogbookRow = {
  profile_id: string;
  profile_name: string;
  grade: string | null;
  rating: number;
};

type ConsensusGradeRow = {
  climb_id: string;
  consensus_grade: number;
};

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function jsonError(message: string, status: number) {
  return json({ error: message }, status);
}

function methodNotAllowed(methods: string[]) {
  return new Response(null, {
    status: 405,
    headers: {
      Allow: methods.join(", "),
      "Cache-Control": "no-store",
    },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: string[]) {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCoordinate(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 100;
}

function isSize(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0 && value <= 20;
}

function normalizeDisplayName(value: unknown) {
  if (typeof value !== "string" || hasUnsafeNameCharacter(value)) return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name && name.length <= 50 ? name : null;
}

function normalizeProfileName(value: unknown) {
  const name = normalizeDisplayName(value);
  return name?.toLocaleLowerCase("en-US") === "you" ? null : name;
}

function hasUnsafeNameCharacter(value: string) {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    );
  });
}

function parseProfileBody(value: unknown) {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ["name"])) {
    throw new ApiError("Send a valid name.", 400);
  }

  const login = parseUserLogin(value.name);
  if (!login) throw new ApiError("Send a valid name.", 400);
  return login;
}

function parseWallHold(value: unknown): WallHold | null {
  if (!isPlainObject(value)) return null;
  if (!hasOnlyKeys(value, ["id", "x", "y", "size", "outline"])) return null;
  if (
    typeof value.id !== "string" ||
    !recordIdPattern.test(value.id) ||
    !isCoordinate(value.x) ||
    !isCoordinate(value.y) ||
    !isSize(value.size) ||
    (value.outline !== undefined && !isHoldOutline(value.outline))
  ) {
    return null;
  }

  return { id: value.id, x: value.x, y: value.y, size: value.size,
    ...(value.outline === undefined ? {} : { outline: value.outline as HoldPoint[] }) };
}

function parseWallHoldsBody(value: unknown): WallHold[] {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["holds"]) ||
    !Array.isArray(value.holds) ||
    value.holds.length > MAX_WALL_HOLDS
  ) {
    throw new ApiError("Send a valid wall hold layout.", 400);
  }

  const holds: WallHold[] = [];
  const ids = new Set<string>();
  for (const valueHold of value.holds) {
    const hold = parseWallHold(valueHold);
    if (!hold || ids.has(hold.id)) {
      throw new ApiError("Every wall hold must have a unique valid position.", 400);
    }
    ids.add(hold.id);
    holds.push(hold);
  }

  return holds;
}

function parseWallHoldsWriteBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["holds", "expectedUpdatedAt", "profileId"]) ||
    typeof value.expectedUpdatedAt !== "number" ||
    !Number.isSafeInteger(value.expectedUpdatedAt) ||
    value.expectedUpdatedAt < 0 ||
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId)
  ) {
    throw new ApiError("Send a valid wall hold layout and revision.", 400);
  }

  return {
    holds: parseWallHoldsBody({ holds: value.holds }),
    expectedUpdatedAt: value.expectedUpdatedAt,
    profileId: value.profileId,
  };
}

function parseClimbHold(value: unknown): ClimbHold | null {
  if (!isPlainObject(value)) return null;
  if (!hasOnlyKeys(value, ["holdId", "x", "y", "size", "role", "outline", "circuitOrder"])) return null;
  if (
    (value.holdId !== undefined &&
      (typeof value.holdId !== "string" || !recordIdPattern.test(value.holdId))) ||
    !isCoordinate(value.x) ||
    !isCoordinate(value.y) ||
    !isSize(value.size) ||
    (value.outline !== undefined && !isHoldOutline(value.outline)) ||
    (value.circuitOrder !== undefined && !isCircuitOrder(value.circuitOrder)) ||
    typeof value.role !== "string" ||
    !holdRoles.has(value.role)
  ) {
    return null;
  }

  return {
    ...(value.holdId === undefined ? {} : { holdId: value.holdId }),
    x: value.x,
    y: value.y,
    size: value.size,
    role: value.role as ClimbHold["role"],
    ...(value.outline === undefined ? {} : { outline: value.outline as HoldPoint[] }),
    ...(value.circuitOrder === undefined ? {} : { circuitOrder: value.circuitOrder as number }),
  };
}

function parseClimbHolds(value: unknown, isCircuit = false, requireCompleteCircuit = true): ClimbHold[] {
  if (
    !Array.isArray(value) ||
    value.length < 2 ||
    value.length > MAX_CLIMB_HOLDS
  ) {
    throw new ApiError("Every climb hold must be valid and unique.", 400);
  }

  const holds: ClimbHold[] = [];
  const holdIds = new Set<string>();
  for (const valueHold of value) {
    const hold = parseClimbHold(valueHold);
    if (!hold || (hold.holdId !== undefined && holdIds.has(hold.holdId))) {
      throw new ApiError("Every climb hold must be valid and unique.", 400);
    }
    if (hold.holdId !== undefined) holdIds.add(hold.holdId);
    holds.push(hold);
  }

  if (
    !holds.some((hold) => hold.role === "start") ||
    !holds.some((hold) => hold.role === "finish")
  ) {
    throw new ApiError("A climb needs at least one start and one finish hold.", 400);
  }

  if (!hasValidCircuitHolds(holds, isCircuit)) {
    throw new ApiError("Circuits need a unique positive number on every handhold, and only handholds can be numbered.", 400);
  }
  if (isCircuit && requireCompleteCircuit && !hasCompleteCircuitSequence(holds)) {
    throw new ApiError("Circuit handhold numbers must include every number from 1 to the largest number.", 400);
  }
  return holds;
}

function parseDescription(value: unknown) {
  if (value === undefined) return undefined;
  if (!isClimbDescription(value)) throw new ApiError("Descriptions must be text of at most 2,000 characters.", 400);
  return value.trim();
}

function parseClimbBody(value: unknown, requireCompleteCircuit = true): Climb {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["id", "name", "description", "grade", "setter", "createdAt", "holds", "isCircuit", "isDraft"]) ||
    (value.isCircuit !== undefined && typeof value.isCircuit !== "boolean") ||
    (value.isDraft !== undefined && typeof value.isDraft !== "boolean")
  ) {
    throw new ApiError("Send valid climb details.", 400);
  }

  const name = typeof value.name === "string" ? value.name.trim() : "";
  const setter = normalizeDisplayName(value.setter);
  const id = value.id === undefined ? crypto.randomUUID() : value.id;
  const createdAt = value.createdAt === undefined ? Date.now() : value.createdAt;

  if (
    typeof id !== "string" ||
    !recordIdPattern.test(id) ||
    !name ||
    name.length > 50 ||
    typeof value.grade !== "string" ||
    !gradePattern.test(value.grade) ||
    !setter ||
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= 0
  ) {
    throw new ApiError("Send valid climb details.", 400);
  }

  const holds = parseClimbHolds(value.holds, value.isCircuit === true, requireCompleteCircuit);
  const description = parseDescription(value.description);

  return {
    id,
    name,
    grade: value.grade,
    setter,
    createdAt,
    holds,
    rockoApproved: false,
    ...(value.isCircuit === true ? { isCircuit: true } : {}),
    ...(value.isDraft === true ? { isDraft: true } : {}),
    ...(description ? { description } : {}),
  };
}

function parseClimbUpdateBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, [
      "name",
      "grade",
      "holds",
      "expectedWallUpdatedAt",
      "profileId",
      "description",
      "isCircuit",
      "isDraft",
    ]) ||
    (value.isCircuit !== undefined && typeof value.isCircuit !== "boolean") ||
    (value.isDraft !== undefined && typeof value.isDraft !== "boolean")
  ) {
    throw new ApiError("Send valid climb changes.", 400);
  }

  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (
    !name ||
    name.length > 50 ||
    typeof value.grade !== "string" ||
    !gradePattern.test(value.grade) ||
    typeof value.expectedWallUpdatedAt !== "number" ||
    !Number.isSafeInteger(value.expectedWallUpdatedAt) ||
    value.expectedWallUpdatedAt < 0 ||
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId)
  ) {
    throw new ApiError("Send valid climb changes.", 400);
  }

  return {
    name,
    grade: value.grade,
    description: parseDescription(value.description),
    holds: parseClimbHolds(value.holds, value.isCircuit === true),
    isCircuit: value.isCircuit === true,
    isDraft: typeof value.isDraft === "boolean" ? value.isDraft : undefined,
    expectedWallUpdatedAt: value.expectedWallUpdatedAt,
    profileId: value.profileId,
  };
}

function parseClimbDeleteBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["profileId"]) ||
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId)
  ) {
    throw new ApiError("Choose your user name before deleting.", 400);
  }

  return { profileId: value.profileId };
}

function parseRockoApprovalBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["profileId", "rockoApproved"]) ||
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId) ||
    typeof value.rockoApproved !== "boolean"
  ) {
    throw new ApiError(
      "Choose your user name before changing Rocko's approval.",
      400,
    );
  }

  return {
    profileId: value.profileId,
    rockoApproved: value.rockoApproved,
  };
}

function parseClimbWriteBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["climb", "expectedWallUpdatedAt", "profileId", "sendRating"]) ||
    typeof value.expectedWallUpdatedAt !== "number" ||
    !Number.isSafeInteger(value.expectedWallUpdatedAt) ||
    value.expectedWallUpdatedAt < 0
  ) {
    throw new ApiError("Send valid climb details and a wall revision.", 400);
  }

  if (
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId)
  ) {
    throw new ApiError("Choose your user name before saving.", 400);
  }

  const climb = parseClimbBody(value.climb);
  if (climb.isDraft && value.sendRating !== undefined) {
    throw new ApiError("Publish this draft before logging a send.", 400);
  }
  const initialSend = value.sendRating === undefined
    ? null
    : parseSendWriteBody({
        climbKind: "saved",
        climbId: climb.id,
        profileId: value.profileId,
        grade: climb.grade,
        rating: value.sendRating,
      });

  return {
    climb,
    expectedWallUpdatedAt: value.expectedWallUpdatedAt,
    profileId: value.profileId,
    initialSend,
  };
}

function parseSendWriteBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, [
      "climbKind",
      "climbId",
      "profileId",
      "grade",
      "rating",
    ]) ||
    !isClimbKind(value.climbKind) ||
    (value.climbKind === "demo"
      ? !isDemoClimbId(value.climbId)
      : !isSavedClimbId(value.climbId)) ||
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId) ||
    typeof value.grade !== "string" ||
    !gradePattern.test(value.grade) ||
    typeof value.rating !== "number" ||
    !Number.isInteger(value.rating) ||
    value.rating < 1 ||
    value.rating > 5
  ) {
    throw new ApiError(
      "Send a valid climb, user, grade, and rating from 1 to 5.",
      400,
    );
  }

  return {
    climbKind: value.climbKind,
    climbId: value.climbId,
    profileId: value.profileId,
    grade: value.grade,
    rating: value.rating,
  };
}

function parseSendDeleteBody(value: unknown) {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["climbKind", "climbId", "profileId"]) ||
    !isClimbKind(value.climbKind) ||
    (value.climbKind === "demo"
      ? !isDemoClimbId(value.climbId)
      : !isSavedClimbId(value.climbId)) ||
    typeof value.profileId !== "string" ||
    !recordIdPattern.test(value.profileId)
  ) {
    throw new ApiError("Send a valid climb and user.", 400);
  }

  return {
    climbKind: value.climbKind,
    climbId: value.climbId,
    profileId: value.profileId,
  };
}

async function readLimitedJson(request: Request, maximumBytes: number) {
  const contentType = (request.headers.get("Content-Type") || "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    throw new ApiError("Send JSON with an application/json content type.", 415);
  }

  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      throw new ApiError("The request size is invalid.", 400);
    }
    if (Number(contentLength) > maximumBytes) {
      throw new ApiError("The request is too large.", 413);
    }
  }

  if (!request.body) throw new ApiError("A JSON request body is required.", 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maximumBytes) {
      await reader.cancel();
      throw new ApiError("The request is too large.", 413);
    }
    chunks.push(value);
  }

  if (totalBytes === 0) throw new ApiError("A JSON request body is required.", 400);
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new ApiError("The request body is not valid JSON.", 400);
  }
}

function requireSameOrigin(request: Request) {
  const origin = request.headers.get("Origin");
  if (!origin || origin !== new URL(request.url).origin) {
    throw new ApiError("Cross-origin changes are not allowed.", 403);
  }
}

async function ensureClimbApprovalColumn(db: D1Database) {
  const hasApprovalColumn = async () => {
    const result = await db
      .prepare("PRAGMA table_info(climbs)")
      .all<TableInfoRow>();
    return result.results.some((column) => column.name === "rocko_approved");
  };

  if (await hasApprovalColumn()) return;

  try {
    await db
      .prepare(
        "ALTER TABLE climbs ADD COLUMN rocko_approved INTEGER NOT NULL DEFAULT 0",
      )
      .run();
  } catch (error) {
    // Two requests can observe the old schema at once. Only ignore a failed
    // ALTER when the other request successfully installed the column.
    if (!(await hasApprovalColumn())) throw error;
  }
}

async function ensureClimbSendGradeColumn(db: D1Database) {
  const hasGradeColumn = async () => {
    const result = await db
      .prepare("PRAGMA table_info(climb_sends)")
      .all<TableInfoRow>();
    return result.results.some((column) => column.name === "grade");
  };

  if (await hasGradeColumn()) return;

  try {
    await db
      .prepare("ALTER TABLE climb_sends ADD COLUMN grade TEXT")
      .run();
  } catch (error) {
    if (!(await hasGradeColumn())) throw error;
  }
}

async function ensureClimbCircuitColumn(db: D1Database) {
  const hasColumn = async () => {
    const result = await db.prepare("PRAGMA table_info(climbs)").all<TableInfoRow>();
    return result.results.some(column => column.name === "is_circuit");
  };
  if (await hasColumn()) return;
  try {
    await db.prepare("ALTER TABLE climbs ADD COLUMN is_circuit INTEGER NOT NULL DEFAULT 0").run();
  } catch (error) {
    if (!(await hasColumn())) throw error;
  }
}

async function ensureClimbDraftColumn(db: D1Database) {
  const hasColumn = async () => {
    const result = await db.prepare("PRAGMA table_info(climbs)").all<TableInfoRow>();
    return result.results.some(column => column.name === "draft_profile_id");
  };
  if (await hasColumn()) return;
  try {
    await db.prepare("ALTER TABLE climbs ADD COLUMN draft_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE").run();
  } catch (error) {
    if (!(await hasColumn())) throw error;
  }
}

// Workers I/O belongs to the request that started it. Cache only completion,
// never an I/O promise that a different (or canceled) request must resume.
const initializedDatabases = new WeakSet<D1Database>();

async function initializeSchema(db: D1Database) {
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS wall_configuration (
        id INTEGER PRIMARY KEY,
        holds_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS climbs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        grade TEXT NOT NULL,
        setter TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        holds_json TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        rocko_approved INTEGER NOT NULL DEFAULT 0,
        is_circuit INTEGER NOT NULL DEFAULT 0,
        draft_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE
      )
    `),
    db.prepare(`CREATE TABLE IF NOT EXISTS climb_lists (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS climb_list_entries (
      list_id TEXT NOT NULL REFERENCES climb_lists(id) ON DELETE CASCADE,
      climb_id TEXT NOT NULL REFERENCES climbs(id) ON DELETE CASCADE,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (list_id, climb_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_climb_lists_profile_id ON climb_lists(profile_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_climb_list_entries_climb_id ON climb_list_entries(climb_id)"),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS deleted_climbs (
        id TEXT PRIMARY KEY,
        deleted_at INTEGER NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS climb_sends (
        climb_kind TEXT NOT NULL CHECK (climb_kind IN ('demo', 'saved')),
        climb_id TEXT NOT NULL,
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        grade TEXT,
        rating INTEGER NOT NULL CHECK (rating IN (1, 2, 3, 4, 5)),
        sent_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (climb_kind, climb_id, profile_id)
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_climbs_created_at
      ON climbs(created_at)
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_climb_sends_profile_id
      ON climb_sends(profile_id)
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_profiles_name_nocase
      ON profiles(name COLLATE NOCASE)
    `),
    db.prepare(`
      INSERT OR IGNORE INTO wall_configuration (id, holds_json, updated_at)
      VALUES (?, ?, ?)
    `).bind(WALL_CONFIGURATION_ID, "[]", 0),
  ]);
  await ensureClimbApprovalColumn(db);
  await ensureClimbCircuitColumn(db);
  await ensureClimbDraftColumn(db);
  await ensureClimbSendGradeColumn(db);
  const columns = await db.prepare("PRAGMA table_info(climbs)").all<TableInfoRow>();
  if (!columns.results.some(column => column.name === "description")) {
    try {
      await db.prepare("ALTER TABLE climbs ADD COLUMN description TEXT NOT NULL DEFAULT ''").run();
    } catch (error) {
      const recheck = await db.prepare("PRAGMA table_info(climbs)").all<TableInfoRow>();
      if (!recheck.results.some(column => column.name === "description")) throw error;
    }
  }
}

async function ensureSchema(db: D1Database) {
  if (initializedDatabases.has(db)) return;

  // Concurrent cold requests initialize independently. CREATE IF NOT EXISTS
  // and the column checks above are already safe when initialization overlaps.
  await initializeSchema(db);
  initializedDatabases.add(db);
}

function rowToProfile(row: ProfileRow): Profile {
  const name = normalizeProfileName(row.name);
  if (
    !recordIdPattern.test(row.id) ||
    !name ||
    !Number.isSafeInteger(row.created_at) ||
    row.created_at <= 0
  ) {
    throw new ApiError("A saved user profile is invalid.", 500);
  }
  return { id: row.id, name, createdAt: row.created_at };
}

async function loadCanonicalProfile(db: D1Database, profileId: string) {
  const row = await db
    .prepare(
      `SELECT canonical.id, canonical.name, canonical.created_at
       FROM profiles AS requested
       JOIN profiles AS canonical
         ON canonical.name = requested.name COLLATE NOCASE
       WHERE requested.id = ?
       ORDER BY canonical.created_at ASC, canonical.id ASC
       LIMIT 1`,
    )
    .bind(profileId)
    .first<ProfileRow>();
  return row ? rowToProfile(row) : null;
}

export async function isAdminProfileId(
  db: D1Database,
  profileId: string | null,
) {
  if (!profileId || !recordIdPattern.test(profileId)) return false;
  await ensureSchema(db);
  const profile = await loadCanonicalProfile(db, profileId);
  return Boolean(profile && isAdminUserName(profile.name));
}

async function loadViewingProfile(request: Request, db: D1Database) {
  const profileId = request.headers.get(ACTIVE_USER_PROFILE_HEADER) ??
    parseUserProfileCookie(request.headers.get("Cookie"))?.id;
  return profileId && recordIdPattern.test(profileId)
    ? loadCanonicalProfile(db, profileId)
    : null;
}

function requireClimbVisibility(row: Pick<ClimbRow, "draft_profile_id">, profile: Profile | null) {
  if (row.draft_profile_id != null && row.draft_profile_id !== profile?.id) {
    throw new ApiError("Climb not found.", 404);
  }
}

function requireClimbManager(
  profile: Profile,
  setter: string,
  action: "edit" | "delete",
) {
  if (isAdminUserName(profile.name) || isSameUserName(profile.name, setter)) {
    return;
  }

  throw new ApiError(`You can only ${action} climbs you set.`, 403);
}

function parseStoredHolds(raw: string): WallHold[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseWallHoldsBody({ holds: parsed });
  } catch {
    throw new ApiError("The saved wall layout is invalid.", 500);
  }
}

function rowToClimb(row: ClimbRow): Climb {
  try {
    if (row.rocko_approved !== 0 && row.rocko_approved !== 1) {
      throw new Error("Invalid Rocko approval value.");
    }
    if (row.is_circuit !== 0 && row.is_circuit !== 1) {
      throw new Error("Invalid circuit value.");
    }
    if (row.draft_profile_id != null && !recordIdPattern.test(row.draft_profile_id)) {
      throw new Error("Invalid draft owner.");
    }
    const holds: unknown = JSON.parse(row.holds_json);
    return {
      // Older circuits with gaps remain readable so their setter can fix them.
      ...parseClimbBody({
        id: row.id,
        name: row.name,
        grade: row.grade,
        description: row.description,
        setter: row.setter,
        createdAt: row.created_at,
        holds,
        isCircuit: row.is_circuit === 1,
        isDraft: row.draft_profile_id != null,
      }, false),
      rockoApproved: row.rocko_approved === 1,
      ...(row.draft_profile_id != null ? { draftOwnerId: row.draft_profile_id } : {}),
    };
  } catch {
    throw new ApiError("A saved climb is invalid.", 500);
  }
}

function consensusGradeNumber(row: ConsensusGradeRow) {
  if (
    !isSavedClimbId(row.climb_id) ||
    !Number.isInteger(row.consensus_grade) ||
    row.consensus_grade < 0 ||
    row.consensus_grade > 17
  ) {
    throw new ApiError("A saved consensus grade is invalid.", 500);
  }
  return row.consensus_grade;
}

async function loadConsensusGradeMap(db: D1Database) {
  const result = await db
    .prepare(
      `SELECT climb_id,
              CAST(ROUND(AVG(CAST(SUBSTR(grade, 2) AS INTEGER))) AS INTEGER)
                AS consensus_grade
       FROM climb_sends
       WHERE climb_kind = 'saved' AND grade IS NOT NULL
       GROUP BY climb_id`,
    )
    .all<ConsensusGradeRow>();
  return new Map(
    result.results.map((row) => [row.climb_id, consensusGradeNumber(row)]),
  );
}

async function loadConsensusGrade(db: D1Database, climbId: string) {
  const row = await db
    .prepare(
      `SELECT climb_id,
              CAST(ROUND(AVG(CAST(SUBSTR(grade, 2) AS INTEGER))) AS INTEGER)
                AS consensus_grade
       FROM climb_sends
       WHERE climb_kind = 'saved' AND climb_id = ? AND grade IS NOT NULL
       GROUP BY climb_id`,
    )
    .bind(climbId)
    .first<ConsensusGradeRow>();
  return row ? consensusGradeNumber(row) : null;
}

function withConsensusGrade(
  climb: ResolvedClimb,
  consensusGrade: number | null,
): ClimbForRead {
  return {
    ...climb,
    grade: consensusGrade === null ? climb.grade : `V${consensusGrade}`,
    setterGrade: climb.grade,
  };
}

function isMatchingLegacyClimb(existing: Climb, submitted: Climb) {
  return (
    existing.setter === "You" &&
    existing.id === submitted.id &&
    existing.name === submitted.name &&
    existing.grade === submitted.grade &&
    (existing.isDraft === true) === (submitted.isDraft === true) &&
    existing.createdAt === submitted.createdAt
  );
}

function resolveClimbHolds(
  climbHolds: ClimbHold[],
  wallHolds: WallHold[],
) {
  const wallHoldsById = new Map(wallHolds.map((hold) => [hold.id, hold]));
  const usedIds = new Set<string>();

  return climbHolds.map((hold) => {
    if (hold.holdId) {
      const current = wallHoldsById.get(hold.holdId);
      if (!current || usedIds.has(current.id)) {
        throw new ApiError(
          "Every climb hold must be one of the saved wall spots.",
          400,
        );
      }

      usedIds.add(current.id);
      return { ...hold, x: current.x, y: current.y, size: current.size, outline: current.outline };
    }

    const matches = wallHolds
      .filter((wallHold) => !usedIds.has(wallHold.id))
      .map((wallHold) => ({
        wallHold,
        distance: Math.hypot(wallHold.x - hold.x, wallHold.y - hold.y),
      }))
      .sort((a, b) => a.distance - b.distance);
    const match = matches[0];
    const runnerUp = matches[1];
    if (
      !match ||
      match.distance > MAX_LEGACY_HOLD_MATCH_DISTANCE ||
      (runnerUp &&
        runnerUp.distance - match.distance < MIN_LEGACY_HOLD_MATCH_GAP)
    ) {
      throw new ApiError(
        "A climb hold could not be matched safely. Align the preset spots in Wall Setup and try again.",
        409,
      );
    }

    usedIds.add(match.wallHold.id);
    return {
      ...hold,
      holdId: match.wallHold.id,
      x: match.wallHold.x,
      y: match.wallHold.y,
      size: match.wallHold.size,
      outline: match.wallHold.outline,
    };
  });
}

function resolveClimbForRead(
  climb: Climb,
  wallHolds: WallHold[],
): ResolvedClimb {
  try {
    return {
      ...climb,
      holds: resolveClimbHolds(climb.holds, wallHolds),
      outdated: false,
    };
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      (error.status !== 400 && error.status !== 409)
    ) {
      throw error;
    }
  }

  const wallHoldsById = new Map(wallHolds.map((hold) => [hold.id, hold]));
  return {
    ...climb,
    outdated: true,
    holds: climb.holds.map((hold) => {
      const current = hold.holdId ? wallHoldsById.get(hold.holdId) : undefined;
      return current
        ? { ...hold, x: current.x, y: current.y, size: current.size, outline: current.outline }
        : hold;
    }),
  };
}

async function loadWallConfiguration(db: D1Database) {
  const row = await db
    .prepare(
      "SELECT holds_json, updated_at FROM wall_configuration WHERE id = ?",
    )
    .bind(WALL_CONFIGURATION_ID)
    .first<WallConfigurationRow>();
  if (!row) throw new ApiError("The wall layout is unavailable.", 500);
  return row;
}

async function handleWallHolds(request: Request, db: D1Database) {
  if (request.method === "GET") {
    const row = await loadWallConfiguration(db);

    return json({
      holds: parseStoredHolds(row.holds_json),
      updatedAt: row.updated_at,
    });
  }

  if (request.method === "PUT") {
    requireSameOrigin(request);
    const { holds, expectedUpdatedAt, profileId } = parseWallHoldsWriteBody(
      await readLimitedJson(request, MAX_WALL_HOLDS_BODY_BYTES),
    );
    const profile = await loadCanonicalProfile(db, profileId);
    if (!profile) {
      throw new ApiError("Choose your user name again before saving.", 400);
    }
    if (!isAdminUserName(profile.name)) {
      throw new ApiError("Only Admin can change the wall setup.", 403);
    }
    const currentConfiguration = await loadWallConfiguration(db);
    if (currentConfiguration.updated_at !== expectedUpdatedAt) {
      throw new ApiError(
        "The wall spots changed in another tab. Reload them and try again.",
        409,
      );
    }

    const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1);
    const updated = await db
      .prepare(
        "UPDATE wall_configuration SET holds_json = ?, updated_at = ? WHERE id = ? AND updated_at = ? RETURNING updated_at",
      )
      .bind(
        JSON.stringify(holds),
        updatedAt,
        WALL_CONFIGURATION_ID,
        expectedUpdatedAt,
      )
      .first<{ updated_at: number }>();
    if (!updated) {
      throw new ApiError(
        "The wall spots changed in another tab. Reload them and try again.",
        409,
      );
    }

    return json({ holds, updatedAt });
  }

  return methodNotAllowed(["GET", "PUT"]);
}

async function handleProfiles(request: Request, db: D1Database) {
  if (request.method === "GET") {
    const result = await db
      .prepare(
        `SELECT current.id, current.name, current.created_at
         FROM profiles AS current
         WHERE NOT EXISTS (
           SELECT 1 FROM profiles AS earlier
           WHERE earlier.name = current.name COLLATE NOCASE
             AND (
               earlier.created_at < current.created_at OR
               (earlier.created_at = current.created_at AND earlier.id < current.id)
             )
         )
         ORDER BY current.name COLLATE NOCASE ASC,
                  current.created_at ASC,
                  current.id ASC
         LIMIT 200`,
      )
      .all<ProfileRow>();
    return json({ profiles: result.results.map(rowToProfile) });
  }

  if (request.method !== "POST") {
    return methodNotAllowed(["GET", "POST"]);
  }

  requireSameOrigin(request);
  const { name, softMode, blindMode } = parseProfileBody(
    await readLimitedJson(request, MAX_PROFILE_BODY_BYTES),
  );
  const candidate: Profile = {
    id: crypto.randomUUID(),
    name,
    createdAt: Date.now(),
  };
  const inserted = await db
    .prepare(
      `INSERT INTO profiles (id, name, created_at)
       SELECT ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM profiles WHERE name = ? COLLATE NOCASE
       )
       RETURNING id, name, created_at`,
    )
    .bind(candidate.id, candidate.name, candidate.createdAt, candidate.name)
    .first<ProfileRow>();
  const sessionProfile = (row: ProfileRow) => ({
    ...rowToProfile(row),
    ...(softMode ? { softMode: true } : {}),
    ...(blindMode ? { blindMode: true } : {}),
  });
  if (inserted) return json({ profile: sessionProfile(inserted) }, 201);

  const existingProfile = await db
    .prepare(
      `SELECT id, name, created_at FROM profiles
       WHERE name = ? COLLATE NOCASE
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .bind(name)
    .first<ProfileRow>();
  if (!existingProfile) {
    throw new ApiError("The user profile could not be created.", 500);
  }
  return json({ profile: sessionProfile(existingProfile) });
}

function referenceFromRow(row: {
  climb_kind: string;
  climb_id: string;
}): { climbKind: ClimbKind; climbId: string } {
  if (
    !isClimbKind(row.climb_kind) ||
    (row.climb_kind === "demo"
      ? !isDemoClimbId(row.climb_id)
      : !isSavedClimbId(row.climb_id))
  ) {
    throw new ApiError("A saved climb rating is invalid.", 500);
  }
  return { climbKind: row.climb_kind, climbId: row.climb_id };
}

function activityFromAggregate(
  row: SendAggregateRow,
  userRating = row.user_rating ?? null,
) {
  const reference = referenceFromRow(row);
  if (
    !isFiniteNumber(row.average_rating) ||
    row.average_rating < 1 ||
    row.average_rating > 5 ||
    !Number.isSafeInteger(row.rating_count) ||
    row.rating_count < 1 ||
    (userRating !== null &&
      (!Number.isInteger(userRating) || userRating < 1 || userRating > 5))
  ) {
    throw new ApiError("A saved climb rating is invalid.", 500);
  }

  return {
    ...reference,
    averageRating: row.average_rating,
    ratingCount: row.rating_count,
    userRating,
  };
}

function logbookEntryFromRow(row: ClimbLogbookRow) {
  const profileName = normalizeProfileName(row.profile_name);
  if (
    !recordIdPattern.test(row.profile_id) ||
    !profileName ||
    (row.grade !== null && !gradePattern.test(row.grade)) ||
    !Number.isInteger(row.rating) ||
    row.rating < 1 ||
    row.rating > 5
  ) {
    throw new ApiError("A saved climb logbook entry is invalid.", 500);
  }

  return { profileName, grade: row.grade, rating: row.rating };
}

function prepareSendUpsert(
  db: D1Database,
  send: ReturnType<typeof parseSendWriteBody>,
  profileId: string,
) {
  const now = Date.now();
  const upsert = send.climbKind === "demo"
    ? db.prepare(
        `INSERT INTO climb_sends
           (climb_kind, climb_id, profile_id, grade, rating, sent_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (climb_kind, climb_id, profile_id)
         DO UPDATE SET grade = excluded.grade,
                       rating = excluded.rating,
                       updated_at = excluded.updated_at
         RETURNING climb_kind, climb_id, profile_id, grade, rating, sent_at, updated_at`,
      )
    : db.prepare(
        `INSERT INTO climb_sends
           (climb_kind, climb_id, profile_id, grade, rating, sent_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM climbs WHERE id = ? AND draft_profile_id IS NULL)
         ON CONFLICT (climb_kind, climb_id, profile_id)
         DO UPDATE SET grade = excluded.grade,
                       rating = excluded.rating,
                       updated_at = excluded.updated_at
         RETURNING climb_kind, climb_id, profile_id, grade, rating, sent_at, updated_at`,
      );

  return upsert.bind(
    send.climbKind,
    send.climbId,
    profileId,
    send.grade,
    send.rating,
    now,
    now,
    ...(send.climbKind === "saved" ? [send.climbId] : []),
  );
}

async function handleSends(request: Request, db: D1Database) {
  if (request.method === "GET") {
    const searchParams = new URL(request.url).searchParams;
    const profileId = searchParams.get("profileId");
    if (!profileId || !recordIdPattern.test(profileId)) {
      throw new ApiError("Choose your user name before loading sends.", 400);
    }
    const profile = await loadCanonicalProfile(db, profileId);
    if (!profile) {
      throw new ApiError("Choose your user name again before loading sends.", 404);
    }

    const requestedClimbKind = searchParams.get("climbKind");
    const requestedClimbId = searchParams.get("climbId");
    const isDetailRequest =
      requestedClimbKind !== null || requestedClimbId !== null;
    if (isDetailRequest) {
      if (!isClimbKind(requestedClimbKind)) {
        throw new ApiError("Choose a valid climb before loading its logbook.", 400);
      }

      let climbId: string;
      if (requestedClimbKind === "demo") {
        if (!isDemoClimbId(requestedClimbId)) {
          throw new ApiError(
            "Choose a valid climb before loading its logbook.",
            400,
          );
        }
        climbId = requestedClimbId;
      } else {
        if (!isSavedClimbId(requestedClimbId)) {
          throw new ApiError(
            "Choose a valid climb before loading its logbook.",
            400,
          );
        }
        climbId = requestedClimbId;
      }

      if (requestedClimbKind === "saved") {
        const savedClimb = await db
          .prepare("SELECT id, draft_profile_id FROM climbs WHERE id = ?")
          .bind(climbId)
          .first<Pick<ClimbRow, "id" | "draft_profile_id">>();
        if (!savedClimb) {
          const wasDeleted = await db
            .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
            .bind(climbId)
            .first<{ id: string }>();
          if (wasDeleted) throw new ApiError("This climb was deleted.", 410);
          throw new ApiError("Climb not found.", 404);
        }
        requireClimbVisibility(savedClimb, profile);
      }

      const logbookResult = await db
        .prepare(
          `SELECT send.profile_id, profile.name AS profile_name,
                  send.grade, send.rating
           FROM climb_sends AS send
           JOIN profiles AS profile ON profile.id = send.profile_id
           WHERE send.climb_kind = ? AND send.climb_id = ?
           ORDER BY send.sent_at DESC,
                    profile.name COLLATE NOCASE ASC,
                    profile.id ASC`,
        )
        .bind(requestedClimbKind, climbId)
        .all<ClimbLogbookRow>();
      const logbookEntries = logbookResult.results.map(logbookEntryFromRow);
      const currentProfileIndex = logbookResult.results.findIndex(
        (row) => row.profile_id === profile.id,
      );
      const userGrade =
        currentProfileIndex < 0
          ? null
          : logbookResult.results[currentProfileIndex].grade;
      const userRating =
        currentProfileIndex < 0
          ? null
          : logbookEntries[currentProfileIndex].rating;
      const ratingCount = logbookEntries.length;
      const averageRating = ratingCount
        ? Math.round(
            (logbookEntries.reduce(
              (total, entry) => total + entry.rating,
              0,
            ) /
              ratingCount) *
              10,
          ) / 10
        : null;

      return json({
        activities:
          averageRating === null
            ? []
            : [
                activityFromAggregate(
                  {
                    climb_kind: requestedClimbKind,
                    climb_id: climbId,
                    average_rating: averageRating,
                    rating_count: ratingCount,
                  },
                  userRating,
                ),
              ],
        logbookEntries,
        userGrade,
      });
    }

    const aggregateResult = await db
      .prepare(
        `SELECT climb_kind, climb_id,
                ROUND(AVG(rating), 1) AS average_rating,
                COUNT(*) AS rating_count,
                MAX(CASE WHEN profile_id = ? THEN rating END) AS user_rating
         FROM climb_sends
         WHERE climb_kind <> 'saved' OR climb_id IN (SELECT id FROM climbs WHERE draft_profile_id IS NULL)
         GROUP BY climb_kind, climb_id
         ORDER BY climb_kind ASC, climb_id ASC`,
      )
      .bind(profile.id)
      .all<SendAggregateRow>();

    return json({
      activities: aggregateResult.results.flatMap((row) => {
        if (row.climb_kind === "demo" && !isDemoClimbId(row.climb_id)) {
          return [];
        }
        return [activityFromAggregate(row)];
      }),
    });
  }

  if (request.method === "POST") {
    requireSameOrigin(request);
    const send = parseSendWriteBody(
      await readLimitedJson(request, MAX_SEND_BODY_BYTES),
    );
    const profile = await loadCanonicalProfile(db, send.profileId);
    if (!profile) {
      throw new ApiError("Choose your user name again before saving.", 400);
    }

    if (send.climbKind === "saved") {
      const climb = await db.prepare("SELECT id, draft_profile_id FROM climbs WHERE id = ?")
        .bind(send.climbId).first<Pick<ClimbRow, "id" | "draft_profile_id">>();
      if (climb) {
        requireClimbVisibility(climb, profile);
        if (climb.draft_profile_id != null) throw new ApiError("Publish this draft before logging a send.", 409);
      }
    }
    const saved = await prepareSendUpsert(db, send, profile.id)
      .first<ClimbSendRow>();
    if (!saved) {
      const wasDeleted = await db
        .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
        .bind(send.climbId)
        .first<{ id: string }>();
      if (wasDeleted) throw new ApiError("This climb was deleted.", 410);
      throw new ApiError("Climb not found.", 404);
    }

    const aggregate = await db
      .prepare(
        `SELECT climb_kind, climb_id,
                ROUND(AVG(rating), 1) AS average_rating,
                COUNT(*) AS rating_count
         FROM climb_sends
         WHERE climb_kind = ? AND climb_id = ?
         GROUP BY climb_kind, climb_id`,
      )
      .bind(send.climbKind, send.climbId)
      .first<SendAggregateRow>();
    if (!aggregate) {
      if (send.climbKind === "saved") {
        const wasDeleted = await db
          .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
          .bind(send.climbId)
          .first<{ id: string }>();
        if (wasDeleted) throw new ApiError("This climb was deleted.", 410);
      }
      throw new ApiError("The saved climb rating could not be loaded.", 500);
    }

    return json({
      activities: [activityFromAggregate(aggregate, saved.rating)],
    });
  }

  if (request.method === "DELETE") {
    requireSameOrigin(request);
    const send = parseSendDeleteBody(
      await readLimitedJson(request, MAX_SEND_BODY_BYTES),
    );
    const profile = await loadCanonicalProfile(db, send.profileId);
    if (!profile) {
      throw new ApiError(
        "Choose your user name again before removing the send.",
        400,
      );
    }

    await db
      .prepare(
        `DELETE FROM climb_sends
         WHERE climb_kind = ? AND climb_id = ? AND profile_id = ?`,
      )
      .bind(send.climbKind, send.climbId, profile.id)
      .run();
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return methodNotAllowed(["GET", "POST", "DELETE"]);
}

async function handleProfileDetail(
  request: Request,
  db: D1Database,
  encodedId: string,
) {
  if (request.method !== "GET") return methodNotAllowed(["GET"]);

  let id: string;
  try {
    id = decodeURIComponent(encodedId);
  } catch {
    throw new ApiError("The user profile id is invalid.", 400);
  }
  if (!recordIdPattern.test(id)) {
    throw new ApiError("The user profile id is invalid.", 400);
  }

  const profile = await loadCanonicalProfile(db, id);
  if (!profile) throw new ApiError("User profile not found.", 404);

  return json({ profile });
}

async function handleClimbs(request: Request, db: D1Database) {
  if (request.method === "GET") {
    const profile = await loadViewingProfile(request, db);
    const [result, wallConfiguration, consensusGrades] = await Promise.all([
      db
        .prepare(
          "SELECT id, name, grade, setter, created_at, holds_json, rocko_approved, description, is_circuit, draft_profile_id FROM climbs WHERE draft_profile_id IS NULL OR draft_profile_id = ? ORDER BY created_at DESC, id ASC",
        )
        .bind(profile?.id ?? null)
        .all<ClimbRow>(),
      loadWallConfiguration(db),
      loadConsensusGradeMap(db),
    ]);
    const wallHolds = parseStoredHolds(wallConfiguration.holds_json);
    return json({
      climbs: result.results.map((row) =>
        withConsensusGrade(
          resolveClimbForRead(rowToClimb(row), wallHolds),
          consensusGrades.get(row.id) ?? null,
        ),
      ),
    });
  }

  if (request.method === "POST") {
    requireSameOrigin(request);
    const { climb: parsedClimb, expectedWallUpdatedAt, profileId, initialSend } =
      parseClimbWriteBody(
        await readLimitedJson(request, MAX_CLIMB_BODY_BYTES),
      );
    const profile = await loadCanonicalProfile(db, profileId);
    if (!profile) {
      throw new ApiError("Choose your user name again before saving.", 400);
    }
    const setter = profile.name;
    const existing = await db
      .prepare(
        "SELECT id, name, grade, setter, created_at, holds_json, rocko_approved, description, is_circuit, draft_profile_id FROM climbs WHERE id = ?",
      )
      .bind(parsedClimb.id)
      .first<ClimbRow>();
    if (existing) {
      requireClimbVisibility(existing, profile);
      const existingClimb = rowToClimb(existing);
      if (initialSend || !isMatchingLegacyClimb(existingClimb, parsedClimb)) {
        throw new ApiError("A climb with this id already exists.", 409);
      }

      let claimedHolds = existingClimb.holds;
      const wallConfiguration = await loadWallConfiguration(db);
      const wallHolds = parseStoredHolds(wallConfiguration.holds_json);
      try {
        claimedHolds = resolveClimbHolds(
          existingClimb.holds,
          wallHolds,
        );
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          (error.status !== 400 && error.status !== 409)
        ) {
          throw error;
        }
        // Attribution can still succeed if an old coordinate-only climb no
        // longer lines up with the current wall photo.
      }

      await db
        .prepare(
          "UPDATE climbs SET setter = ?, holds_json = ? WHERE id = ? AND setter = ?",
        )
        .bind(setter, JSON.stringify(claimedHolds), parsedClimb.id, "You")
        .run();
      const claimed = await db
        .prepare(
          "SELECT id, name, grade, setter, created_at, holds_json, rocko_approved, description, is_circuit, draft_profile_id FROM climbs WHERE id = ?",
        )
        .bind(parsedClimb.id)
        .first<ClimbRow>();
      if (!claimed || rowToClimb(claimed).setter !== setter) {
        throw new ApiError("A climb with this id already exists.", 409);
      }

      return json({
        climb: withConsensusGrade(
          resolveClimbForRead(rowToClimb(claimed), wallHolds),
          await loadConsensusGrade(db, claimed.id),
        ),
      });
    }

    const wasDeleted = await db
      .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
      .bind(parsedClimb.id)
      .first<{ id: string }>();
    if (wasDeleted) {
      throw new ApiError("This climb was deleted and cannot be restored.", 410);
    }

    const wallConfiguration = await loadWallConfiguration(db);
    if (wallConfiguration.updated_at !== expectedWallUpdatedAt) {
      throw new ApiError(
        "The wall spots changed while you were setting. Reload the wall and try again.",
        409,
      );
    }
    const wallHolds = parseStoredHolds(wallConfiguration.holds_json);
    const climb: Climb = {
      ...parsedClimb,
      ...(parsedClimb.isDraft ? { draftOwnerId: profile.id } : {}),
      setter,
      holds: resolveClimbHolds(parsedClimb.holds, wallHolds),
    };

    try {
      const insertClimb = db
        .prepare(
          `INSERT INTO climbs (id, name, grade, setter, created_at, holds_json, description, is_circuit, draft_profile_id)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM wall_configuration WHERE id = ? AND updated_at = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM deleted_climbs WHERE id = ?
           )
           RETURNING id`,
        )
        .bind(
          climb.id,
          climb.name,
          climb.grade,
          climb.setter,
          climb.createdAt,
          JSON.stringify(climb.holds),
          climb.description ?? "",
          climb.isCircuit ? 1 : 0,
          climb.draftOwnerId ?? null,
          WALL_CONFIGURATION_ID,
          expectedWallUpdatedAt,
          climb.id,
        );
      // D1 batches are transactional: a failed send rolls back its new climb.
      const inserted = initialSend
        ? (await db.batch<{ id: string }>([
            insertClimb,
            prepareSendUpsert(db, initialSend, profile.id),
          ]))[0].results[0]
        : await insertClimb.first<{ id: string }>();
      if (!inserted) {
        const deletedDuringSave = await db
          .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
          .bind(climb.id)
          .first<{ id: string }>();
        if (deletedDuringSave) {
          throw new ApiError(
            "This climb was deleted and cannot be restored.",
            410,
          );
        }
        throw new ApiError(
          "The wall spots changed while you were setting. Reload the wall and try again.",
          409,
        );
      }
    } catch (error) {
      if (
        error instanceof Error &&
        /UNIQUE constraint failed:\s*climbs\.id/i.test(error.message)
      ) {
        throw new ApiError("A climb with this id already exists.", 409);
      }
      throw error;
    }

    return json(
      {
        climb: withConsensusGrade(
          resolveClimbForRead(climb, wallHolds),
          null,
        ),
      },
      201,
    );
  }

  return methodNotAllowed(["GET", "POST"]);
}

async function handleRockoApproval(
  request: Request,
  db: D1Database,
  encodedId: string,
) {
  if (request.method !== "PUT") return methodNotAllowed(["PUT"]);

  let id: string;
  try {
    id = decodeURIComponent(encodedId);
  } catch {
    throw new ApiError("The climb id is invalid.", 400);
  }
  if (!recordIdPattern.test(id)) {
    throw new ApiError("The climb id is invalid.", 400);
  }

  requireSameOrigin(request);
  const { profileId, rockoApproved } = parseRockoApprovalBody(
    await readLimitedJson(request, MAX_PROFILE_BODY_BYTES),
  );
  const profile = await loadCanonicalProfile(db, profileId);
  if (!profile) {
    throw new ApiError(
      "Choose your user name again before changing Rocko's approval.",
      400,
    );
  }
  if (!isAdminUserName(profile.name)) {
    throw new ApiError("Only Admin can change Rocko's approval.", 403);
  }

  const updated = await db
    .prepare(
      `UPDATE climbs
       SET rocko_approved = ?
       WHERE id = ? AND draft_profile_id IS NULL
       RETURNING id, name, grade, setter, created_at, holds_json, rocko_approved, description, is_circuit, draft_profile_id`,
    )
    .bind(rockoApproved ? 1 : 0, id)
    .first<ClimbRow>();
  if (!updated) {
    const wasDeleted = await db
      .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
      .bind(id)
      .first<{ id: string }>();
    if (wasDeleted) throw new ApiError("This climb was deleted.", 410);
    throw new ApiError("Climb not found.", 404);
  }

  const [wallConfiguration, consensusGrade] = await Promise.all([
    loadWallConfiguration(db),
    loadConsensusGrade(db, updated.id),
  ]);
  const wallHolds = parseStoredHolds(wallConfiguration.holds_json);
  return json({
    climb: withConsensusGrade(
      resolveClimbForRead(rowToClimb(updated), wallHolds),
      consensusGrade,
    ),
  });
}

async function handleClimbDetail(
  request: Request,
  db: D1Database,
  encodedId: string,
) {
  if (
    request.method !== "GET" &&
    request.method !== "PUT" &&
    request.method !== "DELETE"
  ) {
    return methodNotAllowed(["GET", "PUT", "DELETE"]);
  }

  let id: string;
  try {
    id = decodeURIComponent(encodedId);
  } catch {
    throw new ApiError("The climb id is invalid.", 400);
  }
  if (!recordIdPattern.test(id)) {
    throw new ApiError("The climb id is invalid.", 400);
  }

  if (request.method === "PUT" || request.method === "DELETE") {
    requireSameOrigin(request);
  }

  const row = await db
    .prepare(
      "SELECT id, name, grade, setter, created_at, holds_json, rocko_approved, description, is_circuit, draft_profile_id FROM climbs WHERE id = ?",
    )
    .bind(id)
    .first<ClimbRow>();
  if (!row) {
    const wasDeleted = await db
      .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
      .bind(id)
      .first<{ id: string }>();
    if (wasDeleted) throw new ApiError("This climb was deleted.", 410);
    throw new ApiError("Climb not found.", 404);
  }

  if (request.method === "DELETE") {
    const { profileId } = parseClimbDeleteBody(
      await readLimitedJson(request, MAX_PROFILE_BODY_BYTES),
    );
    const profile = await loadCanonicalProfile(db, profileId);
    if (!profile) {
      throw new ApiError("Choose your user name again before deleting.", 400);
    }
    requireClimbVisibility(row, profile);
    requireClimbManager(profile, row.setter, "delete");

    await db.batch([
      db
        .prepare(
          "INSERT OR IGNORE INTO deleted_climbs (id, deleted_at) VALUES (?, ?)",
        )
        .bind(id, Date.now()),
      db
        .prepare(
          "DELETE FROM climb_sends WHERE climb_kind = ? AND climb_id = ?",
        )
        .bind("saved", id),
      db.prepare("DELETE FROM climbs WHERE id = ?").bind(id),
    ]);
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store" },
    });
  }

  if (request.method === "PUT") {
    const changes = parseClimbUpdateBody(
      await readLimitedJson(request, MAX_CLIMB_BODY_BYTES),
    );
    const profile = await loadCanonicalProfile(db, changes.profileId);
    if (!profile) {
      throw new ApiError("Choose your user name again before saving.", 400);
    }
    requireClimbVisibility(row, profile);
    if (changes.isDraft === true && row.draft_profile_id == null) {
      throw new ApiError("Published climbs cannot be changed into drafts.", 400);
    }
    requireClimbManager(profile, row.setter, "edit");

    const wallConfiguration = await loadWallConfiguration(db);
    if (wallConfiguration.updated_at !== changes.expectedWallUpdatedAt) {
      throw new ApiError(
        "The wall spots changed while you were editing. Reload the wall and try again.",
        409,
      );
    }

    const wallHolds = parseStoredHolds(wallConfiguration.holds_json);
    const holds = resolveClimbHolds(changes.holds, wallHolds);
    const updated = await db
      .prepare(
        `UPDATE climbs
         SET name = ?, grade = ?, holds_json = ?, description = COALESCE(?, description), is_circuit = ?,
             draft_profile_id = CASE WHEN ? = 0 THEN NULL ELSE draft_profile_id END
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM wall_configuration WHERE id = ? AND updated_at = ?
           )
         RETURNING id, name, grade, setter, created_at, holds_json, rocko_approved, description, is_circuit, draft_profile_id`,
      )
      .bind(
        changes.name,
        changes.grade,
        JSON.stringify(holds),
        changes.description ?? null,
        changes.isCircuit ? 1 : 0,
        changes.isDraft === false ? 0 : 1,
        id,
        WALL_CONFIGURATION_ID,
        changes.expectedWallUpdatedAt,
      )
      .first<ClimbRow>();
    if (!updated) {
      const wasDeleted = await db
        .prepare("SELECT id FROM deleted_climbs WHERE id = ?")
        .bind(id)
        .first<{ id: string }>();
      if (wasDeleted) throw new ApiError("This climb was deleted.", 410);
      throw new ApiError(
        "The wall spots changed while you were editing. Reload the wall and try again.",
        409,
      );
    }

    return json({
      climb: withConsensusGrade(
        resolveClimbForRead(rowToClimb(updated), wallHolds),
        await loadConsensusGrade(db, updated.id),
      ),
    });
  }

  requireClimbVisibility(row, await loadViewingProfile(request, db));
  const [wallConfiguration, consensusGrade] = await Promise.all([
    loadWallConfiguration(db),
    loadConsensusGrade(db, row.id),
  ]);
  const wallHolds = parseStoredHolds(wallConfiguration.holds_json);
  return json({
    climb: withConsensusGrade(
      resolveClimbForRead(rowToClimb(row), wallHolds),
      consensusGrade,
    ),
  });
}

type ClimbListRow = { id: string; name: string; created_at: number };

async function readClimbLists(db: D1Database, profileId: string): Promise<ClimbList[]> {
  const [lists, entries] = await Promise.all([
    db.prepare("SELECT id, name, created_at FROM climb_lists WHERE profile_id = ? ORDER BY created_at DESC, id ASC")
      .bind(profileId).all<ClimbListRow>(),
    db.prepare(`SELECT entries.list_id, entries.climb_id FROM climb_list_entries AS entries
      JOIN climb_lists AS lists ON lists.id = entries.list_id
      JOIN climbs AS climb ON climb.id = entries.climb_id
      WHERE lists.profile_id = ? AND (climb.draft_profile_id IS NULL OR climb.draft_profile_id = ?)
      ORDER BY entries.added_at, entries.climb_id`)
      .bind(profileId, profileId).all<{ list_id: string; climb_id: string }>(),
  ]);
  const membership = new Map<string, string[]>();
  for (const entry of entries.results) {
    const ids = membership.get(entry.list_id) ?? [];
    ids.push(entry.climb_id);
    membership.set(entry.list_id, ids);
  }
  return lists.results.map(list => ({
    id: list.id, name: list.name, createdAt: list.created_at,
    climbIds: membership.get(list.id) ?? [],
  }));
}

async function handleClimbLists(request: Request, db: D1Database, listId?: string, climbId?: string) {
  const methods = climbId ? ["PUT", "DELETE"] : listId ? ["PATCH", "DELETE"] : ["GET", "POST"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods);
  if (request.method !== "GET") requireSameOrigin(request);
  const requestedProfileId = new URL(request.url).searchParams.get("profileId");
  if (!requestedProfileId || !recordIdPattern.test(requestedProfileId)) {
    throw new ApiError("Choose your user name before using lists.", 400);
  }
  const profile = await loadCanonicalProfile(db, requestedProfileId);
  if (!profile) throw new ApiError("User profile not found.", 404);
  if (listId) {
    if (!recordIdPattern.test(listId)) throw new ApiError("List not found.", 404);
    const owned = await db.prepare("SELECT id FROM climb_lists WHERE id = ? AND profile_id = ?")
      .bind(listId, profile.id).first();
    if (!owned) throw new ApiError("List not found.", 404);
  }

  if (climbId) {
    if (!recordIdPattern.test(climbId)) throw new ApiError("Climb not found.", 404);
    if (request.method === "PUT") {
      const climb = await db.prepare("SELECT id, draft_profile_id FROM climbs WHERE id = ?")
        .bind(climbId).first<Pick<ClimbRow, "id" | "draft_profile_id">>();
      if (!climb) throw new ApiError("This climb is no longer available.", 404);
      requireClimbVisibility(climb, profile);
      // INSERT SELECT also handles a climb or list deleted after the checks above.
      await db.prepare(`INSERT OR IGNORE INTO climb_list_entries (list_id, climb_id, added_at)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM climbs WHERE id = ? AND (draft_profile_id IS NULL OR draft_profile_id = ?))
        AND EXISTS (SELECT 1 FROM climb_lists WHERE id = ? AND profile_id = ?)`)
        .bind(listId, climbId, Date.now(), climbId, profile.id, listId, profile.id).run();
    } else {
      await db.prepare("DELETE FROM climb_list_entries WHERE list_id = ? AND climb_id = ?")
        .bind(listId, climbId).run();
    }
  } else if (request.method === "POST" || request.method === "PATCH") {
    const body = await readLimitedJson(request, 4096);
    if (!isPlainObject(body) || !hasOnlyKeys(body, ["name"])) {
      throw new ApiError("Enter a list name.", 400);
    }
    const name = normalizeListName(body.name);
    if (!name) throw new ApiError("List names must be between 1 and 80 characters.", 400);
    if (listId) {
      await db.prepare("UPDATE climb_lists SET name = ? WHERE id = ? AND profile_id = ?")
        .bind(name, listId, profile.id).run();
    } else {
      const id = crypto.randomUUID();
      const createdAt = Date.now();
      const inserted = await db.prepare(`INSERT INTO climb_lists (id, profile_id, name, created_at)
        SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM climb_lists WHERE profile_id = ?) < 100 RETURNING id`)
        .bind(id, profile.id, name, createdAt, profile.id).first();
      if (!inserted) throw new ApiError("You can save up to 100 lists. Delete a list before creating another.", 400);
      return json({ list: { id, name, createdAt, climbIds: [] }, lists: await readClimbLists(db, profile.id) }, 201);
    }
  } else if (request.method === "DELETE") {
    await db.prepare("DELETE FROM climb_lists WHERE id = ? AND profile_id = ?").bind(listId, profile.id).run();
  }
  return json({ lists: await readClimbLists(db, profile.id) });
}

export function isAppDataPath(pathname: string) {
  return (
    pathname === WALL_HOLDS_PATH ||
    pathname === CLIMBS_PATH ||
    pathname === PROFILES_PATH ||
    pathname === SENDS_PATH ||
    /^\/api\/lists(?:\/[^/]+(?:\/climbs\/[^/]+)?)?$/.test(pathname) ||
    /^\/api\/climbs\/[^/]+\/rocko-approval$/.test(pathname) ||
    /^\/api\/climbs\/[^/]+$/.test(pathname) ||
    /^\/api\/profiles\/[^/]+$/.test(pathname)
  );
}

export async function handleAppDataRequest(
  request: Request,
  db: D1Database | undefined,
): Promise<Response> {
  if (!db) return jsonError("App data storage is unavailable.", 503);

  try {
    await ensureSchema(db);
    const pathname = new URL(request.url).pathname;
    if (pathname === WALL_HOLDS_PATH) return await handleWallHolds(request, db);
    if (pathname === PROFILES_PATH) return await handleProfiles(request, db);
    if (pathname === CLIMBS_PATH) return await handleClimbs(request, db);
    if (pathname === SENDS_PATH) return await handleSends(request, db);
    const listMatch = /^\/api\/lists(?:\/([^/]+)(?:\/climbs\/([^/]+))?)?$/.exec(pathname);
    if (listMatch) return await handleClimbLists(request, db, listMatch[1], listMatch[2]);

    const profileMatch = /^\/api\/profiles\/([^/]+)$/.exec(pathname);
    if (profileMatch) {
      return await handleProfileDetail(request, db, profileMatch[1]);
    }

    const approvalMatch =
      /^\/api\/climbs\/([^/]+)\/rocko-approval$/.exec(pathname);
    if (approvalMatch) {
      return await handleRockoApproval(request, db, approvalMatch[1]);
    }

    const detailMatch = /^\/api\/climbs\/([^/]+)$/.exec(pathname);
    if (detailMatch) return await handleClimbDetail(request, db, detailMatch[1]);
    return jsonError("Not found.", 404);
  } catch (error) {
    if (error instanceof ApiError) return jsonError(error.message, error.status);
    console.error("Unexpected app-data request error.", {
      method: request.method,
      pathname: new URL(request.url).pathname,
      error,
    });
    return jsonError("The app data request could not be completed.", 500);
  }
}
