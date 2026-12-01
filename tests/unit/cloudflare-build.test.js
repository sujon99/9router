import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../../next.config.mjs";
import openNextConfig from "../../open-next.config.ts";

const require = createRequire(import.meta.url);
const { webpack } = require("next/dist/compiled/webpack/webpack");
const { IgnorePlugin, optimize } = webpack;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sqliteAdapters = /[\\/]adapters[\\/](bunSqliteAdapter|betterSqliteAdapter|nodeSqliteAdapter|sqljsAdapter)\.js$/;
const tempDirs = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function compileDriver(cloudflare) {
  vi.stubEnv("NINEROUTER_CLOUDFLARE_BUILD", cloudflare ? "1" : "");
  const outputDir = await mkdtemp(join(tmpdir(), "9router-cf-build-"));
  tempDirs.push(outputDir);
  const config = nextConfig.webpack({
    mode: "development",
    target: "node",
    entry: join(projectRoot, "src/lib/db/driver.js"),
    output: { path: outputDir, filename: "driver.cjs", library: { type: "commonjs2" } },
    devtool: false,
    resolve: { alias: { "@": join(projectRoot, "src") } },
    externals: ["pg", "better-sqlite3", "sql.js", "bun:sqlite", "node:sqlite"],
    plugins: [new optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
    optimization: { minimize: false },
  }, { isServer: true, nextRuntime: "nodejs", webpack: { IgnorePlugin } });
  const stats = await new Promise((resolveStats, reject) => {
    const compiler = webpack(config);
    compiler.run((error, result) => {
      compiler.close((closeError) => {
        if (error || closeError) reject(error || closeError);
        else if (result.hasErrors()) reject(new Error(result.toString({ all: false, errors: true })));
        else resolveStats(result);
      });
    });
  });
  return {
    bundle: join(outputDir, "driver.cjs"),
    modules: [...stats.compilation.modules].map((module) => module.resource).filter(Boolean),
  };
}

describe("Cloudflare database bundling", () => {
  it("uses the scoped Cloudflare build command and preserves middleware defaults", () => {
    expect(openNextConfig.buildCommand).toBe("node scripts/build-cloudflare.mjs");
    expect(openNextConfig.default.override.wrapper).toBe("cloudflare-node");
    expect(openNextConfig.middleware.external).toBe(true);
    expect(openNextConfig.middleware.override.wrapper).toBe("cloudflare-edge");
  });

  it("preserves local SQLite adapters and reproduces the Bun resolution error", async () => {
    const { bundle, modules } = await compileDriver(false);
    expect(modules.filter((file) => sqliteAdapters.test(file))).toHaveLength(4);
    await expect(build({
      entryPoints: [bundle], bundle: true, platform: "node", write: false,
      external: ["pg", "better-sqlite3", "sql.js"], logLevel: "silent",
    })).rejects.toThrow('Could not resolve "bun:sqlite"');
  }, 30000);

  it("omits only local SQLite drivers and keeps PostgreSQL in the Worker bundle", async () => {
    const { bundle, modules } = await compileDriver(true);
    expect(modules.filter((file) => sqliteAdapters.test(file))).toEqual([]);
    expect(modules.some((file) => file.endsWith("postgresAdapter.js"))).toBe(true);
    const result = await build({
      entryPoints: [bundle], bundle: true, platform: "node", write: false,
      external: ["pg"], logLevel: "silent",
    });
    expect(result.outputFiles).toHaveLength(1);
    expect(await readFile(bundle, "utf8")).not.toContain('require("bun:sqlite")');
  }, 30000);

  it("limits the exclusion to Cloudflare Node.js server builds", () => {
    const cases = [
      ["1", true, "nodejs", 1],
      ["1", true, "edge", 0],
      ["", true, "nodejs", 0],
      ["1", false, undefined, 0],
    ];
    for (const [cloudflare, isServer, nextRuntime, expectedPlugins] of cases) {
      vi.stubEnv("NINEROUTER_CLOUDFLARE_BUILD", cloudflare);
      const config = nextConfig.webpack({ resolve: {}, plugins: [] }, { isServer, nextRuntime, webpack: { IgnorePlugin } });
      expect(config.plugins.filter((p) => p instanceof IgnorePlugin)).toHaveLength(expectedPlugins);
    }
  });
});
