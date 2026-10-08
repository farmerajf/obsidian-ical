import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Store } from "../src/db.js";

describe("schema migration", () => {
  it("v6 → v7 keeps rows and lets date_value be NULL", () => {
    const dir = mkdtempSync(join(tmpdir(), "caldav-mig-"));
    mkdirSync(dir, { recursive: true });
    const old = new Database(join(dir, "state.db"));
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version VALUES (6);
      CREATE TABLE events (
        uid TEXT PRIMARY KEY, calendar_id TEXT NOT NULL DEFAULT 'tasks',
        vault_path TEXT NOT NULL, date_value TEXT NOT NULL, status_value TEXT,
        duration_min INTEGER, file_id TEXT, etag TEXT NOT NULL,
        tombstoned INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX events_calendar_path_idx ON events(calendar_id, vault_path);
      CREATE TABLE collection (name TEXT PRIMARY KEY, ctag TEXT NOT NULL);
      CREATE TABLE pending_writes (abs_path TEXT PRIMARY KEY, expected_mtime_ms INTEGER NOT NULL);
      CREATE TABLE calendar_props (calendar_id TEXT NOT NULL, prop_name TEXT NOT NULL, prop_value TEXT NOT NULL, PRIMARY KEY (calendar_id, prop_name));
      INSERT INTO events VALUES ('u1','cal','a.md','2026-05-01','Done',90,'1:2','"e"',0,1);
      INSERT INTO events VALUES ('AC0E74F6-7CB1-40B7-B3CC-19239C1F88A8','cal','b.md','2026-05-02',NULL,NULL,NULL,'"e2"',0,1);
    `);
    old.close();

    const store = new Store(dir);
    const kept = store.getEventByUid("u1")!;
    expect(kept).toMatchObject({ date_value: "2026-05-01", duration_min: 90, file_id: "1:2", status_value: "Done" });
    // Items a client created (uppercase UID) keep that UID; ours do not get one.
    expect(store.getEventByUid("AC0E74F6-7CB1-40B7-B3CC-19239C1F88A8")!.ics_uid).toBe(
      "AC0E74F6-7CB1-40B7-B3CC-19239C1F88A8",
    );
    expect(kept.ics_uid).toBeNull();
    store.upsertEvent({ uid: "u2", calendar_id: "cal", vault_path: "c.md", date_value: null, status_value: null, etag: '"x"' });
    expect(store.getEventByUid("u2")!.date_value).toBeNull();
  });
});
