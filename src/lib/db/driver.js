import { stripNullBytes } from "./helpers/nullBytes.js";

// Use global to survive Next.js dev hot-reload (module state resets on reload)
if (!global._dbAdapter) global._dbAdapter = { instance: null, initPromise: null, logged: false };
const state = global._dbAdapter;

const DATABASE_PROVIDER = process.env.DATABASE_PROVIDER || "sqlite";
const DATABASE_URL = process.env.DATABASE_URL || "";

// ─── SQLite driver candidates ────────────────────────────────────────────

async function tryBunSqlite() {
  if (!process.versions.bun) return null;
  try {
    const { createBunSqliteAdapter } = await import("./adapters/bunSqliteAdapter.js");
    const { DATA_FILE, ensureDirs } = await import("./paths.js");
    ensureDirs();
    return await createBunSqliteAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] bun:sqlite unavailable: ${e.message}`);
    return null;
  }
}

async function tryBetterSqlite() {
  if (process.versions.bun) return null;
  const [nodeMajor] = process.versions.node.split(".").map(Number);
  if (nodeMajor >= 24) return null;
  try {
    const { createBetterSqliteAdapter } = await import("./adapters/betterSqliteAdapter.js");
    const { DATA_FILE, ensureDirs } = await import("./paths.js");
    ensureDirs();
    return createBetterSqliteAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] better-sqlite3 unavailable: ${e.message}`);
    return null;
  }
}

async function tryNodeSqlite() {
  if (process.versions.bun) return null;
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 5)) return null;
  try {
    const { createNodeSqliteAdapter } = await import("./adapters/nodeSqliteAdapter.js");
    const { DATA_FILE, ensureDirs } = await import("./paths.js");
    ensureDirs();
    return await createNodeSqliteAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] node:sqlite unavailable: ${e.message}`);
    return null;
  }
}

async function trySqlJs() {
  try {
    const { createSqlJsAdapter } = await import("./adapters/sqljsAdapter.js");
    const { DATA_FILE, ensureDirs } = await import("./paths.js");
    ensureDirs();
    return await createSqlJsAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] sql.js unavailable: ${e.message}`);
    return null;
  }
}

// ─── PostgreSQL driver ───────────────────────────────────────────────────

// Cloudflare Workers: prefer the Hyperdrive binding (pooled connections near the DB).
async function hyperdriveUrl() {
  if (!IS_WORKERD) return "";
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    return getCloudflareContext().env?.HYPERDRIVE?.connectionString || "";
  } catch {
    return "";
  }
}

async function tryPostgres() {
  const url = (await hyperdriveUrl()) || DATABASE_URL;
  if (!url) {
    console.warn("[DB] DATABASE_URL not set for postgres provider");
    return null;
  }
  try {
    const { createPostgresAdapter } = await import("./adapters/postgresAdapter.js");
    return await createPostgresAdapter(url);
  } catch (e) {
    console.warn(`[DB] PostgreSQL unavailable: ${e.message}`);
    return null;
  }
}

// ─── NUL-safe param wrapper ──────────────────────────────────────────────

function withNullByteSafeParams(adapter) {
  const clean = (params) => (Array.isArray(params) ? params.map(stripNullBytes) : params);

  if (adapter.isAsync) {
    // PostgreSQL adapter — methods are already async
    return {
      ...adapter,
      async run(sql, params = []) { return adapter.run(sql, clean(params)); },
      async get(sql, params = []) { return adapter.get(sql, clean(params)); },
      async all(sql, params = []) { return adapter.all(sql, clean(params)); },
    };
  }

  // SQLite adapters — methods are sync, wrap them to be async for uniform interface
  return {
    ...adapter,
    run(sql, params = []) { return adapter.run(sql, clean(params)); },
    get(sql, params = []) { return adapter.get(sql, clean(params)); },
    all(sql, params = []) { return adapter.all(sql, clean(params)); },
  };
}

/**
 * Wraps a synchronous SQLite adapter so that run/get/all/exec/transaction
 * all return Promises. This lets repo code use `await db.run(…)` uniformly
 * regardless of whether the backend is SQLite or PostgreSQL.
 */
