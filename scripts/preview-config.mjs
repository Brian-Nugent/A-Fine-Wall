/** Refuse to migrate or publish a Preview backed by production storage. */
export function getPreviewStorage(config) {
  if (config.preview_urls !== true) {
    throw new Error("Enable preview_urls before publishing the iPhone test link.");
  }
  const database = config.previews?.d1_databases?.find(
    (binding) => binding.binding === "DB",
  );
  const photos = config.previews?.r2_buckets?.find(
    (binding) => binding.binding === "WALL_PHOTOS",
  );

  if (!database?.database_id || !database.database_name || !photos?.bucket_name) {
    throw new Error("Preview DB and WALL_PHOTOS bindings must both be configured.");
  }
  if (!config.d1_databases?.length || !config.r2_buckets?.length) {
    throw new Error("Production bindings are required to verify Preview isolation.");
  }
  if (
    config.d1_databases.some(
      (binding) => binding.database_id === database.database_id ||
        binding.database_name === database.database_name,
    ) ||
    config.r2_buckets.some(
      (binding) => binding.bucket_name === photos.bucket_name,
    )
  ) {
    throw new Error("Preview storage must be separate from production storage.");
  }

  for (const production of config.d1_databases.filter(binding => binding.binding && binding.binding !== "DB")) {
    const preview = config.previews.d1_databases.find(binding => binding.binding === production.binding);
    if (!preview?.database_name) {
      throw new Error(`Preview ${production.binding} database must be configured separately.`);
    }
    if (config.d1_databases.some(binding => binding.database_name === preview.database_name ||
      (preview.database_id && binding.database_id === preview.database_id))) {
      throw new Error("Preview storage must be separate from production storage.");
    }
  }

  return { database, photos };
}
