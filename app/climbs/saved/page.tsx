import SavedClimbDetail from "./saved-climb-detail";
import { headers } from "next/headers";
import {
  buildFilteredHref,
  parseClimbFilters,
  type FilterSearchParams,
} from "../climb-filters";
import { loadSavedClimbForPage } from "./server-climb";

export default async function SavedClimbPage({
  searchParams,
}: {
  searchParams: Promise<FilterSearchParams>;
}) {
  const resolvedSearchParams = await searchParams;
  const id = resolvedSearchParams.id;
  const filters = parseClimbFilters(resolvedSearchParams);
  const climbId = typeof id === "string" ? id : "";
  const requestHeaders = await headers();
  const initialClimb = await loadSavedClimbForPage(climbId, requestHeaders.get("cookie"));
  return (
    <SavedClimbDetail
      backHref={buildFilteredHref(
        "/climbs",
        filters,
      )}
      climbId={climbId}
      filters={filters}
      initialClimb={initialClimb}
      key={climbId}
    />
  );
}
