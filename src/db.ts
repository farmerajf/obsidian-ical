import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface EventRow {
  uid: string;
  calendar_id: string;
  vault_path: string;
  /** NULL for a note with no date: served to Reminders only, never to Calendar. */
  date_value: string | null;
  /** Optional raw status value pulled from the configured status_property. */
  status_value: string | null;
  /**
   * Length of a timed event in minutes, as last set by the calendar client.
   * NULL means "use the default" (1 hour). All-day events ignore it.
   */
  duration_min?: number | null;
  /** "dev:ino" of the backing file, used to detect renames made outside us. */
  file_id?: string | null;
  /**
   * The UID a client chose when it created this item, to be served back
   * verbatim (clients match items by UID). NULL = ours: `<uid>@obsidian-caldav`.
   */
  ics_uid?: string | null;
  etag: string;
  tombstoned: 0 | 1;
  updated_at: number;
}

export interface PendingWrite {
  abs_path: string;
  expected_mtime_ms: number;
}

const SCHEMA_VERSION = 8;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  uid          TEXT PRIMARY KEY,
  calendar_id  TEXT NOT NULL DEFAULT 'tasks',
  vault_path   TEXT NOT NULL,
  date_value   TEXT,
  status_value TEXT,
  duration_min INTEGER,
  file_id      TEXT,
  ics_uid      TEXT,
  etag         TEXT NOT NULL,
  tombstoned   INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS events_calendar_idx ON events(calendar_id, tombstoned);
CREATE UNIQUE INDEX IF NOT EXISTS events_calendar_path_idx ON events(calendar_id, vault_path);

