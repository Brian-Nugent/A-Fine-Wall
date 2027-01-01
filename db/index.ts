import { env } from "cloudflare:workers";
import { type WallId } from "../app/walls";

export function getD1Database(wallId: WallId = "fine") {
  const database = wallId === "eric" ? env.ERIC_DB : env.DB;
  if (!database) {
    throw new Error(
      "Cloudflare D1 binding `DB` is unavailable. Set the `d1` field in .openai/hosting.json to `DB` or let your control plane inject the real binding values before using the database."
    );
  }

  return database;
}
