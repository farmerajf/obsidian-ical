import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.js";
import { reconcile } from "../src/sync/reconciler.js";
import { silentLogger as logger } from "./helpers.js";
import type { ScannedFile } from "../src/vault/scanner.js";

const CAL = "tasks";

function makeStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "caldav-state-"));
  const store = new Store(dir);
  store.ensureCalendars([CAL, "events"]);
  return store;
}

function file(
  p: string,
  date: string,
  statusValue: string | null = null,
  fileId?: string,
): ScannedFile {
  return {
    fileId,
    vaultPath: p,
    absPath: `/abs/${p}`,
    dateValue: date,
    statusValue,
    mtimeMs: Date.now(),
  };
}

describe("reconcile", () => {
  let store: Store;
  beforeEach(() => {
    store = makeStore();
  });

  it("inserts new files", () => {
    const r = reconcile(
      store,
      [file("Tasks/a.md", "2026-05-01"), file("Tasks/b.md", "2026-05-02")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    expect(r.actions.filter((a) => a.type === "insert")).toHaveLength(2);
    expect(store.getAllLiveEvents(CAL)).toHaveLength(2);
    expect(r.ctagBumped).toBe(true);
  });

  it("does nothing on no-op", () => {
    reconcile(store, [file("a.md", "2026-05-01")], { vaultName: "V", calendarId: CAL }, logger);
    const r2 = reconcile(
      store,
      [file("a.md", "2026-05-01")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    expect(r2.actions).toHaveLength(0);
    expect(r2.ctagBumped).toBe(false);
  });

  it("updates date when only the property changed", () => {
    reconcile(store, [file("a.md", "2026-05-01")], { vaultName: "V", calendarId: CAL }, logger);
    const r = reconcile(
      store,
      [file("a.md", "2026-05-09")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]!.type).toBe("update");
    const ev = store.getEventByPath(CAL, "a.md")!;
    expect(ev.date_value).toBe("2026-05-09");
  });

  it("treats a same-basename move as a rename and preserves UID", () => {
    reconcile(
      store,
      [file("Tasks/a.md", "2026-05-01")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    const uid = store.getEventByPath(CAL, "Tasks/a.md")!.uid;

    const r = reconcile(
      store,
      [file("Archive/a.md", "2026-05-01")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]!.type).toBe("rename");
    expect(store.getEventByUid(uid)?.vault_path).toBe("Archive/a.md");
    expect(store.getEventByPath(CAL, "Tasks/a.md")).toBeUndefined();
  });

  it("revives a tombstoned event when its file regains a date", () => {
    const opts = { vaultName: "V", calendarId: CAL };
    reconcile(store, [file("Tasks/a.md", "2026-05-01")], opts, logger);
    const uid = store.getAllLiveEvents(CAL)[0]!.uid;
    reconcile(store, [], opts, logger);
    expect(store.getAllLiveEvents(CAL)).toHaveLength(0);

    const r = reconcile(store, [file("Tasks/a.md", "2026-06-01")], opts, logger);
    expect(r.actions.map((a) => a.type)).toEqual(["insert"]);
    const live = store.getAllLiveEvents(CAL);
    expect(live).toHaveLength(1);
    expect(live[0]!.uid).toBe(uid);
    expect(live[0]!.date_value).toBe("2026-06-01");
  });

  it("refreshes events (new ETag) when the link format changes", () => {
    reconcile(store, [file("Tasks/a.md", "2026-05-01")], { vaultName: "V", calendarId: CAL }, logger);
    const before = store.getAllLiveEvents(CAL)[0]!;
    const r = reconcile(
      store,
      [file("Tasks/a.md", "2026-05-01")],
      { vaultName: "V", calendarId: CAL, urlFormat: "compact" },
      logger,
    );
    expect(r.actions.map((a) => a.type)).toEqual(["update"]);
    const after = store.getAllLiveEvents(CAL)[0]!;
    expect(after.uid).toBe(before.uid);
    expect(after.etag).not.toBe(before.etag);
    // …and settles: nothing to do on the next scan.
    expect(
      reconcile(store, [file("Tasks/a.md", "2026-05-01")], { vaultName: "V", calendarId: CAL, urlFormat: "compact" }, logger)
        .actions,
    ).toHaveLength(0);
  });

  describe("undated notes", () => {
    const opts = { vaultName: "V", calendarId: CAL };
    const undated = (p: string, id?: string): ScannedFile => ({ ...file(p, "x", null, id), dateValue: null });

    it("inserts an undated note and keeps it when its date is cleared", () => {
      reconcile(store, [undated("Tasks/a.md")], opts, logger);
      expect(store.getAllLiveEvents(CAL)[0]!.date_value).toBeNull();
      const uid = store.getAllLiveEvents(CAL)[0]!.uid;
      reconcile(store, [file("Tasks/a.md", "2026-05-01")], opts, logger);
      reconcile(store, [undated("Tasks/a.md")], opts, logger);
      const live = store.getAllLiveEvents(CAL);
      expect(live.map((e) => e.uid)).toEqual([uid]);
      expect(live[0]!.date_value).toBeNull();
    });

    it("does not revive a tombstoned note while it is still undated", () => {
      reconcile(store, [file("Tasks/a.md", "2026-05-01")], opts, logger);
      const uid = store.getAllLiveEvents(CAL)[0]!.uid;
      store.tombstone(uid);
      reconcile(store, [undated("Tasks/a.md")], opts, logger);
      expect(store.getAllLiveEvents(CAL)).toHaveLength(0);
      reconcile(store, [file("Tasks/a.md", "2026-06-01")], opts, logger);
      expect(store.getAllLiveEvents(CAL).map((e) => e.uid)).toEqual([uid]);
    });

    it("tracks an undated rename by inode but never pairs undated notes by date", () => {
      reconcile(store, [undated("Tasks/a.md", "1:1")], opts, logger);
      const uid = store.getAllLiveEvents(CAL)[0]!.uid;
      reconcile(store, [undated("Tasks/b.md", "1:1")], opts, logger);
      expect(store.getAllLiveEvents(CAL).map((e) => e.uid)).toEqual([uid]);
      // different inode, different name: not guessed to be a rename
      reconcile(store, [undated("Tasks/c.md", "1:9")], opts, logger);
      expect(store.getAllLiveEvents(CAL).map((e) => e.uid)).not.toContain(uid);
    });
  });

  describe("rename tracking", () => {
    const opts = { vaultName: "V", calendarId: CAL };

    it("keeps the UID and duration when a file is renamed in place (same inode)", () => {
      reconcile(store, [file("Tasks/old name.md", "2026-05-01T09:00:00", null, "1:42")], opts, logger);
      const before = store.getAllLiveEvents(CAL)[0]!;
      store.upsertEvent({ ...before, duration_min: 150 });

      const r = reconcile(store, [file("Tasks/new name.md", "2026-05-01T09:00:00", null, "1:42")], opts, logger);
      expect(r.actions.map((a) => a.type)).toEqual(["rename"]);
      const live = store.getAllLiveEvents(CAL);
      expect(live).toHaveLength(1);
      expect(live[0]!.uid).toBe(before.uid);
      expect(live[0]!.vault_path).toBe("Tasks/new name.md");
      expect(live[0]!.duration_min).toBe(150);
      expect(live[0]!.etag).not.toBe(before.etag);
    });

    it("tracks a rename even when the date changes in the same scan", () => {
      reconcile(store, [file("Tasks/a.md", "2026-05-01", null, "1:7")], opts, logger);
      const uid = store.getAllLiveEvents(CAL)[0]!.uid;
      reconcile(store, [file("Tasks/b.md", "2026-05-09", null, "1:7")], opts, logger);
      const live = store.getAllLiveEvents(CAL);
      expect(live.map((e) => e.uid)).toEqual([uid]);
      expect(live[0]!.date_value).toBe("2026-05-09");
    });

    it("renames onto a path still held by a tombstoned row", () => {
      reconcile(store, [file("Tasks/a.md", "2026-05-01", null, "1:1")], opts, logger);
      reconcile(store, [], opts, logger); // a.md tombstoned
      reconcile(store, [file("Tasks/b.md", "2026-05-02", null, "1:2")], opts, logger);
      const uid = store.getAllLiveEvents(CAL)[0]!.uid;
      // b.md renamed back to the tombstoned path
      reconcile(store, [file("Tasks/a.md", "2026-05-02", null, "1:2")], opts, logger);
      const live = store.getAllLiveEvents(CAL);
      expect(live.map((e) => e.uid)).toEqual([uid]);
      expect(live[0]!.vault_path).toBe("Tasks/a.md");
    });

    it("falls back to a unique same-date pair when the inode changed", () => {
      reconcile(store, [file("Tasks/a.md", "2026-05-01T10:00:00", null, "1:1")], opts, logger);
      const uid = store.getAllLiveEvents(CAL)[0]!.uid;
      reconcile(store, [file("Tasks/renamed.md", "2026-05-01T10:00:00", null, "1:99")], opts, logger);
      expect(store.getAllLiveEvents(CAL).map((e) => e.uid)).toEqual([uid]);
    });

    it("does not guess when several deletes/inserts share a date and inodes differ", () => {
      reconcile(
        store,
        [file("Tasks/a.md", "2026-05-01", null, "1:1"), file("Tasks/b.md", "2026-05-01", null, "1:2")],
        opts,
        logger,
      );
      const oldUids = store.getAllLiveEvents(CAL).map((e) => e.uid);
      reconcile(
        store,
        [file("Tasks/c.md", "2026-05-01", null, "1:8"), file("Tasks/d.md", "2026-05-01", null, "1:9")],
        opts,
        logger,
      );
      const live = store.getAllLiveEvents(CAL).map((e) => e.uid);
      expect(live).toHaveLength(2);
      for (const u of oldUids) expect(live).not.toContain(u);
    });

    it("records the inode on an existing event that had none", () => {
      reconcile(store, [file("Tasks/a.md", "2026-05-01")], opts, logger);
      reconcile(store, [file("Tasks/a.md", "2026-05-01", null, "1:5")], opts, logger);
      expect(store.getAllLiveEvents(CAL)[0]!.file_id).toBe("1:5");
    });
  });

  it("tombstones removed files", () => {
    reconcile(
      store,
      [file("a.md", "2026-05-01"), file("b.md", "2026-05-02")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    const r = reconcile(
      store,
      [file("b.md", "2026-05-02")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]!.type).toBe("delete");
    expect(store.getAllLiveEvents(CAL)).toHaveLength(1);
  });

  it("status change without date change still triggers an update", () => {
    const icons = { "Not started": "◎", Complete: "◉" };
    reconcile(
      store,
      [file("a.md", "2026-05-01", "Not started")],
      { vaultName: "V", calendarId: CAL, statusIcons: icons },
      logger,
    );
    const r = reconcile(
      store,
      [file("a.md", "2026-05-01", "Complete")],
      { vaultName: "V", calendarId: CAL, statusIcons: icons },
      logger,
    );
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]!.type).toBe("update");
    expect(store.getEventByPath(CAL, "a.md")?.status_value).toBe("Complete");
  });

  it("scopes its diff to the given calendar (other calendars untouched)", () => {
    reconcile(
      store,
      [file("Tasks/a.md", "2026-05-01")],
      { vaultName: "V", calendarId: CAL },
      logger,
    );
    reconcile(
      store,
      [file("Events/x.md", "2026-06-01")],
      { vaultName: "V", calendarId: "events" },
      logger,
    );

    // Reconciling 'tasks' with empty list should tombstone Tasks/a.md but
    // leave Events/x.md alone.
    const r = reconcile(store, [], { vaultName: "V", calendarId: CAL }, logger);
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]!.type).toBe("delete");
    expect(store.getAllLiveEvents(CAL)).toHaveLength(0);
    expect(store.getAllLiveEvents("events")).toHaveLength(1);
  });
});