CREATE TABLE IF NOT EXISTS collection (
  name   TEXT PRIMARY KEY,
  ctag   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_writes (
  abs_path          TEXT PRIMARY KEY,
  expected_mtime_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS calendar_props (
  calendar_id TEXT NOT NULL,
  prop_name   TEXT NOT NULL,
  prop_value  TEXT NOT NULL,
  PRIMARY KEY (calendar_id, prop_name)
);
`;

export class Store {
  readonly db: Database.Database;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, "state.db");
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  /**
   * Apply schema migrations idempotently. Creates fresh schemas at
   * SCHEMA_VERSION; upgrades older databases in-place.
   */
  private migrate(): void {
    // Detect a pre-existing pre-versioning database: events table present but
    // no schema_version row. Treat that as version 0.
    const hasEvents = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='events'`,
      )
      .get();
    const hasVersionTable = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'`,
      )
      .get();

    let current: number;
    if (!hasEvents && !hasVersionTable) {
      this.db.exec(SCHEMA);
      this.db.prepare(`INSERT INTO schema_version(version) VALUES (?)`).run(SCHEMA_VERSION);
      return;
    }
    if (hasVersionTable) {
      const row = this.db.prepare(`SELECT version FROM schema_version`).get() as
        | { version: number }
        | undefined;
      current = row?.version ?? 0;
    } else {
      current = 0;
    }

    if (current < 1) this.upgradeToV1();
    if (current < 2) this.upgradeToV2();
    if (current < 3) this.upgradeToV3();
    if (current < 4) this.upgradeToV4();
    if (current < 5) this.upgradeToV5();
    if (current < 6) this.upgradeToV6();
    if (current < 7) this.upgradeToV7();
    if (current < 8) this.upgradeToV8();

    // Make sure schema_version reflects the final version (covers the case
    // where we just created it during upgradeToV1).
    this.db.exec(`DELETE FROM schema_version`);
    this.db.prepare(`INSERT INTO schema_version(version) VALUES (?)`).run(SCHEMA_VERSION);
  }

  /**
   * v0 → v1: add calendar_id column. Pre-versioned rows belonged to the
   * single hardcoded 'tasks' calendar, so default to that.
   */
  private upgradeToV1(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(events)`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "calendar_id")) {
      this.db.exec(
        `ALTER TABLE events ADD COLUMN calendar_id TEXT NOT NULL DEFAULT 'tasks'`,
      );
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS events_calendar_idx ON events(calendar_id, tombstoned)`,
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
  }

  /**
   * v1 → v2: per-calendar vault support.
   * - Drop UNIQUE(vault_path) — different vaults can share relative paths.
   * - Add UNIQUE(calendar_id, vault_path) — still unique within a calendar.
   * - Rekey pending_writes by absolute path (vault-relative collides across vaults).
   */
  private upgradeToV2(): void {
    const tx = this.db.transaction(() => {
      // Rebuild events to drop the UNIQUE on vault_path.
      this.db.exec(`
        CREATE TABLE events_new (
          uid          TEXT PRIMARY KEY,
          calendar_id  TEXT NOT NULL DEFAULT 'tasks',
          vault_path   TEXT NOT NULL,
          date_value   TEXT NOT NULL,
          etag         TEXT NOT NULL,
          tombstoned   INTEGER NOT NULL DEFAULT 0,
          updated_at   INTEGER NOT NULL
        );
        INSERT INTO events_new (uid, calendar_id, vault_path, date_value, etag, tombstoned, updated_at)
          SELECT uid, calendar_id, vault_path, date_value, etag, tombstoned, updated_at FROM events;
        DROP TABLE events;
        ALTER TABLE events_new RENAME TO events;
        CREATE INDEX IF NOT EXISTS events_calendar_idx ON events(calendar_id, tombstoned);
        CREATE UNIQUE INDEX IF NOT EXISTS events_calendar_path_idx ON events(calendar_id, vault_path);
      `);

      // pending_writes is ephemeral — drop & recreate with the new key.
      this.db.exec(`
        DROP TABLE IF EXISTS pending_writes;
        CREATE TABLE pending_writes (
          abs_path          TEXT PRIMARY KEY,
          expected_mtime_ms INTEGER NOT NULL
        );
      `);
    });
    tx();
  }

  /**
   * v2 → v3: per-calendar property overrides. Lets clients (Apple Calendar)
   * persist their own calendar-color, displayname, etc. via PROPPATCH so
   * those don't get clobbered by config defaults on every PROPFIND.
   */
  private upgradeToV3(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_props (
        calendar_id TEXT NOT NULL,
        prop_name   TEXT NOT NULL,
        prop_value  TEXT NOT NULL,
        PRIMARY KEY (calendar_id, prop_name)
      );
    `);
  }

  /**
   * v3 → v4: optional status_value column on events. Existing rows get NULL
   * — unchanged behavior for users who don't configure status_property.
   */
  private upgradeToV4(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(events)`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "status_value")) {
      this.db.exec(`ALTER TABLE events ADD COLUMN status_value TEXT`);
    }
  }

  /**
   * v4 → v5: duration_min column, so a length the user sets in the calendar
   * client survives date changes made in Obsidian. NULL = default length.
   */
  private upgradeToV5(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(events)`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "duration_min")) {
      this.db.exec(`ALTER TABLE events ADD COLUMN duration_min INTEGER`);
    }
  }

  /**
   * v5 → v6: file_id column ("dev:ino"). Filled in on the next scan; NULL
   * until then, which just means rename detection falls back to heuristics.
   */
  private upgradeToV6(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(events)`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "file_id")) {
      this.db.exec(`ALTER TABLE events ADD COLUMN file_id TEXT`);
    }
  }

  /**
   * v6 → v7: date_value becomes nullable, so notes with no date can be served
   * to Reminders. SQLite can't drop NOT NULL in place; rebuild the table.
   */
  private upgradeToV7(): void {
    const tx = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE events_new (
          uid          TEXT PRIMARY KEY,
          calendar_id  TEXT NOT NULL DEFAULT 'tasks',
          vault_path   TEXT NOT NULL,
          date_value   TEXT,
          status_value TEXT,
          duration_min INTEGER,
          file_id      TEXT,
          etag         TEXT NOT NULL,
          tombstoned   INTEGER NOT NULL DEFAULT 0,
          updated_at   INTEGER NOT NULL
        );
        INSERT INTO events_new (uid, calendar_id, vault_path, date_value, status_value, duration_min, file_id, etag, tombstoned, updated_at)
          SELECT uid, calendar_id, vault_path, date_value, status_value, duration_min, file_id, etag, tombstoned, updated_at FROM events;
        DROP TABLE events;
        ALTER TABLE events_new RENAME TO events;
        CREATE INDEX IF NOT EXISTS events_calendar_idx ON events(calendar_id, tombstoned);
        CREATE UNIQUE INDEX IF NOT EXISTS events_calendar_path_idx ON events(calendar_id, vault_path);
      `);
    });
    tx();
  }

  /**
   * v7 → v8: ics_uid column. Items created from a client (Reminders) must keep
   * the UID that client chose. Earlier ones are recognisable by their UID: ours
   * are lowercase UUIDs, Apple's are uppercase.
   */
  private upgradeToV8(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(events)`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "ics_uid")) {
      this.db.exec(`ALTER TABLE events ADD COLUMN ics_uid TEXT`);
    }
    this.db.exec(
      `UPDATE events SET ics_uid = uid WHERE ics_uid IS NULL AND uid = upper(uid) AND uid != lower(uid)`,
    );
  }

  /** Ensure a ctag row exists for each known calendar id. Idempotent. */
  ensureCalendars(calendarIds: string[]): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO collection(name, ctag) VALUES (?, '0')`,
    );
    const tx = this.db.transaction((ids: string[]) => {
      for (const id of ids) stmt.run(id);
    });
    tx(calendarIds);
  }

  // --- collection ctag ---
  getCtag(calendarId: string): string {
    const row = this.db
      .prepare("SELECT ctag FROM collection WHERE name = ?")
      .get(calendarId) as { ctag: string } | undefined;
    return row?.ctag ?? "0";
  }

  bumpCtag(calendarId: string): string {
    const next = String(Date.now());
    this.db
      .prepare("UPDATE collection SET ctag = ? WHERE name = ?")
      .run(next, calendarId);
    return next;
  }

  // --- events ---
  getAllLiveEvents(calendarId: string): EventRow[] {
    return this.db
      .prepare(
        "SELECT * FROM events WHERE calendar_id = ? AND tombstoned = 0 ORDER BY uid",
      )
      .all(calendarId) as EventRow[];
  }

  getEventByUid(uid: string): EventRow | undefined {
    return this.db
      .prepare("SELECT * FROM events WHERE uid = ?")
      .get(uid) as EventRow | undefined;
  }

  getEventByPath(calendarId: string, vaultPath: string): EventRow | undefined {
    return this.db
      .prepare("SELECT * FROM events WHERE calendar_id = ? AND vault_path = ?")
      .get(calendarId, vaultPath) as EventRow | undefined;
  }

  upsertEvent(row: Omit<EventRow, "tombstoned" | "updated_at">): void {
    this.db
      .prepare(
        `INSERT INTO events (uid, calendar_id, vault_path, date_value, status_value, duration_min, file_id, ics_uid, etag, tombstoned, updated_at)
         VALUES (@uid, @calendar_id, @vault_path, @date_value, @status_value, @duration_min, @file_id, @ics_uid, @etag, 0, @updated_at)
         ON CONFLICT(uid) DO UPDATE SET
           calendar_id  = excluded.calendar_id,
           vault_path   = excluded.vault_path,
           date_value   = excluded.date_value,
           status_value = excluded.status_value,
           duration_min = excluded.duration_min,
           file_id      = COALESCE(excluded.file_id, events.file_id),
           ics_uid      = COALESCE(excluded.ics_uid, events.ics_uid),
           etag         = excluded.etag,
           tombstoned   = 0,
           updated_at   = excluded.updated_at`,
      )
      .run({ ...row, duration_min: row.duration_min ?? null, file_id: row.file_id ?? null, ics_uid: row.ics_uid ?? null, updated_at: Date.now() });
  }

  setFileId(uid: string, fileId: string): void {
    this.db.prepare("UPDATE events SET file_id = ? WHERE uid = ?").run(fileId, uid);
  }

  renamePath(uid: string, newPath: string): void {
    this.db
      .prepare("UPDATE events SET vault_path = ?, updated_at = ? WHERE uid = ?")
      .run(newPath, Date.now(), uid);
  }

  tombstone(uid: string): void {
    this.db
      .prepare("UPDATE events SET tombstoned = 1, updated_at = ? WHERE uid = ?")
      .run(Date.now(), uid);
  }

  hardDelete(uid: string): void {
    this.db.prepare("DELETE FROM events WHERE uid = ?").run(uid);
  }

  // --- per-calendar property overrides (PROPPATCH state) ---
  getCalendarProp(calendarId: string, propName: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT prop_value FROM calendar_props WHERE calendar_id = ? AND prop_name = ?",
      )
      .get(calendarId, propName) as { prop_value: string } | undefined;
    return row?.prop_value;
  }

  setCalendarProp(calendarId: string, propName: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO calendar_props (calendar_id, prop_name, prop_value)
         VALUES (?, ?, ?)
         ON CONFLICT(calendar_id, prop_name) DO UPDATE SET prop_value = excluded.prop_value`,
      )
      .run(calendarId, propName, value);
  }

  deleteCalendarProp(calendarId: string, propName: string): void {
    this.db
      .prepare(
        "DELETE FROM calendar_props WHERE calendar_id = ? AND prop_name = ?",
      )
      .run(calendarId, propName);
  }

  // --- pending writes (loop suppression) ---
  recordPendingWrite(absPath: string, mtimeMs: number): void {
    this.db
      .prepare(
        `INSERT INTO pending_writes (abs_path, expected_mtime_ms)
         VALUES (?, ?)
         ON CONFLICT(abs_path) DO UPDATE SET expected_mtime_ms = excluded.expected_mtime_ms`,
      )
      .run(absPath, mtimeMs);
  }

  consumePendingWrite(absPath: string, observedMtimeMs: number): boolean {
    const row = this.db
      .prepare("SELECT expected_mtime_ms FROM pending_writes WHERE abs_path = ?")
      .get(absPath) as PendingWrite | undefined;
    if (!row) return false;
    // Allow a 50ms fuzz: filesystems may round mtime.
    if (Math.abs(row.expected_mtime_ms - observedMtimeMs) <= 50) {
      this.db.prepare("DELETE FROM pending_writes WHERE abs_path = ?").run(absPath);
      return true;
    }
    return false;
  }

  clearPendingWrite(absPath: string): void {
    this.db.prepare("DELETE FROM pending_writes WHERE abs_path = ?").run(absPath);
  }
}
