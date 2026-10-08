import type { FastifyReply, FastifyRequest } from "fastify";
import { resolveRoute, type HandlerContext } from "./handlers.js";
import type { VaultWriter } from "../vault/writer.js";
import type { Logger } from "../logger.js";
import {
  DEFAULT_DURATION_MIN,
  bodyEtag,
  parseEvent,
  renderTodo,
  SEP,
  statusValueForTodo,
  todoState,
} from "./ics.js";
import { sourceId } from "../config.js";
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
  if (!ev || ev.tombstoned || ev.calendar_id !== sourceId(cal)) {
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
    reply
      .header("ETag", bodyEtag(renderTodo(row, cal.vault_name, todoCfg)))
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
    ? computeEtag(ev.uid, vaultPath, newDate, cal.vault_name, undefined, durationMin)
    : renderedEtag;

  reply.header("ETag", responseEtag).code(204).send();
}

function basenameNoExt(p: string): string {
  const slash = p.lastIndexOf("/");
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}
