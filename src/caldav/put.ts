import type { FastifyReply, FastifyRequest } from "fastify";
import { isServed, resolveRoute, type HandlerContext } from "./handlers.js";
import type { VaultWriter } from "../vault/writer.js";
import type { Logger } from "../logger.js";
import {
  DEFAULT_DURATION_MIN,
  allNoteUrls,
  noteUrl,
  parseEvent,
  renderTodo,
  SEP,
  staleTodoEtag,
  statusValueForTodo,
  todoEtag,
  todoState,
} from "./ics.js";
import { sourceId, type ResolvedCalendar } from "../config.js";
import { computeEtag } from "../sync/reconciler.js";
import { resolveStatusIcon } from "../status.js";

export async function handlePut(
  req: FastifyRequest,
  reply: FastifyReply,
  ctx: HandlerContext,
  writer: VaultWriter,
  logger: Logger,
): Promise<void> {
  const route = resolveRoute(req.url, ctx);
  if (route.kind !== "event") {
    reply.code(404).send();
    return;
  }
  const cal = ctx.calendarsById.get(route.calendarId)!;
  const body = typeof req.body === "string" ? req.body : "";
  const parsed = parseEvent(body);
  logger.debug({ url: req.url, body }, "PUT body");

  // Apple Calendar always preserves the existing UID on edit. For brand-new
  // events created from the calendar UI (which we don't currently support),
  // the UID would not be in our store. We treat unknown UIDs as 404 — the
  // user creates events by adding files in Obsidian, not the other way.
  const ev = ctx.store.getEventByUid(route.uid);

  // A reminder added in the app (unknown UID) becomes a new note.
  if (!ev && cal.kind === "todo" && cal.reminders) {
    await createFromReminder({ ctx, reply, cal, parsed, uid: route.uid, writer, logger });
    return;
  }

  if (!ev || ev.tombstoned || ev.calendar_id !== sourceId(cal) || !isServed(ev, cal)) {
    logger.warn(
      { uid: route.uid, calendarId: cal.id, url: req.url },
      "PUT for unknown event",
    );
    reply.code(404).send();
    return;
  }

  const newDate = parsed.dateValue ?? ev.date_value;
  const newSummary = parsed.summary?.trim() ?? null;

  let vaultPath = ev.vault_path;

  // 1) Handle title change → rename file
  if (newSummary && newSummary !== basenameNoExt(vaultPath)) {
    try {
      const renamed = await writer.renameToTitle(
        cal.resolvedVaultPath,
        vaultPath,
        newSummary,
      );
      if (renamed) {
        vaultPath = renamed;
        ctx.store.renamePath(ev.uid, vaultPath);
      }
    } catch (err) {
      logger.error({ err, vaultPath, newSummary }, "rename failed");
      reply.code(409).send();
      return;
    }
  }

  // 2) Handle date change → update frontmatter
  if (newDate !== ev.date_value) {
    try {
      await writer.setDateProperty(
        cal.resolvedVaultPath,
        vaultPath,
        cal.property,
        newDate,
      );
    } catch (err) {
      logger.error({ err, vaultPath, newDate }, "frontmatter write failed");
      reply.code(500).send();
      return;
    }
  }

  // Reminders' Notes field carries our Obsidian link, and a refetch replaces it
  // with exactly that. Anything else typed there is moved to the end of the
  // note's body first, so it isn't lost. (Our own link, for the old or new
  // path, is not "text".)
  let notesMoved = false;
  const todoNotesCfg = cal.kind === "todo" ? cal.reminders : undefined;
  if (todoNotesCfg && parsed.description) {
    // Our link in any format, for the old or new path: a client's copy may
    // still hold one from before a rename or a url_format change.
    const extra = [ev.vault_path, vaultPath]
      .flatMap((p) => allNoteUrls(cal.vault_name, p))
      .reduce((text, link) => text.split(link).join(""), parsed.description)
      .trim();
    if (extra) {
      try {
        await writer.appendToBody(cal.resolvedVaultPath, vaultPath, extra);
        notesMoved = true;
      } catch (err) {
        logger.error({ err, vaultPath }, "moving reminder notes into the note failed");
        reply.code(500).send();
        return;
      }
    }
  }

  // Keep a client-set length. Only trust it when the PUT carried a timed
  // DTSTART/DTEND pair; otherwise (all-day, or no DTEND) keep what we had.
  // The default length is stored as NULL so unchanged events render as before.
  const durationMin =
    parsed.durationMin === null
      ? ev.duration_min ?? null
      : parsed.durationMin === DEFAULT_DURATION_MIN
        ? null
        : parsed.durationMin;

  // Reminders: ticking / un-ticking a to-do changes STATUS, which maps back to
  // the note's status property. Only write when the state actually changed, so
  // a title or date edit that echoes the current STATUS leaves the note alone.
  const todoCfg = cal.kind === "todo" ? cal.reminders : undefined;
  let statusValue = ev.status_value;
  if (todoCfg && cal.status_property) {
    const wanted = statusValueForTodo(parsed.status, todoCfg);
    const wantedState = wanted === null ? null : todoState(wanted, todoCfg);
    const currentState = todoState(ev.status_value, todoCfg);
    // Reminders has no "in progress": it reports any incomplete item as
    // NEEDS-ACTION. So an incomplete→incomplete NEEDS-ACTION is just an echo
    // and must not demote "In progress" back to "Not started".
    const demotesInProcess = wantedState === "needs-action" && currentState === "in-process";
    if (wanted !== null && wantedState !== currentState && !demotesInProcess) {
      try {
        await writer.setDateProperty(
          cal.resolvedVaultPath,
          vaultPath,
          cal.status_property,
          wanted,
        );
        statusValue = wanted;
      } catch (err) {
        logger.error({ err, vaultPath, wanted }, "status write failed");
        reply.code(500).send();
        return;
      }
    }
  }

  // 3) Update DB row to reflect what we just wrote.
  const icon = resolveStatusIcon(statusValue, cal.status_icons);
  const renderedEtag = computeEtag(
    ev.uid,
    vaultPath,
    newDate,
    cal.vault_name,
    icon,
    durationMin,
    cal.url_format,
  );
  ctx.store.upsertEvent({
    uid: ev.uid,
    calendar_id: sourceId(cal),
    vault_path: vaultPath,
    date_value: newDate,
    status_value: statusValue,
    duration_min: durationMin,
    etag: renderedEtag,
  });
  ctx.store.bumpCtag(sourceId(cal));

  if (todoCfg) {
    // The to-do's ETag is a hash of its own rendering; read the row back so
    // the body (incl. COMPLETED's timestamp) matches what a refetch returns.
    const row = ctx.store.getEventByUid(ev.uid)!;
    const body = renderTodo(row, cal.vault_name, todoCfg, cal.url_format);
    // The client's copy differs from ours if it moved notes into the note, or
    // if its Notes no longer hold our link. Answer with an ETag that won't
    // match what we serve so it refetches (and gets the link back).
    const link = noteUrl(cal.vault_name, vaultPath, cal.url_format);
    const clientHasLink = parsed.description?.includes(link) ?? false;
    reply
      .header("ETag", notesMoved || !clientHasLink ? staleTodoEtag(body) : todoEtag(body))
      .code(204)
      .send();
    return;
  }

  // If the event should have an icon prefix but the submitted body didn't
  // have it (the user edited it out in their calendar app), return an ETag
  // that doesn't match the stored one. Apple Calendar will see the mismatch
  // on the next PROPFIND and refetch the event — restoring the icon in the
  // client UI. For PUTs that left the prefix intact, return the real ETag
  // so we don't trigger a redundant refetch on every date drag.
  const iconWasStrippedByUser = icon !== undefined && !body.includes(SEP);
  const responseEtag = iconWasStrippedByUser
    ? computeEtag(
        ev.uid,
        vaultPath,
        newDate,
        cal.vault_name,
        undefined,
        durationMin,
        cal.url_format,
      )
    : renderedEtag;

  reply.header("ETag", responseEtag).code(204).send();
}

