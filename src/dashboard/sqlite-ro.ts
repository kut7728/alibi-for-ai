import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Zero-Write Adaptive WAL-aware Read-Only SQLite adapter (wait-probe-report.md + P2-8):
 * 1. Percent-encodes SQLite `file:` URI paths (handles spaces like `Application Support`).
 * 2. NEVER creates `-shm` or mutates mtime inside any provider directory:
 *    - When `-wal` is absent: opens `file:<encoded>?mode=ro&immutable=1` directly (zero writes).
 *    - When `-wal` exists:
 *      a) Computes TOTAL size = size(db) + size(wal) + (exists(shm) ? size(shm) : 0).
 *      b) If `-shm` is absent AND totalSize <= MAX_SNAPSHOT_COPY_BYTES (100 MiB):
 *         copies db + -wal into an isolated temp directory with before/after consistency check
 *         so SQLite creates `-shm` ONLY in temp, never in the provider directory.
 *      c) If `-shm` ALREADY exists (provider holds active WAL/SHM): opens `file:<encoded>?mode=ro`
 *         with `PRAGMA query_only=ON; PRAGMA busy_timeout=500;`, falling back to temp snapshot
 *         only on transient WAL contention AND strictly when totalSize <= 100 MiB.
 *      d) If `-shm` is absent AND totalSize > 100 MiB (large DB): NEVER copies and NEVER creates
 *         `-shm`; uses `?mode=ro&immutable=1` with an explicit diagnostic warning.
 * 3. Returns structured error diagnostics (`querySqliteReadOnlyDetailed`) so DB corruption or
 *    SQLite version incompatibilities are never silently masked as empty lists.
 */

export const MAX_SNAPSHOT_COPY_BYTES = 100 * 1024 * 1024; // 100 MiB total (db + wal + shm)

export type SqlRow = Record<string, unknown>;

export type SqliteReadOnlyResult =
  | { ok: true; rows: SqlRow[]; warning?: string }
  | { ok: false; rows: SqlRow[]; error: string; code: string };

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