function wrapSyncAsAsync(adapter) {
  return {
    ...adapter,
    isAsync: true,
    async run(sql, params = []) { return adapter.run(sql, params); },
    async get(sql, params = []) { return adapter.get(sql, params); },
    async all(sql, params = []) { return adapter.all(sql, params); },
    async exec(sql) { return adapter.exec(sql); },
    async transaction(fn) {
      // SQLite transaction() takes a sync fn. We call the original sync transaction
      // but the fn we pass can be async — we await the result.
      // However, SQLite adapters expect a sync fn, so we need to handle this:
      // If fn is async (returns a promise), we can't use the sync transaction wrapper.
      // Instead we use SAVEPOINT manually for async compatibility.
      if (fn.constructor.name === "AsyncFunction") {
        // For async transaction functions, use SAVEPOINT approach
        const sp = `sp_${Math.random().toString(36).slice(2)}`;
        adapter.exec(`SAVEPOINT ${sp}`);
        try {
          const result = await fn(adapter);
          adapter.exec(`RELEASE ${sp}`);
          return result;
        } catch (e) {
          try { adapter.exec(`ROLLBACK TO ${sp}`); adapter.exec(`RELEASE ${sp}`); } catch {}
          throw e;
        }
      }
      // Sync fn — use the native transaction wrapper
      return adapter.transaction(fn);
    },
    close() { return adapter.close(); },
    raw: adapter.raw,
    driver: adapter.driver,
  };
}

// ─── Main init ───────────────────────────────────────────────────────────

async function initAdapter() {
  let adapter;

  if (DATABASE_PROVIDER === "postgres") {
    // PostgreSQL mode — for Cloudflare / remote deployments
    adapter = await tryPostgres();
    if (!adapter) throw new Error("[DB] PostgreSQL connection failed — check DATABASE_URL");
  } else {
    // SQLite mode (default) — local file-based DB
    const { ensureDirs } = await import("./paths.js");
    ensureDirs();

    adapter = await tryBunSqlite();
    if (!adapter) adapter = await tryBetterSqlite();
    if (!adapter) adapter = await tryNodeSqlite();
    if (!adapter) adapter = await trySqlJs();
    if (!adapter) throw new Error("[DB] No SQLite driver available (bun/better/node/sql.js all failed)");
  }

  adapter = withNullByteSafeParams(adapter);

  // Wrap sync SQLite adapters to present a uniform async interface
  if (!adapter.isAsync) {
    adapter = wrapSyncAsAsync(adapter);
  }

  if (!state.logged) {
    if (DATABASE_PROVIDER === "postgres") {
      console.log(`[DB] Driver: ${adapter.driver} | remote: ${DATABASE_URL.replace(/\/\/[^@]+@/, "//***@")}`);
    } else {
      const { DATA_FILE } = await import("./paths.js");
      console.log(`[DB] Driver: ${adapter.driver} | file: ${DATA_FILE}`);
    }
    state.logged = true;
  }

  const { runMigrationOnce } = await import("./migrate.js");
  await runMigrationOnce(adapter);
  return adapter;
}

// Cloudflare Workers: a promise created in one request can never settle in
// another, so a shared in-flight initPromise hangs every concurrent/later request.
// There, share only the resolved instance (its queries open per-call connections).
const IS_WORKERD = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

export async function getAdapter() {
  if (state.instance) return state.instance;
  if (IS_WORKERD) {
    const a = await initAdapter();
    state.instance ??= a;
    return state.instance;
  }
  if (!state.initPromise) {
    state.initPromise = initAdapter().then(
      (a) => { state.instance = a; return a; },
      // Don't cache a failure: a warm (serverless) instance would otherwise
      // repeat the same init error on every request until it's recycled.
      (e) => { state.initPromise = null; throw e; },
    );
  }
  return state.initPromise;
}

export function getAdapterSync() {
  if (!state.instance) throw new Error("[DB] adapter not initialized — await getAdapter() first");
  return state.instance;
}

/**
 * Returns true if the current adapter is PostgreSQL (remote).
 */
export function isPostgres() {
  return DATABASE_PROVIDER === "postgres";
}
