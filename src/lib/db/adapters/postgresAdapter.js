// PostgreSQL adapter — remote managed database for Cloudflare / serverless deployments.
// Implements the same adapter interface as SQLite adapters but with **async** methods.
// The driver.js wrapper normalizes all adapters to async so repo code is uniform.

import pg from "pg";
import { TABLES } from "../schema.js";
const { Pool, Client } = pg;

// SQLite returns COUNT/SUM/MAX as numbers; pg returns BIGINT (int8, OID 20) and
// NUMERIC (OID 1700) as strings, so `count + 1` became "51". Parse to numbers.
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

// PostgreSQL folds unquoted identifiers to lowercase, so `SELECT *` returns
// `authtype`, `isactive`, `createdat`… Repo code reads camelCase (r.authType),
// so map result keys back to the schema's canonical names.
const CANONICAL_COLUMNS = new Map();
for (const def of Object.values(TABLES)) {
  for (const col of Object.keys(def.columns)) CANONICAL_COLUMNS.set(col.toLowerCase(), col);
}

function normalizeRow(row) {
  if (!row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[CANONICAL_COLUMNS.get(k) || k] = v;
  return out;
}

// Cloudflare Workers forbid reusing I/O objects (sockets) across requests, so a
// module-level Pool breaks after the first request. There, open a short-lived
// client per operation (pair with Hyperdrive for pooled, low-latency connects).
const IS_WORKERD = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

/**
 * Rewrite SQLite `?` positional params to PostgreSQL `$1, $2, …` params.
 */
function rewriteParams(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

/**
 * Rewrite SQLite-specific SQL to PostgreSQL-compatible SQL.
 * Handles:
 *  - `?` → `$N` parameter placeholders
 *  - `PRAGMA …` → no-op
 *  - `INSERT OR REPLACE INTO t(…) VALUES(…)` → INSERT … ON CONFLICT DO UPDATE
 *  - `AUTOINCREMENT` → (handled via SERIAL in schema)
 *  - `SAVEPOINT / RELEASE / ROLLBACK TO` → PostgreSQL compatible
 *  - `sqlite_master` → `information_schema` (for backup.js)
 *  - `ATTACH/DETACH DATABASE` → no-op (backup not applicable for remote PG)
 */
function rewriteSql(sql) {
  // Skip PRAGMAs — they're SQLite-only
  if (/^\s*PRAGMA\b/i.test(sql)) return null;

  // Skip ATTACH/DETACH DATABASE (backup mechanism, not needed for remote PG)
  if (/^\s*(ATTACH|DETACH)\s+DATABASE\b/i.test(sql)) return null;

  let out = sql;

  // SQLite DDL that may reach us without driver-aware generation
  out = out
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "SERIAL PRIMARY KEY")
    .replace(/(\s)REAL(\s+DEFAULT|\s*,|\s*\)|\s*$)/g, "$1DOUBLE PRECISION$2");

  // INSERT OR REPLACE → INSERT … ON CONFLICT DO UPDATE
  // Pattern: INSERT OR REPLACE INTO table(col1, col2, ...) VALUES(?, ?, ...)
  const insertOrReplace = out.match(
    /^\s*INSERT\s+OR\s+REPLACE\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i
  );
  if (insertOrReplace) {
    const [, table, colList, valList] = insertOrReplace;
    const cols = colList.split(",").map((c) => c.trim());
    // Determine the primary key (first column for most tables, or composite for kv)
    let conflictTarget;
    if (table === "kv") {
      conflictTarget = "scope, key";
    } else {
      conflictTarget = cols[0]; // First column is always the PK in this schema
    }
    const updateCols = cols
      .filter((c) => !conflictTarget.split(",").map((s) => s.trim()).includes(c))
      .map((c) => `${c} = EXCLUDED.${c}`)
      .join(", ");
    if (updateCols) {
      out = `INSERT INTO ${table}(${colList}) VALUES(${valList}) ON CONFLICT(${conflictTarget}) DO UPDATE SET ${updateCols}`;
    } else {
      out = `INSERT INTO ${table}(${colList}) VALUES(${valList}) ON CONFLICT(${conflictTarget}) DO NOTHING`;
    }
  }

  // Handle ON CONFLICT(id) DO UPDATE SET … (already in some SQL) — ensure it stays valid
  // No rewrite needed, PostgreSQL supports this syntax natively.

  // Replace ? with $N
  out = rewriteParams(out);

  return out;
}


// Some PG-wire proxies (e.g. Layerbase, SQLite behind the Postgres protocol)
// reject `CREATE … IF NOT EXISTS` with "already exists" instead of no-op'ing.
// Treat that as success. Inside a transaction, wrap in a SAVEPOINT so the
// failed statement doesn't abort the whole transaction.
const IDEMPOTENT_DDL = /^\s*CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i;
const EMPTY_RESULT = { rows: [], rowCount: 0 };