function classifyErrorCode(err: unknown): string {
  const msg = String(err ?? "").toLowerCase();
  if (msg.includes("syntax error") || msg.includes("no such function") || msg.includes("->")) return "sqlite_version";
  if (msg.includes("corrupt") || msg.includes("malformed")) return "corrupt";
  if (msg.includes("busy") || msg.includes("locked")) return "busy";
  if (msg.includes("cantopen") || msg.includes("unable to open")) return "cantopen";
  if (msg.includes("no such table") || msg.includes("no such column")) return "schema_mismatch";
  return "query_failed";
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

type FileStamp = { size: number; mtimeMs: number };

function safeStatStamp(filePath: string): FileStamp | null {
  try {
    const info = statSync(filePath);
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

function stampsEqual(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function totalSqliteSetBytes(dbPath: string): number {
  const main = safeStatStamp(dbPath)?.size ?? 0;
  const wal = safeStatStamp(`${dbPath}-wal`)?.size ?? 0;
  const shm = safeStatStamp(`${dbPath}-shm`)?.size ?? 0;
  return main + wal + shm;
}

function querySmallDbSnapshotCopy(
  driver: Driver,
  dbPath: string,
  sql: string,
  params: Array<string | number | null>,
  maxCopyBytes: number,
): SqlRow[] {
  const walSrc = `${dbPath}-wal`;
  const shmSrc = `${dbPath}-shm`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const beforeMain = safeStatStamp(dbPath);
    const beforeWal = safeStatStamp(walSrc);
    const beforeShm = safeStatStamp(shmSrc);
    const total = (beforeMain?.size ?? 0) + (beforeWal?.size ?? 0) + (beforeShm?.size ?? 0);
    if (!beforeMain || total > maxCopyBytes) {
      throw new Error(`Snapshot copy cap exceeded (${total} > ${maxCopyBytes} bytes)`);
    }

    const dir = mkdtempSync(join(tmpdir(), "alibai-ro-snap-"));
    try {
      const snapPath = join(dir, basename(dbPath));
      copyFileSync(dbPath, snapPath);
      const copiedWal = Boolean(beforeWal && existsSync(walSrc));
      if (copiedWal) {
        copyFileSync(walSrc, `${snapPath}-wal`);
      }
      if (beforeShm && existsSync(shmSrc)) {
        try {
          copyFileSync(shmSrc, `${snapPath}-shm`);
        } catch {
          // SHM is regenerable by SQLite inside the isolated temp dir.
        }
      }

      // Consistency check: ensure main DB and WAL did not change mid-copy
      const afterMain = safeStatStamp(dbPath);
      const afterWal = safeStatStamp(walSrc);
      if (!stampsEqual(beforeMain, afterMain) || !stampsEqual(beforeWal, afterWal)) {
        if (attempt === 0) continue;
        throw new Error("Database mutated during snapshot copy");
      }

      const uri = encodeSqliteFileUri(snapPath, copiedWal ? "mode=ro" : "mode=ro&immutable=1");
      return driver.query(uri, sql, params, copiedWal);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
  throw new Error("Snapshot copy consistency retries exhausted");
}

export type QueryReadOnlyOptions = {
  /** Overrides 100 MiB total (db+wal+shm) cap for testing only. Large production DBs must never be copied. */
  maxCopyBytes?: number;
};

/**
 * Executes a single read-only SQLite query following the zero-write WAL-aware RO contract.
 * Never creates `-shm` or mutates files in the provider directory.
 */
export function querySqliteReadOnlyDetailed(
  dbPath: string,
  sql: string,
  params: Array<string | number | null> = [],
  options: QueryReadOnlyOptions = {},
): SqliteReadOnlyResult {
  if (!existsSync(dbPath)) return { ok: true, rows: [] };
  const driver = resolveDriver();
  const hasWal = existsSync(`${dbPath}-wal`);
  const hasShm = existsSync(`${dbPath}-shm`);
  const maxCopy = options.maxCopyBytes ?? MAX_SNAPSHOT_COPY_BYTES;

  // Case A: No WAL -> immutable read directly on main DB (zero provider-dir writes)
  if (!hasWal) {
    try {
      const rows = driver.query(encodeSqliteFileUri(dbPath, "mode=ro&immutable=1"), sql, params, false);
      return { ok: true, rows };
    } catch (err) {
      return { ok: false, rows: [], error: String(err), code: classifyErrorCode(err) };
    }
  }

  // Case B: WAL exists WITHOUT `-shm` -> opening `?mode=ro` directly would create `-shm` in provider dir!
  if (!hasShm) {
    const totalBytes = totalSqliteSetBytes(dbPath);
    if (totalBytes <= maxCopy) {
      try {
        const rows = querySmallDbSnapshotCopy(driver, dbPath, sql, params, maxCopy);
        return { ok: true, rows };
      } catch (err) {
        return { ok: false, rows: [], error: String(err), code: classifyErrorCode(err) };
      }
    }
    // Large DB (> 100 MiB total) without `-shm`: never copy and never create `-shm` in provider dir.
    try {
      const rows = driver.query(encodeSqliteFileUri(dbPath, "mode=ro&immutable=1"), sql, params, false);
      return {
        ok: true,
        rows,
        warning: "대용량 DB에 미체크포인트 WAL이 있으나 공급자 디렉터리 무쓰기 보호를 위해 본체 기준으로 읽었습니다.",
      };
    } catch (err) {
      return { ok: false, rows: [], error: String(err), code: classifyErrorCode(err) };
    }
  }

  // Case C: Both WAL and `-shm` already exist -> direct RO query will NOT create new files.
  try {
    const rows = driver.query(encodeSqliteFileUri(dbPath, "mode=ro"), sql, params, true);
    return { ok: true, rows };
  } catch (err1) {
    if (isCantOpenError(err1)) {
      try {
        const rows = driver.query(encodeSqliteFileUri(dbPath, "mode=ro&immutable=1"), sql, params, false);
        return { ok: true, rows };
      } catch (err2) {
        return { ok: false, rows: [], error: String(err2), code: classifyErrorCode(err2) };
      }
    }
    if (isTransientOrWalRaceError(err1)) {
      const totalBytes = totalSqliteSetBytes(dbPath);
      if (totalBytes <= maxCopy) {
        try {
          const rows = querySmallDbSnapshotCopy(driver, dbPath, sql, params, maxCopy);
          return { ok: true, rows };
        } catch (err2) {
          return { ok: false, rows: [], error: String(err2), code: classifyErrorCode(err2) };
        }
      }
    }
    return { ok: false, rows: [], error: String(err1), code: classifyErrorCode(err1) };
  }
}

export function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params: Array<string | number | null> = [],
  options: QueryReadOnlyOptions = {},
): SqlRow[] {
  const res = querySqliteReadOnlyDetailed(dbPath, sql, params, options);
  return res.ok ? res.rows : [];
}

export function getActiveSqliteDriverKind(): DriverKind {
  return resolveDriver().kind;
}
