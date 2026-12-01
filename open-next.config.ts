import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Prerendered (static) pages like /login, /landing are served from the
// incremental cache. The default "dummy" cache has nothing in it, so those
// pages returned 500. The static-assets cache reads the build-time HTML from
// the ASSETS binding (read-only; fine since we don't use ISR/revalidate).
const config = defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
config.buildCommand = "node scripts/build-cloudflare.mjs";

export default config;