async function safeQuery(q, text, params, inTx = false) {
  if (!IDEMPOTENT_DDL.test(text)) return q.query(text, params);
  const sp = inTx ? `ddl_${Math.random().toString(36).slice(2)}` : null;
  if (sp) await q.query(`SAVEPOINT ${sp}`);
  try {
    const result = await q.query(text, params);
    if (sp) await q.query(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (e) {
    if (!/already exists/i.test(e?.message || "")) throw e;
    if (sp) {
      try { await q.query(`ROLLBACK TO SAVEPOINT ${sp}`); await q.query(`RELEASE SAVEPOINT ${sp}`); } catch {}
    }
    return EMPTY_RESULT;
  }
}

export async function createPostgresAdapter(connectionString) {
  const clientConfig = {
    connectionString,
    connectionTimeoutMillis: 10000,
    ssl: connectionString.includes("sslmode=require")
      ? { rejectUnauthorized: false }
      : undefined,
  };

  const pool = IS_WORKERD
    ? {
        // Pool-compatible facade: fresh connection per checkout / query.
        async connect() {
          const client = new Client(clientConfig);
          await client.connect();
          client.release = () => { client.end().catch(() => {}); };
          return client;
        },
        async query(text, params) {
          const client = await this.connect();
          try { return await client.query(text, params); } finally { client.release(); }
        },
        async end() {},
      }
    : new Pool({
        ...clientConfig,
        // Serverless (Vercel): many short-lived instances — keep each pool small and
        // rely on the provider pooler (e.g. Neon "-pooler" host). Override: PG_POOL_MAX.
        max: Number(process.env.PG_POOL_MAX) || (process.env.VERCEL ? 3 : 10),
        idleTimeoutMillis: process.env.VERCEL ? 10000 : 30000,
      });

  // Verify connectivity
  try {
    const client = await pool.connect();
    client.release();
  } catch (e) {
    console.error(`[DB] PostgreSQL connection failed: ${e.message}`);
    throw e;
  }

  return {
    driver: "postgres",
    isAsync: true, // Flag for driver.js to handle async wrapping

    async run(sql, params = []) {
      const rewritten = rewriteSql(sql);
      if (!rewritten) return { changes: 0, lastInsertRowid: null };
      try {
        const result = await safeQuery(pool, rewritten, params);
        return {
          changes: result.rowCount ?? 0,
          lastInsertRowid: result.rows?.[0]?.id ?? null,
        };
      } catch (e) {
        // Log and rethrow for debugging
        console.error(`[DB][postgres] run error: ${e.message}\n  SQL: ${rewritten}\n  Params: ${JSON.stringify(params)}`);
        throw e;
      }
    },

    async get(sql, params = []) {
      const rewritten = rewriteSql(sql);
      if (!rewritten) return undefined;
      try {
        const result = await safeQuery(pool, rewritten, params);
        return normalizeRow(result.rows[0]) || undefined;
      } catch (e) {
        console.error(`[DB][postgres] get error: ${e.message}\n  SQL: ${rewritten}`);
        throw e;
      }
    },

    async all(sql, params = []) {
      const rewritten = rewriteSql(sql);
      if (!rewritten) return [];
      try {
        const result = await safeQuery(pool, rewritten, params);
        return result.rows.map(normalizeRow);
      } catch (e) {
        console.error(`[DB][postgres] all error: ${e.message}\n  SQL: ${rewritten}`);
        throw e;
      }
    },

    async exec(sql) {
      const statements = sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const stmt of statements) {
        const rewritten = rewriteSql(stmt);
        if (rewritten) {
          try {
            await safeQuery(pool, rewritten);
          } catch (e) {
            // Some statements may fail (e.g., PRAGMA) — skip gracefully
            if (!e.message.includes("syntax error")) {
              console.warn(`[DB][postgres] exec warning: ${e.message}\n  SQL: ${rewritten}`);
            }
          }
        }
      }
    },

    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        // Build a client-scoped adapter for use inside the transaction
        const txAdapter = {
          driver: "postgres",
          async run(sql, params = []) {
            const rewritten = rewriteSql(sql);
            if (!rewritten) return { changes: 0, lastInsertRowid: null };
            const result = await safeQuery(client, rewritten, params, true);
            return {
              changes: result.rowCount ?? 0,
              lastInsertRowid: result.rows?.[0]?.id ?? null,
            };
          },
          async get(sql, params = []) {
            const rewritten = rewriteSql(sql);
            if (!rewritten) return undefined;
            const result = await safeQuery(client, rewritten, params, true);
            return normalizeRow(result.rows[0]) || undefined;
          },
          async all(sql, params = []) {
            const rewritten = rewriteSql(sql);
            if (!rewritten) return [];
            const result = await safeQuery(client, rewritten, params, true);
            return result.rows.map(normalizeRow);
          },
          async exec(sql) {
            const statements = sql.split(";").map((s) => s.trim()).filter(Boolean);
            for (const stmt of statements) {
              const rewritten = rewriteSql(stmt);
              if (rewritten) await safeQuery(client, rewritten, undefined, true);
            }
          },
        };

        // The fn now receives the tx-scoped adapter and must be async
        const result = await fn(txAdapter);
        await client.query("COMMIT");
        return result;
      } catch (e) {
        try { await client.query("ROLLBACK"); } catch {}
        throw e;
      } finally {
        client.release();
      }
    },

    // Column names via result metadata — works on real Postgres and on PG-wire
    // proxies over SQLite (e.g. Layerbase) where information_schema is empty.
    async columns(table) {
      if (!/^\w+$/.test(table)) throw new Error(`bad table name: ${table}`);
      const result = await pool.query(`SELECT * FROM ${table} LIMIT 0`);
      return (result.fields || []).map((f) => f.name);
    },

    async close() {
      await pool.end();
    },

    raw: pool,
  };
}
