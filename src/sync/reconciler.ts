import { v7 as uuidv7 } from "uuid";
import type { Store, EventRow } from "../db.js";
import type { ScannedFile } from "../vault/scanner.js";
import { bodyEtag, renderEvent, type UrlFormat } from "../caldav/ics.js";
import type { Logger } from "../logger.js";
import { resolveStatusIcon } from "../status.js";

export type ReconcileAction =
  | { type: "insert"; row: EventRow }
  | { type: "update"; row: EventRow; previous: EventRow }
  | { type: "rename"; row: EventRow; previousPath: string }
  | { type: "delete"; uid: string; vaultPath: string };

export interface ReconcileResult {
  actions: ReconcileAction[];
  ctagBumped: boolean;
}

export interface ReconcileOptions {
  vaultName: string;
  calendarId: string;
  /** Optional status-value → icon map for this calendar. */
  statusIcons?: Record<string, string>;
  /** Link format for rendered events; affects their ETags. */
  urlFormat?: UrlFormat;
}

/**
 * Diff the scanner's view of one calendar's folder against the DB rows for
 * that calendar and apply changes. Other calendars' rows are untouched.
 */
export function reconcile(
  store: Store,
  scanned: ScannedFile[],
  opts: ReconcileOptions,
  logger: Logger,
): ReconcileResult {
  const byPath = new Map<string, ScannedFile>();
  for (const f of scanned) byPath.set(f.vaultPath, f);

  const existing = store.getAllLiveEvents(opts.calendarId);
  const existingByPath = new Map<string, EventRow>();
  for (const e of existing) existingByPath.set(e.vault_path, e);

  const actions: ReconcileAction[] = [];

  // --- inserts and updates ---
  for (const file of scanned) {
    const prev = existingByPath.get(file.vaultPath);
    const icon = resolveStatusIcon(file.statusValue, opts.statusIcons);
    if (prev) {
      // Compare ETags (= content hash of the rendered body). This catches
      // date changes, status changes, AND render-format upgrades — bumping
      // the server with a new ICS layout will refresh stale ETags so clients
      // refetch.
      const newEtag = computeEtag(
        prev.uid,
        file.vaultPath,
        file.dateValue,
        opts.vaultName,
        icon,
        prev.duration_min,
        opts.urlFormat,
      );
      if (prev.etag !== newEtag || prev.status_value !== file.statusValue) {
        const next: EventRow = {
          uid: prev.uid,
          calendar_id: opts.calendarId,
          vault_path: file.vaultPath,
          date_value: file.dateValue,
          status_value: file.statusValue,
          duration_min: prev.duration_min ?? null,
          file_id: file.fileId ?? prev.file_id ?? null,
          etag: newEtag,
          tombstoned: 0,
          updated_at: Date.now(),
        };
        store.upsertEvent(next);
        actions.push({ type: "update", row: next, previous: prev });
      }
      else if (file.fileId && prev.file_id !== file.fileId) {
        // Unchanged event, but remember the file's identity for rename tracking.
        store.setFileId(prev.uid, file.fileId);
      }
      // unchanged → no action
    } else {
      // Could be a rename: same UID would be on the old path. We check in the
      // "deletes" pass below. For now, only insert if no other event matches
      // the date+content "fingerprint" — but we don't have a body fingerprint,
      // so we treat unmatched-path as insert and let the deletes pass detect
      // renames by UID-less reasoning. (Renames that change *only* the path
      // appear here as insert+delete pairs; we collapse them next.)
      // A tombstoned row may still hold this path (note was cleared/deleted,
      // then got a date again). Revive it under the same UID — a fresh UID
      // would violate UNIQUE(calendar_id, vault_path).
      const tombstoned = store.getEventByPath(opts.calendarId, file.vaultPath);
      // …but a note that was deleted/cleared by a client and still has no date
      // stays hidden until it gets one — otherwise "delete" would just bring
      // an undated reminder straight back.
      if (tombstoned && file.dateValue === null) continue;
      const uid = tombstoned ? tombstoned.uid : uuidv7();
      const etag = computeEtag(
        uid,
        file.vaultPath,
        file.dateValue,
        opts.vaultName,
        icon,
        undefined,
        opts.urlFormat,
      );
      const row: EventRow = {
        uid,
        calendar_id: opts.calendarId,
        vault_path: file.vaultPath,
        date_value: file.dateValue,
        status_value: file.statusValue,
        file_id: file.fileId ?? null,
        etag,
        tombstoned: 0,
        updated_at: Date.now(),
      };
      // Don't write yet — we may collapse to a rename below.
      actions.push({ type: "insert", row });
    }
  }

  // --- deletes (existing rows with no scanned counterpart) ---
  const deletedRows: EventRow[] = [];
  for (const e of existing) {
    if (!byPath.has(e.vault_path)) {
      deletedRows.push(e);
    }
  }

  // --- collapse insert+delete pairs into renames ---
  // A rename shows up as a vanished path plus a new path. Pair them, most
  // reliable signal first, so the event keeps its UID (and the client keeps
  // the length/state it has for it):
  //   1. same file identity (dev:ino) — in-place rename or move
  //   2. same date and same basename — move between folders, no inode info
  //   3. the only unmatched delete and insert sharing a date — a rename
  //      whose inode changed (e.g. synced from another device)
  const applyRename = (del: EventRow, idx: number): void => {
    const ins = actions[idx]!;
    if (ins.type !== "insert") return;
    const file = byPath.get(ins.row.vault_path)!;
    const icon = resolveStatusIcon(file.statusValue, opts.statusIcons);
    actions[idx] = {
      type: "rename",
      previousPath: del.vault_path,
      row: {
        ...del,
        vault_path: ins.row.vault_path,
        date_value: ins.row.date_value,
        status_value: ins.row.status_value,
        file_id: ins.row.file_id ?? del.file_id ?? null,
        etag: computeEtag(
          del.uid,
          ins.row.vault_path,
          ins.row.date_value,
          opts.vaultName,
          icon,
          del.duration_min,
          opts.urlFormat,
        ),
        updated_at: Date.now(),
      },
    };
  };

  let pendingDeletes = deletedRows;
  const matchers: Array<(del: EventRow, ins: EventRow) => boolean> = [
    (del, ins) => !!del.file_id && del.file_id === ins.file_id,
    (del, ins) =>
      ins.date_value === del.date_value &&
      basename(ins.vault_path) === basename(del.vault_path),
  ];
  for (const matches of matchers) {
    const left: EventRow[] = [];
    for (const del of pendingDeletes) {
      const idx = actions.findIndex((a) => a.type === "insert" && matches(del, a.row));
      if (idx >= 0) applyRename(del, idx);
      else left.push(del);
    }
    pendingDeletes = left;
  }

  const remainingDeletes: EventRow[] = [];
  for (const del of pendingDeletes) {
    // An undated note has nothing to pair on; only inode / basename can match it.
    if (del.date_value === null) {
      remainingDeletes.push(del);
      continue;
    }
    const sameDelete = pendingDeletes.filter((d) => d.date_value === del.date_value);
    const candidates = actions
      .map((a, i) => ({ a, i }))
      .filter(({ a }) => a.type === "insert" && a.row.date_value === del.date_value);
    if (sameDelete.length === 1 && candidates.length === 1) {
      applyRename(del, candidates[0]!.i);
    } else {
      remainingDeletes.push(del);
    }
  }
  for (const del of remainingDeletes) {
    actions.push({ type: "delete", uid: del.uid, vaultPath: del.vault_path });
  }

  // --- apply ---
  for (const a of actions) {
    switch (a.type) {
      case "insert":
        store.upsertEvent({
          uid: a.row.uid,
          calendar_id: opts.calendarId,
          vault_path: a.row.vault_path,
          date_value: a.row.date_value,
          status_value: a.row.status_value,
          duration_min: a.row.duration_min ?? null,
          file_id: a.row.file_id ?? null,
          etag: a.row.etag,
        });
        logger.info(
          { uid: a.row.uid, calendarId: opts.calendarId, path: a.row.vault_path },
          "event inserted",
        );
        break;
      case "update":
        // already written above
        logger.info(
          {
            uid: a.row.uid,
            calendarId: opts.calendarId,
            path: a.row.vault_path,
            date: a.row.date_value,
            status: a.row.status_value,
          },
          "event updated",
        );
        break;
      case "rename":
        {
          // A tombstoned row may still hold the destination path.
          const clash = store.getEventByPath(opts.calendarId, a.row.vault_path);
          if (clash && clash.uid !== a.row.uid) store.hardDelete(clash.uid);
        }
        store.upsertEvent({
          uid: a.row.uid,
          calendar_id: opts.calendarId,
          vault_path: a.row.vault_path,
          date_value: a.row.date_value,
          status_value: a.row.status_value,
          duration_min: a.row.duration_min ?? null,
          file_id: a.row.file_id ?? null,
          etag: a.row.etag,
        });
        logger.info(
          {
            uid: a.row.uid,
            calendarId: opts.calendarId,
            from: a.previousPath,
            to: a.row.vault_path,
          },
          "event renamed",
        );
        break;
      case "delete":
        store.tombstone(a.uid);
        logger.info(
          { uid: a.uid, calendarId: opts.calendarId, path: a.vaultPath },
          "event tombstoned",
        );
        break;
    }
  }

  if (actions.length > 0) {
    store.bumpCtag(opts.calendarId);
    return { actions, ctagBumped: true };
  }
  return { actions, ctagBumped: false };
}

function basename(p: string): string {
  const slash = p.lastIndexOf("/");
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

/** Cheap content hash for ETag — ICS body is rendered the same way every time. */
export function computeEtag(
  uid: string,
  vaultPath: string,
  dateValue: string | null,
  vaultName: string,
  statusIcon?: string,
  durationMin?: number | null,
  urlFormat?: UrlFormat,
): string {
  // An undated note is never rendered as an event; hash what identifies it.
  if (dateValue === null) {
    return bodyEtag(`undated\n${uid}\n${vaultPath}\n${statusIcon ?? ""}`);
  }
  // Render the event and hash the canonical body. Any field change → new ETag.
  const ics = renderEvent({
    uid,
    calendar_id: "",
    vault_path: vaultPath,
    date_value: dateValue,
    status_value: null,
    duration_min: durationMin ?? null,
    etag: "",
    tombstoned: 0,
    updated_at: 0,
  }, vaultName, statusIcon, urlFormat);
  return bodyEtag(ics);
}
