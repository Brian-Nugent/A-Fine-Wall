import { parseUserProfileCookie } from "../app/user-profile";
import { DEFAULT_WALL_ID, isWallId, WALLS, type WallId } from "../app/walls";
import { handleAppDataRequest } from "./app-data";

export type WallDatabases = Partial<Pick<Env, "DB" | "ERIC_DB">>;

export function requestWallId(request: Request): WallId {
  const url = new URL(request.url);
  const selected = url.searchParams.get("wall") ?? request.headers.get("X-A-Fine-Wall-Id");
  if (selected !== null) {
    if (!isWallId(selected)) throw new Error("Unknown wall.");
    return selected;
  }
  return parseUserProfileCookie(request.headers.get("Cookie"))?.wallId ?? DEFAULT_WALL_ID;
}

export function wallDatabase(databases: WallDatabases, wallId: WallId) {
  return wallId === "eric" ? databases.ERIC_DB : databases.DB;
}

export async function handleWallAppDataRequest(request: Request, databases: WallDatabases) {
  let wallId: WallId;
  try {
    wallId = requestWallId(request);
  } catch {
    return Response.json({ error: "Choose a valid wall." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const db = wallDatabase(databases, wallId);
  if (!db) {
    return Response.json({ error: `${WALLS.find(wall => wall.id === wallId)!.name} storage is unavailable.` },
      { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  return handleAppDataRequest(request, db);
}
