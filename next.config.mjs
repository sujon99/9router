import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const projectRoot = dirname(fileURLToPath(import.meta.url));
// CLI bundling needs workspace root so tracing includes hoisted node_modules (slim ~50MB).
// Docker / default uses projectRoot so server.js lands at /app/server.js (not nested).
const tracingRoot = process.env.NEXT_TRACING_ROOT_MODE === "workspace"
  ? join(projectRoot, "..")
  : projectRoot;
const proxyClientMaxBodySize = process.env.NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE || "128mb";

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  output: "standalone",
  // `open` must stay external. It derives its own directory from `import.meta.url`, and
  // webpack replaces that with the absolute path of the BUILD machine as a string literal.
  // A release built on macOS therefore ships `file:///Users/.../open/index.js`, which
  // `fileURLToPath` rejects on Windows ("File URL path must be absolute" — no drive
  // letter). That throw happens at module scope, so every consumer of `open` dies on
  // import — including xAI/Grok token refresh, which loads the OAuth service that imports
  // it. Keeping it external preserves the real `import.meta.url` at runtime.
  // @aws-sdk/credential-providers must stay external for the same class of reason: it reads
  // ~/.aws/config and the SSO token cache from disk at runtime and resolves its credential
  // plugins by dynamic require, neither of which survives bundling.
  // wreq-js resolves its rust native binding by relative require paths from its own
  // package dir — bundling breaks those paths ("Failed to load native module").
  // undici must stay external too: webpack's vendored copy drops the per-request
  // `dispatcher` connect options (ecdhCurve) — the built server then RSTs on
  // DPI-shaped networks while the dev server (real undici) passes.
  serverExternalPackages: ["pg", "better-sqlite3", "sql.js", "node:sqlite", "bun:sqlite", "open", "@aws-sdk/credential-providers", "wreq-js", "undici"],
  turbopack: {
    root: tracingRoot
  },
  outputFileTracingRoot: tracingRoot,
  outputFileTracingIncludes: {
    // serverExternalPackages keeps undici external; dynamic import("undici")
    // alone doesn't pull it into the trace, so force-ship the real package.
    "*": ["./node_modules/undici/**/*"]
  },
  outputFileTracingExcludes: {
    "*": ["./gitbook/**/*"]
  },
  images: {
    unoptimized: true
  },
  env: {},
  experimental: {
    // #1529/#1572: LLM clients can send long context or base64 image payloads through /v1 rewrites.
    proxyClientMaxBodySize,
    // Cache fetch responses across HMR refreshes for faster dev reloads.
    serverComponentsHmrCache: true,
    // Tree-shake heavy barrel imports to cut compile + bundle size
    optimizePackageImports: ["@xyflow/react", "@dnd-kit/core", "@dnd-kit/sortable", "material-symbols", "marked"],
  },
  webpack: (config, { isServer, nextRuntime, webpack }) => {
    if (isServer && nextRuntime === "nodejs" && process.env.NINEROUTER_CLOUDFLARE_BUILD === "1") {
      // Workers use PostgreSQL; runtime guards cannot hide SQLite imports from OpenNext.
      config.plugins.push(new webpack.IgnorePlugin({
        resourceRegExp: /^\.\/adapters\/(?:bunSqliteAdapter|betterSqliteAdapter|nodeSqliteAdapter|sqljsAdapter)\.js$/,
        contextRegExp: /[\\/]src[\\/]lib[\\/]db$/,
      }));
    }
    // Prevent Windows EPERM readlink errors on locked system/AppData paths
    config.resolve.symlinks = false;
    // Routes that read e.g. `path.join(process.env.APPDATA, ...)` make the output-file
    // tracer (nft) crawl the build machine's user-profile dirs. nft calls readlink on
    // every file *before* applying ignores, and a locked file (sockets, in-use exes)
    // throws EACCES/EPERM, killing the build. Ignore those dirs for tracing, and report
    // unreadable links as "not a symlink" (EINVAL), which nft already handles.
    if (isServer) {
      for (const plugin of config.plugins) {
        if (plugin?.constructor?.name === "TraceEntryPointsPlugin" && Array.isArray(plugin.traceIgnores)) {
          // Never trace files outside the tracing root: `../**` (same drive, made
          // relative by nft) and `X:/**` / `X:\**` (another drive on Windows, kept
          // absolute). Without this, routes touching os.homedir() ship the build
          // machine's ~/.claude, ~/.codex DBs/credentials into the server bundle.
          plugin.traceIgnores.push("../**", "?:/**", "?:\\**", "**/AppData/**", "**/Library/Application Support/**");
        }
      }
      config.plugins.push({
        apply(compiler) {
          compiler.hooks.afterEnvironment.tap("SafeReadlink", () => {
            const fs = compiler.inputFileSystem;
            if (!fs?.readlink || fs.__safeReadlink) return;
            const readlink = fs.readlink.bind(fs);
            fs.readlink = (p, ...args) => {
              const cb = args.pop();
              readlink(p, ...args, (err, res) => {
                if (err && (err.code === "EACCES" || err.code === "EPERM")) {
                  const e = new Error(`EINVAL: not a readable link, readlink '${p}'`);
                  e.code = "EINVAL";
                  return cb(e);
                }
                cb(err, res);
              });
            };
            fs.__safeReadlink = true;
          });
        },
      });
    }
    // Ignore fs/path modules in browser bundle
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
      };
    }
    // Exclude non-source dirs from watcher to reduce inotify load
    config.watchOptions = {
      ...config.watchOptions,
      aggregateTimeout: 300,
      ignored: /[\\/](node_modules|\.git|logs|\.next|\.next-cli-build|gitbook|cli|open-sse\.old|tests|docs)[\\/]/,
    };
    return config;
  },
  async rewrites() {
    return [
      {
        source: "/v1/v1/:path*",
        destination: "/api/v1/:path*"
      },
      {
        source: "/v1/v1",
        destination: "/api/v1"
      },
      {
        source: "/codex/:path*",
        destination: "/api/v1/responses"
      },
      {
        source: "/responses",
        destination: "/api/v1/responses"
      },
      {
        source: "/systemone",
        destination: "/api/v1/systemone"
      },
      {
        source: "/v1beta/:path*",
        destination: "/api/v1beta/:path*"
      },
      {
        source: "/v1beta",
        destination: "/api/v1beta"
      },
      {
        source: "/v1/:path*",
        destination: "/api/v1/:path*"
      },
      {
        source: "/v1",
        destination: "/api/v1"
      }
    ];
  }
};

export default nextConfig;
