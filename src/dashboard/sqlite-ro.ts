import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Adaptive WAL-aware Read-Only SQLite adapter (wait-probe-report.md Section 2-1):
 * 1. Percent-encodes SQLite file: URI paths (spaces like `Application Support`, `?`, `#`, `%`).
 * 2. When `-wal` exists: opens `file:<encoded>?mode=ro` + `PRAGMA query_only=ON; PRAGMA busy_timeout=500;`.
 * 3. When `-wal` is absent or `SQLITE_CANTOPEN` occurs: opens `file:<encoded>?mode=ro&immutable=1`.
 * 4. On `SQLITE_BUSY`/`SQLITE_CORRUPT`/`malformed`: ONLY copies DB + `-wal` + `-shm` into a
 *    temporary snapshot folder if DB size <= 100 MiB. Large DBs (`agent-session-domain.db`,
 *    `thread_history_1.sqlite`, `state.vscdb`) are NEVER copied or full-scanned.
 */

export const MAX_SNAPSHOT_COPY_BYTES = 100 * 1024 * 1024; // 100 MiB

export type SqlRow = Record<string, unknown>;

export function encodeSqliteFileUri(dbPath: string, query: string): string {
  const encoded = dbPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `file:${encoded}?${query}`;
}

function isCantOpenError(err: unknown): boolean {
  const msg = String(err ?? "").toLowerCase();
  return msg.includes("cantopen") || msg.includes("unable to open database file");
}

function isTransientOrWalRaceError(err: unknown): boolean {
  const msg = String(err ?? "").toLowerCase();
  return (
    msg.includes("busy") ||
    msg.includes("locked") ||
    msg.includes("corrupt") ||
    msg.includes("malformed") ||
    msg.includes("disk i/o")
  );
}

type DriverKind = "bun" | "node" | "cli";

type Driver = {
  kind: DriverKind;
  query(uri: string, sql: string, params: Array<string | number | null>, withPragmas: boolean): SqlRow[];
};

let cachedDriver: Driver | null = null;

function createBunDriver(): Driver | null {
  if (typeof (globalThis as { Bun?: unknown }).Bun === "undefined") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("bun:sqlite") as {
      Database: new (filename: string, options?: { readonly?: boolean; create?: boolean }) => {
        exec(sql: string): void;
        query(sql: string): { all(...params: unknown[]): SqlRow[] };
        close(): void;
      };
    };
    return {
      kind: "bun",
      query(uri, sql, params, withPragmas) {
        const db = new mod.Database(uri, { readonly: true, create: false });
        try {
          if (withPragmas) {
            db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=500;");
          }
          const stmt = db.query(sql);
          return (stmt.all(...params) as SqlRow[]) ?? [];
        } finally {
          db.close();
        }
      },
    };
  } catch {
    return null;
  }
}

function createNodeDriver(): Driver | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("node:sqlite") as {
      DatabaseSync: new (location: string, options?: { readOnly?: boolean; open?: boolean }) => {
        exec(sql: string): void;
        prepare(sql: string): { all(...params: unknown[]): SqlRow[] };
        close(): void;
      };
    };
    if (typeof mod?.DatabaseSync !== "function") return null;
    return {
      kind: "node",
      query(uri, sql, params, withPragmas) {
        const db = new mod.DatabaseSync(uri, { readOnly: true });
        try {
          if (withPragmas) {
            db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=500;");
          }
          const stmt = db.prepare(sql);
          return (stmt.all(...params) as SqlRow[]) ?? [];
        } finally {
          db.close();
        }
      },
    };
  } catch {
    return null;
  }
}

function formatSqlLiteral(param: string | number | null): string {
  if (param === null) return "NULL";
  if (typeof param === "number") return Number.isFinite(param) ? String(param) : "NULL";
  return `'${param.replace(/'/g, "''")}'`;
}

function interpolateParamsForCli(sql: string, params: Array<string | number | null>): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    if (index >= params.length) return "NULL";
    return formatSqlLiteral(params[index++]);
  });
}