/** Local date as YYYY-MM-DD, for the {{today}} token. */
function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * PUT of an unknown UID into a Reminders collection: create the note. Title →
 * filename, DUE → date property, STATUS → status property, Notes → body.
 */
async function createFromReminder(args: {
  ctx: HandlerContext;
  reply: FastifyReply;
  cal: ResolvedCalendar;
  parsed: ReturnType<typeof parseEvent>;
  uid: string;
  writer: VaultWriter;
  logger: Logger;
}): Promise<void> {
  const { ctx, reply, cal, parsed, uid, writer, logger } = args;
  const cfg = cal.reminders!;
  const title = parsed.summary?.trim() || "Untitled reminder";
  const date = parsed.dateValue;
  const status = statusValueForTodo(parsed.status, cfg) ?? cfg.needs_action;

  const tokens: Record<string, string> = {
    today: localToday(),
    title,
    status,
    date: date ?? "",
  };
  const fill = (s: string) => s.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => tokens[k] ?? "");
  const frontmatter: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.create_frontmatter)) frontmatter[k] = fill(v);
  if (cal.status_property && !(cal.status_property in frontmatter)) {
    frontmatter[cal.status_property] = status;
  }
  if (!(cal.property in frontmatter)) frontmatter[cal.property] = date ?? "";

  let created: { vaultPath: string; fileId: string };
  try {
    created = await writer.createNote({
      vaultRoot: cal.resolvedVaultPath,
      folderAbs: cal.resolvedFolderAbs,
      title,
      frontmatter,
      body: parsed.description ?? "",
    });
  } catch (err) {
    logger.error({ err, uid, title }, "creating note from reminder failed");
    reply.code(500).send();
    return;
  }

  const src = sourceId(cal);
  const icon = resolveStatusIcon(status, cal.status_icons);
  ctx.store.upsertEvent({
    uid,
    calendar_id: src,
    vault_path: created.vaultPath,
    date_value: date,
    status_value: status,
    file_id: created.fileId,
    // Serve the UID the client chose, verbatim; it matches its own copy by it.
    ics_uid: parsed.rawUid || uid,
    etag: computeEtag(uid, created.vaultPath, date, cal.vault_name, icon, undefined, cal.url_format),
  });
  ctx.store.bumpCtag(src);
  logger.info({ uid, vaultPath: created.vaultPath, calendarId: cal.id }, "reminder created note");

  const row = ctx.store.getEventByUid(uid)!;
  // The new reminder has no link in its Notes (we add it), and any Notes text
  // is now the note's body. Either way the client's copy is stale: always
  // force a refetch, or the device that created it never shows the link.
  reply
    .header("ETag", staleTodoEtag(renderTodo(row, cal.vault_name, cfg, cal.url_format)))
    .code(201)
    .send();
}

function basenameNoExt(p: string): string {
  const slash = p.lastIndexOf("/");
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}
