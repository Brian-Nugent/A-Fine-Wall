export const WALLS = [
  { id: "fine", name: "Fine Wall", defaultPhoto: "/wall-default.webp" },
  { id: "eric", name: "Wise Wall", defaultPhoto: "/wall-unconfigured.svg" },
] as const;

export type WallId = (typeof WALLS)[number]["id"];
export const DEFAULT_WALL_ID: WallId = "fine";

export function isWallId(value: unknown): value is WallId {
  return WALLS.some(wall => wall.id === value);
}

export function wallForProfile(profile: { wallId?: WallId } | null | undefined) {
  return WALLS.find(wall => wall.id === profile?.wallId) ?? WALLS[0];
}

export function wallStorageKey(key: string, wallId: WallId) {
  // Preserve all existing Fine Wall browser data in its original location.
  return wallId === DEFAULT_WALL_ID ? key : `${key}:wall:${wallId}`;
}