function createCliDriver(): Driver {
  const bin = existsSync("/usr/bin/sqlite3") ? "/usr/bin/sqlite3" : "sqlite3";
  return {
    kind: "cli",
    query(uri, sql, params, withPragmas) {
      const pragmaPrefix = withPragmas ? "PRAGMA query_only=ON; PRAGMA busy_timeout=500;\n" : "";
      const script = `${pragmaPrefix}${interpolateParamsForCli(sql, params)};`;
      const out = execFileSync(bin, ["-json", uri], {
        input: script,
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      return Array.isArray(parsed) ? (parsed as SqlRow[]) : [];
    },
  };
}

function resolveDriver(): Driver {
  if (!cachedDriver) {
    cachedDriver = createBunDriver() ?? createNodeDriver() ?? createCliDriver();
  }
  return cachedDriver;
}

function querySmallDbSnapshotCopy(
  driver: Driver,
  dbPath: string,
  sql: string,
  params: Array<string | number | null>,
): SqlRow[] {
  const dir = mkdtempSync(join(tmpdir(), "alibai-ro-snap-"));
  try {
    const base = basename(dbPath);
    const snapPath = join(dir, base);
    copyFileSync(dbPath, snapPath);
    const walSrc = `${dbPath}-wal`;
    const shmSrc = `${dbPath}-shm`;
    const hasWal = existsSync(walSrc);
    if (hasWal) {
      try {
        copyFileSync(walSrc, `${snapPath}-wal`);
      } catch {
        // Ignore if WAL disappeared concurrently.
      }
    }
    if (existsSync(shmSrc)) {
      try {
        copyFileSync(shmSrc, `${snapPath}-shm`);
      } catch {
        // Ignore if SHM disappeared concurrently.
      }
    }
    const uri = encodeSqliteFileUri(snapPath, hasWal ? "mode=ro" : "mode=ro&immutable=1");
    return driver.query(uri, sql, params, hasWal);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

export type QueryReadOnlyOptions = {
  /** Overrides 100 MiB cap for testing only. Large production DBs must never be copied. */
  maxCopyBytes?: number;
};

/**
 * Executes a single read-only SQLite query following the adaptive WAL-aware RO contract.
 * Returns `[]` if the database file does not exist or cannot be safely read.
 */
export function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params: Array<string | number | null> = [],
  options: QueryReadOnlyOptions = {},
): SqlRow[] {
  if (!existsSync(dbPath)) return [];
  const driver = resolveDriver();
  const hasWal = existsSync(`${dbPath}-wal`);
  const maxCopy = options.maxCopyBytes ?? MAX_SNAPSHOT_COPY_BYTES;

  // Attempt 1: WAL present -> mode=ro + pragmas; WAL absent -> mode=ro&immutable=1
  const primaryQuery = hasWal ? "mode=ro" : "mode=ro&immutable=1";
  try {
    return driver.query(encodeSqliteFileUri(dbPath, primaryQuery), sql, params, hasWal);
  } catch (err1) {
    // Attempt 2: If mode=ro hit SQLITE_CANTOPEN (e.g., WAL vanished), fall back to immutable=1
    if (hasWal && isCantOpenError(err1)) {
      try {
        return driver.query(encodeSqliteFileUri(dbPath, "mode=ro&immutable=1"), sql, params, false);
      } catch {
        return [];
      }
    }

    // Attempt 3: Small DB (<= 100 MiB) WAL contention fallback -> temporary snapshot copy
    if (isTransientOrWalRaceError(err1)) {
      try {
        const size = statSync(dbPath).size;
        if (size <= maxCopy) {
          return querySmallDbSnapshotCopy(driver, dbPath, sql, params);
        }
      } catch {
        return [];
      }
    }

    return [];
  }
}

export function getActiveSqliteDriverKind(): DriverKind {
  return resolveDriver().kind;
}
