import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { copyStandaloneAssets } from "./copy-standalone-assets.mjs";

const require = createRequire(import.meta.url);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = spawnSync(process.execPath, [`--max-old-space-size=${process.env.NINEROUTER_BUILD_HEAP_MB || 6144}`, require.resolve("next/dist/bin/next"), "build", "--webpack"], {
  cwd: projectRoot,
  env: { ...process.env, NINEROUTER_CLOUDFLARE_BUILD: "1" },
  stdio: "inherit",
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

// Code that reads ~/.codex, ~/.claude, … via os.homedir() makes Next's file
// tracer list the developer's whole home directory as server dependencies.
// OpenNext then tries to copy those (absolute, out-of-project) paths into the
// worker bundle and fails (mkdir '.open-next/…/C:\Users\…'). Workers can't read
// the build machine's home dir anyway, so drop every traced file outside the project.
function pruneTraces(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let pruned = 0;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { pruned += pruneTraces(full); continue; }
    if (!entry.name.endsWith(".nft.json")) continue;
    const trace = JSON.parse(readFileSync(full, "utf8"));
    if (!Array.isArray(trace.files)) continue;
    const kept = trace.files.filter((file) => {
      const rel = relative(projectRoot, resolve(dirname(full), file));
      return rel && !rel.startsWith("..") && !isAbsolute(rel);
    });
    if (kept.length !== trace.files.length) {
      pruned += trace.files.length - kept.length;
      writeFileSync(full, JSON.stringify({ ...trace, files: kept }));
    }
  }
  return pruned;
}
const distDir = join(projectRoot, process.env.NEXT_DIST_DIR || ".next");
console.log(`[build-cloudflare] pruned ${pruneTraces(distDir)} out-of-project traced files`);

copyStandaloneAssets({ projectRoot });
