import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { Store } from "../src/db.js";
import { VaultWriter } from "../src/vault/writer.js";
import { buildServer } from "../src/caldav/server.js";
import { reconcile } from "../src/sync/reconciler.js";
import { scanVault } from "../src/vault/scanner.js";
import type { ResolvedCalendar } from "../src/config.js";
import { silentLogger as logger } from "./helpers.js";

const USER = "test";
const PASS = "pw";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

interface Harness {
  app: FastifyInstance;
  store: Store;
  vaults: string[];
  calendars: ResolvedCalendar[];
}

async function setupSingleCalendarWithBasePath(basePath: string): Promise<Harness> {
  const vault = mkdtempSync(join(tmpdir(), "caldav-e2e-base-"));
  const stateDir = mkdtempSync(join(tmpdir(), "caldav-e2e-base-state-"));
  writeFileSync(join(vault, "ship.md"), `---\ndue: 2026-05-15\n---\n`);

  const calendars: ResolvedCalendar[] = [
    {
      id: "tasks",
      name: "Tasks",
      vault_path: vault,
      vault_name: "Base",
      folder: "",
      property: "due",
      resolvedVaultPath: vault,
      resolvedFolderAbs: vault,
    },
  ];

  const store = new Store(stateDir);
  store.ensureCalendars(calendars.map((c) => c.id));
  const writer = new VaultWriter({ store, logger });
  const scanned = await scanVault({ vaultRoot: vault, scanRoot: vault, property: "due", logger });
  reconcile(store, scanned, { vaultName: "Base", calendarId: "tasks" }, logger);

  const app = await buildServer({
    host: "127.0.0.1",
    port: 0,
    username: USER,
    password: PASS,
    store,
    calendars,
    writer,
    logger,
    basePath,
  });
  return { app, store, vaults: [vault], calendars };
}

async function setupSingleCalendar(): Promise<Harness> {
  const vault = mkdtempSync(join(tmpdir(), "caldav-e2e-vault-"));
  const stateDir = mkdtempSync(join(tmpdir(), "caldav-e2e-state-"));
  writeFileSync(join(vault, "ship.md"), `---\ndue: 2026-05-15\n---\n# Ship\n`);
  writeFileSync(join(vault, "meet.md"), `---\ndue: 2026-05-16T14:00:00\n---\n`);

  const calendars: ResolvedCalendar[] = [
    {
      id: "tasks",
      name: "Tasks",
      vault_path: vault,
      vault_name: "TestVault",
      folder: "",
      property: "due",
      resolvedVaultPath: vault,
      resolvedFolderAbs: vault,
    },
  ];

  const store = new Store(stateDir);
  store.ensureCalendars(calendars.map((c) => c.id));
  const writer = new VaultWriter({ store, logger });
  const scanned = await scanVault({
    vaultRoot: vault,
    scanRoot: vault,
    property: "due",
    logger,
  });
  reconcile(store, scanned, { vaultName: "TestVault", calendarId: "tasks" }, logger);

  const app = await buildServer({
    host: "127.0.0.1",
    port: 0,
    username: USER,
    password: PASS,
    store,
    calendars,
    writer,
    logger,
    basePath: "",
  });
  return { app, store, vaults: [vault], calendars };
}

async function setupTwoCalendars(): Promise<Harness> {
  const vault = mkdtempSync(join(tmpdir(), "caldav-e2e-multi-"));
  const stateDir = mkdtempSync(join(tmpdir(), "caldav-e2e-multi-state-"));
  mkdirSync(join(vault, "Tasks"));
  mkdirSync(join(vault, "Events"));
  writeFileSync(join(vault, "Tasks", "ship.md"), `---\ndue: 2026-05-15\n---\n`);
  writeFileSync(join(vault, "Tasks", "meet.md"), `---\ndue: 2026-05-16\n---\n`);
  writeFileSync(join(vault, "Events", "launch.md"), `---\nscheduled: 2026-06-01\n---\n`);

  const calendars: ResolvedCalendar[] = [
    {
      id: "tasks",
      name: "Tasks",
      vault_path: vault,
      vault_name: "Multi",
      folder: "Tasks",
      property: "due",
      color: "#FF0000",
      resolvedVaultPath: vault,
      resolvedFolderAbs: join(vault, "Tasks"),
    },
    {
      id: "events",
      name: "Events",
      vault_path: vault,
      vault_name: "Multi",
      folder: "Events",
      property: "scheduled",
      color: "#00FF00",
      resolvedVaultPath: vault,
      resolvedFolderAbs: join(vault, "Events"),
    },
  ];

  const store = new Store(stateDir);
  store.ensureCalendars(calendars.map((c) => c.id));
  const writer = new VaultWriter({ store, logger });
  for (const cal of calendars) {
    const scanned = await scanVault({
      vaultRoot: cal.resolvedVaultPath,
      scanRoot: cal.resolvedFolderAbs,
      property: cal.property,
      logger,
    });
    reconcile(store, scanned, { vaultName: cal.vault_name, calendarId: cal.id }, logger);
  }

  const app = await buildServer({
    host: "127.0.0.1",
    port: 0,
    username: USER,
    password: PASS,
    store,
    calendars,
    writer,
    logger,
    basePath: "",
  });
  return { app, store, vaults: [vault], calendars };
}

async function setupTwoVaults(): Promise<Harness> {
  const vaultA = mkdtempSync(join(tmpdir(), "caldav-e2e-vaultA-"));
  const vaultB = mkdtempSync(join(tmpdir(), "caldav-e2e-vaultB-"));
  const stateDir = mkdtempSync(join(tmpdir(), "caldav-e2e-2vault-state-"));
  // Same relative path "Tasks/foo.md" lives in both vaults — this is the
  // collision case the per-calendar UNIQUE constraint exists to allow.
  mkdirSync(join(vaultA, "Tasks"));
  mkdirSync(join(vaultB, "Tasks"));
  writeFileSync(join(vaultA, "Tasks", "foo.md"), `---\ndue: 2026-05-01\n---\n`);
  writeFileSync(join(vaultB, "Tasks", "foo.md"), `---\ndue: 2026-06-01\n---\n`);

  const calendars: ResolvedCalendar[] = [
    {
      id: "personal",
      name: "Personal",
      vault_path: vaultA,
      vault_name: "Personal",
      folder: "Tasks",
      property: "due",
      resolvedVaultPath: vaultA,
      resolvedFolderAbs: join(vaultA, "Tasks"),
    },
    {
      id: "work",
      name: "Work",
      vault_path: vaultB,
      vault_name: "Work",
      folder: "Tasks",
      property: "due",
      resolvedVaultPath: vaultB,
      resolvedFolderAbs: join(vaultB, "Tasks"),
    },
  ];

  const store = new Store(stateDir);
  store.ensureCalendars(calendars.map((c) => c.id));
  const writer = new VaultWriter({ store, logger });
  for (const cal of calendars) {
    const scanned = await scanVault({
      vaultRoot: cal.resolvedVaultPath,
      scanRoot: cal.resolvedFolderAbs,
      property: cal.property,
      logger,
    });
    reconcile(store, scanned, { vaultName: cal.vault_name, calendarId: cal.id }, logger);
  }

  const app = await buildServer({
    host: "127.0.0.1",
    port: 0,
    username: USER,
    password: PASS,
    store,
    calendars,
    writer,
    logger,
    basePath: "",
  });
  return { app, store, vaults: [vaultA, vaultB], calendars };
}

describe("CalDAV server (single calendar)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupSingleCalendar();
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  it("OPTIONS advertises CalDAV", async () => {
    const res = await h.app.inject({ method: "OPTIONS", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["dav"]).toMatch(/calendar-access/);
  });

  it("requires auth on PROPFIND", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: "/",
      headers: { depth: "0" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/Basic/);
  });

  it("PROPFIND on / returns current-user-principal", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: "/",
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propfind xmlns:d="DAV:">
          <d:prop><d:current-user-principal/></d:prop>
        </d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain(`/principals/${USER}/`);
  });

  it("PROPFIND on the calendar lists events at depth 1", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">
          <d:prop><d:getetag/><cs:getctag/></d:prop>
        </d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain(`<cs:getctag>`);
    const responses = res.body.match(/<d:response>/g) ?? [];
    expect(responses.length).toBe(3); // collection + 2 events
  });

  it("REPORT calendar-multiget returns calendar-data", async () => {
    const events = h.store.getAllLiveEvents("tasks");
    const href = `/calendars/${USER}/tasks/${encodeURIComponent(events[0]!.uid)}.ics`;
    const res = await h.app.inject({
      method: "REPORT" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
          <d:prop><d:getetag/><c:calendar-data/></d:prop>
          <d:href>${href}</d:href>
        </c:calendar-multiget>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain("BEGIN:VEVENT");
    expect(res.body).toContain(events[0]!.uid);
  });

  it("GET an event returns its ICS body", async () => {
    const events = h.store.getAllLiveEvents("tasks");
    const res = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(events[0]!.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("BEGIN:VEVENT");
    expect(res.headers["etag"]).toBeDefined();
  });

  it("PUT a new date writes back to the file", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "ship.md")!;
    const newBody = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:ship",
      "DTSTART;VALUE=DATE:20260601",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["etag"]).toBeDefined();

    const after = readFileSync(join(h.vaults[0]!, "ship.md"), "utf8");
    expect(after).toMatch(/due:\s*'?2026-06-01'?/);
    expect(h.store.getEventByUid(ev.uid)?.date_value).toBe("2026-06-01");
  });

  it("keeps a client-set length when the date later changes in Obsidian", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "meet.md")!;
    const url = `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`;
    const put = await h.app.inject({
      method: "PUT",
      url,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        `UID:${ev.uid}@obsidian-caldav`,
        "SUMMARY:meet",
        "DTSTART:20260516T140000",
        "DTEND:20260516T163000",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(put.statusCode).toBe(204);
    expect(h.store.getEventByUid(ev.uid)?.duration_min).toBe(150);

    // Obsidian edits the date; the watcher's reconcile picks it up.
    writeFileSync(join(h.vaults[0]!, "meet.md"), `---\ndue: 2026-05-20T09:00:00\n---\n`);
    const scanned = await scanVault({
      vaultRoot: h.vaults[0]!,
      scanRoot: h.vaults[0]!,
      property: "due",
      logger,
    });
    reconcile(h.store, scanned, { vaultName: "TestVault", calendarId: "tasks" }, logger);

    const get = await h.app.inject({ method: "GET", url, headers: { authorization: AUTH } });
    expect(get.body).toContain("DTSTART:20260520T090000");
    expect(get.body).toContain("DTEND:20260520T113000");
  });

  it("PUT with a default-length DTEND clears the stored duration", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "meet.md")!;
    h.store.upsertEvent({ ...ev, duration_min: 150 });
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        `UID:${ev.uid}@obsidian-caldav`,
        "SUMMARY:meet",
        "DTSTART:20260516T140000",
        "DTEND:20260516T150000",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(res.statusCode).toBe(204);
    expect(h.store.getEventByUid(ev.uid)?.duration_min).toBeNull();
  });

  it("PUT with new SUMMARY renames the file", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "ship.md")!;
    const newBody = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:ship it now",
      "DTSTART;VALUE=DATE:20260515",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(res.statusCode).toBe(204);
    expect(h.store.getEventByUid(ev.uid)?.vault_path).toBe("ship it now.md");
  });

  it("DELETE clears the date property and tombstones the event", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "ship.md")!;
    const res = await h.app.inject({
      method: "DELETE",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.statusCode).toBe(204);

    const after = readFileSync(join(h.vaults[0]!, "ship.md"), "utf8");
    expect(after).not.toMatch(/due:/);
    expect(h.store.getEventByUid(ev.uid)?.tombstoned).toBe(1);
  });

  it("ctag bumps after a write", async () => {
    const before = h.store.getCtag("tasks");
    const ev = h.store.getAllLiveEvents("tasks")[0]!;
    await h.app.inject({
      method: "DELETE",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    const after = h.store.getCtag("tasks");
    expect(after).not.toBe(before);
  });
});

describe("CalDAV server (multiple calendars, one vault)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupTwoCalendars();
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  it("PROPFIND on calendar-home at depth 1 lists every calendar", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">
          <d:prop><d:displayname/><cs:getctag/><d:resourcetype/></d:prop>
        </d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain(`/calendars/${USER}/tasks/`);
    expect(res.body).toContain(`/calendars/${USER}/events/`);
    expect(res.body).toContain(">Tasks<");
    expect(res.body).toContain(">Events<");
  });

  it("each calendar serves only its own events", async () => {
    const tasks = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`,
    });
    expect((tasks.body.match(/<d:response>/g) ?? []).length).toBe(3);

    const events = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/events/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`,
    });
    expect((events.body.match(/<d:response>/g) ?? []).length).toBe(2);
  });

  it("rejects an event GET against the wrong calendar", async () => {
    const ev = h.store.getAllLiveEvents("tasks")[0]!;
    const res = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/events/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.statusCode).toBe(404);
  });

  it("PUT to a calendar uses that calendar's property when writing back", async () => {
    const ev = h.store.getAllLiveEvents("events").find((e) => e.vault_path === "Events/launch.md")!;
    const newBody = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:launch",
      "DTSTART;VALUE=DATE:20260615",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/events/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(res.statusCode).toBe(204);
    const after = readFileSync(join(h.vaults[0]!, "Events", "launch.md"), "utf8");
    expect(after).toMatch(/scheduled:\s*'?2026-06-15'?/);
    expect(after).not.toMatch(/^due:/m);
  });

  it("each calendar has an independent ctag", async () => {
    const tasksBefore = h.store.getCtag("tasks");
    const eventsBefore = h.store.getCtag("events");
    const ev = h.store.getAllLiveEvents("tasks")[0]!;
    await h.app.inject({
      method: "DELETE",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(h.store.getCtag("tasks")).not.toBe(tasksBefore);
    expect(h.store.getCtag("events")).toBe(eventsBefore);
  });

  it("calendar-color is per-calendar", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propfind xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
          <d:prop><ical:calendar-color/></d:prop>
        </d:propfind>`,
    });
    expect(res.body).toContain("#FF0000");
    expect(res.body).not.toContain("#00FF00");
  });

  it("PROPPATCH persists calendar-color and PROPFIND returns the override", async () => {
    const patch = await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
          <d:set><d:prop><ical:calendar-color>#123456FF</ical:calendar-color></d:prop></d:set>
        </d:propertyupdate>`,
    });
    expect(patch.statusCode).toBe(207);
    expect(patch.body).toContain("200 OK");

    const get = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propfind xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
          <d:prop><ical:calendar-color/></d:prop>
        </d:propfind>`,
    });
    expect(get.body).toContain("#123456FF");
    // Original config color is no longer returned.
    expect(get.body).not.toContain(">#FF0000<");
  });

  it("PROPPATCH persists displayname", async () => {
    await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<?xml version="1.0"?>
        <d:propertyupdate xmlns:d="DAV:">
          <d:set><d:prop><d:displayname>Renamed By Apple</d:displayname></d:prop></d:set>
        </d:propertyupdate>`,
    });
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>`,
    });
    expect(res.body).toContain(">Renamed By Apple<");
  });

  it("PROPPATCH remove clears the override and falls back to config", async () => {
    // First set an override.
    await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
        <d:set><d:prop><ical:calendar-color>#ABCDEFFF</ical:calendar-color></d:prop></d:set>
      </d:propertyupdate>`,
    });
    // Then remove it.
    await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
        <d:remove><d:prop><ical:calendar-color/></d:prop></d:remove>
      </d:propertyupdate>`,
    });
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
        <d:prop><ical:calendar-color/></d:prop>
      </d:propfind>`,
    });
    expect(res.body).toContain("#FF0000"); // back to the config-defined color
  });

  it("PROPPATCH on a non-writable property returns 403 in propstat", async () => {
    const res = await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<d:propertyupdate xmlns:d="DAV:">
        <d:set><d:prop><d:resourcetype>nope</d:resourcetype></d:prop></d:set>
      </d:propertyupdate>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain("403 Forbidden");
  });

  it("PROPPATCH calendar-color with attributes (Apple's `symbolic-color`) is accepted", async () => {
    const patch = await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<?xml version="1.0" encoding="utf-8"?>
        <d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
          <d:set>
            <d:prop>
              <ical:calendar-color symbolic-color="custom">#AABBCCFF</ical:calendar-color>
            </d:prop>
          </d:set>
        </d:propertyupdate>`,
    });
    expect(patch.statusCode).toBe(207);
    expect(patch.body).toContain("200 OK");
    expect(patch.body).not.toContain("422");

    const get = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
        <d:prop><ical:calendar-color/></d:prop>
      </d:propfind>`,
    });
    expect(get.body).toContain("#AABBCCFF");
  });

  it("rejects bogus calendar-color values with 422", async () => {
    const res = await h.app.inject({
      method: "PROPPATCH" as never,
      url: `/calendars/${USER}/tasks/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">
        <d:set><d:prop><ical:calendar-color>not-a-color</ical:calendar-color></d:prop></d:set>
      </d:propertyupdate>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain("422 Unprocessable Entity");
  });
});

describe("CalDAV server (calendars in different vaults)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupTwoVaults();
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  it("stores both events even though their vault_paths collide", () => {
    const personal = h.store.getAllLiveEvents("personal");
    const work = h.store.getAllLiveEvents("work");
    expect(personal).toHaveLength(1);
    expect(work).toHaveLength(1);
    expect(personal[0]!.vault_path).toBe("Tasks/foo.md");
    expect(work[0]!.vault_path).toBe("Tasks/foo.md");
    expect(personal[0]!.uid).not.toBe(work[0]!.uid);
  });

  it("PUT to the personal calendar writes to vault A only", async () => {
    const ev = h.store.getAllLiveEvents("personal")[0]!;
    const body = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:foo",
      "DTSTART;VALUE=DATE:20260520",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/personal/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: body,
    });
    expect(res.statusCode).toBe(204);

    const a = readFileSync(join(h.vaults[0]!, "Tasks", "foo.md"), "utf8");
    const b = readFileSync(join(h.vaults[1]!, "Tasks", "foo.md"), "utf8");
    expect(a).toMatch(/due:\s*'?2026-05-20'?/);
    expect(b).toMatch(/due:\s*'?2026-06-01'?/); // vault B untouched
  });

  it("rejects an event GET against the wrong-vault calendar", async () => {
    const ev = h.store.getAllLiveEvents("personal")[0]!;
    const res = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/work/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("CalDAV server (with base_path)", () => {
  let h: Harness;
  const BASE = "/obsidian-caldav";
  beforeEach(async () => {
    h = await setupSingleCalendarWithBasePath(BASE);
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  it("PROPFIND on the bare base_path returns the root", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `${BASE}/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    // Emitted href must include the base_path so clients follow it back through the proxy.
    expect(res.body).toContain(`${BASE}/principals/${USER}/`);
  });

  it("also accepts requests at the root path (proxy that strips the prefix)", async () => {
    // Tailscale Serve and other reverse proxies sometimes strip the mount
    // prefix before forwarding. The server treats prefixed and unprefixed
    // requests the same way.
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `/principals/${USER}/`,
      headers: { authorization: AUTH, depth: "0", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    // Emitted hrefs still include the prefix so clients walk back through the proxy.
    expect(res.body).toContain(`${BASE}/principals/${USER}/`);
  });

  it("calendar-home PROPFIND lists calendars under the base_path", async () => {
    const res = await h.app.inject({
      method: "PROPFIND" as never,
      url: `${BASE}/calendars/${USER}/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain(`${BASE}/calendars/${USER}/tasks/`);
    expect(res.body).not.toContain(`>/calendars/${USER}/tasks/<`);
  });

  it("event GET works through the base_path", async () => {
    const ev = h.store.getAllLiveEvents("tasks")[0]!;
    const res = await h.app.inject({
      method: "GET",
      url: `${BASE}/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("BEGIN:VEVENT");
  });
});

async function setupWithStatusIcons(): Promise<Harness> {
  const vault = mkdtempSync(join(tmpdir(), "caldav-e2e-status-"));
  const stateDir = mkdtempSync(join(tmpdir(), "caldav-e2e-status-state-"));
  writeFileSync(
    join(vault, "open-task.md"),
    `---\ndue: 2026-05-15\nStatus: 'In progress'\n---\n`,
  );
  writeFileSync(
    join(vault, "done-task.md"),
    `---\ndue: 2026-05-16\nStatus: Complete\n---\n`,
  );
  writeFileSync(
    join(vault, "no-status.md"),
    `---\ndue: 2026-05-17\n---\n`,
  );

  const calendars: ResolvedCalendar[] = [
    {
      id: "tasks",
      name: "Tasks",
      vault_path: vault,
      vault_name: "Status",
      folder: "",
      property: "due",
      status_property: "Status",
      status_icons: { "Not started": "◎", "In progress": "◎", Complete: "◉" },
      resolvedVaultPath: vault,
      resolvedFolderAbs: vault,
    },
  ];

  const store = new Store(stateDir);
  store.ensureCalendars(calendars.map((c) => c.id));
  const writer = new VaultWriter({ store, logger });
  const scanned = await scanVault({
    vaultRoot: vault,
    scanRoot: vault,
    property: "due",
    statusProperty: "Status",
    logger,
  });
  reconcile(
    store,
    scanned,
    {
      vaultName: "Status",
      calendarId: "tasks",
      statusIcons: calendars[0]!.status_icons,
    },
    logger,
  );

  const app = await buildServer({
    host: "127.0.0.1",
    port: 0,
    username: USER,
    password: PASS,
    store,
    calendars,
    writer,
    logger,
    basePath: "",
  });
  return { app, store, vaults: [vault], calendars };
}

describe("CalDAV server (status icons)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupWithStatusIcons();
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  it("prepends ◎ to in-progress events and ◉ to complete events", async () => {
    const events = h.store.getAllLiveEvents("tasks");
    const open = events.find((e) => e.vault_path === "open-task.md")!;
    const done = events.find((e) => e.vault_path === "done-task.md")!;

    const openRes = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(open.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(openRes.body).toMatch(/SUMMARY:◎ ​open-task/);

    const doneRes = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(done.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(doneRes.body).toMatch(/SUMMARY:◉ ​done-task/);
  });

  it("leaves SUMMARY untouched when no status property is set on the file", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "no-status.md")!;
    const res = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.body).toMatch(/SUMMARY:no-status/);
    expect(res.body).not.toContain("​");
  });

  it("PUT with the icon-prefixed SUMMARY does not put the icon in the filename", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "open-task.md")!;
    // Apple Calendar would send back what we rendered, plus the user's edit.
    const newBody = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:◎ ​renamed-task",
      "DTSTART;VALUE=DATE:20260515",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(res.statusCode).toBe(204);
    expect(h.store.getEventByUid(ev.uid)?.vault_path).toBe("renamed-task.md");
  });

  it("PUT without the icon prefix returns a different ETag so the client refetches and re-syncs the icon", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "open-task.md")!;
    // User deleted the icon prefix in their calendar app. Body has no SEP.
    const newBody = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:open-task",
      "DTSTART;VALUE=DATE:20260515",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const putRes = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(putRes.statusCode).toBe(204);
    const putEtag = putRes.headers["etag"] as string;

    // Fetch the event — server still renders with the icon, and ETag differs
    // from what PUT returned, so the client knows to refresh.
    const getRes = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toMatch(/SUMMARY:◎ ​open-task/);
    expect(getRes.headers["etag"]).not.toBe(putEtag);
  });

  it("PUT that preserves the icon prefix returns the canonical ETag (no spurious refetch)", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "open-task.md")!;
    // Apple sends back what we rendered — date change only, prefix intact.
    const newBody = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:◎ ​open-task",
      "DTSTART;VALUE=DATE:20260520",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const putRes = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(putRes.statusCode).toBe(204);
    const putEtag = putRes.headers["etag"] as string;
    const getRes = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(getRes.headers["etag"]).toBe(putEtag);
  });

  it("PUT with a SUMMARY that contains a stale icon (from cached client) is still stripped", async () => {
    const ev = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "open-task.md")!;
    // User configured ◎ → ⏺ later; client still has SUMMARY rendered with ◎.
    // The hidden ZWSP marker is what we use to identify the prefix region,
    // so we strip correctly even though ◎ is no longer in the icon map.
    const newBody = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${ev.uid}@obsidian-caldav`,
      "SUMMARY:⏺ ​stale-icon-task",
      "DTSTART;VALUE=DATE:20260515",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(ev.uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: newBody,
    });
    expect(res.statusCode).toBe(204);
    expect(h.store.getEventByUid(ev.uid)?.vault_path).toBe("stale-icon-task.md");
  });
});

async function setupWithReminders(extra: Partial<ResolvedCalendar> = {}): Promise<Harness> {
  const vault = mkdtempSync(join(tmpdir(), "caldav-e2e-rem-"));
  const stateDir = mkdtempSync(join(tmpdir(), "caldav-e2e-rem-state-"));
  writeFileSync(join(vault, "open.md"), `---\ndue: 2026-05-15T09:00:00\nStatus: Not started\n---\n`);
  writeFileSync(join(vault, "wip.md"), `---\ndue: 2026-05-16\nStatus: In progress\n---\n`);
  writeFileSync(join(vault, "done.md"), `---\ndue: 2026-05-17\nStatus: Complete\n---\n`);
  writeFileSync(join(vault, "later.md"), `---\nStatus: Not started\ndue:\n---\n`);

  const calendars: ResolvedCalendar[] = [
    {
      id: "tasks",
      name: "Tasks",
      vault_path: vault,
      vault_name: "Rem",
      folder: "",
      property: "due",
      status_property: "Status",
      status_icons: { "Not started": "◎", "In progress": "◎", Complete: "◉" },
      reminders: {
        needs_action: "Not started",
        in_process: "In progress",
        completed: "Complete",
        create_frontmatter: {
          Created: "{{today}}",
          Status: "{{status}}",
          Summary: "{{status}}. {{title}}.",
          due: "{{date}}",
        },
      },
      resolvedVaultPath: vault,
      resolvedFolderAbs: vault,
      ...extra,
    },
  ];

  const store = new Store(stateDir);
  store.ensureCalendars(calendars.map((c) => c.id));
  const writer = new VaultWriter({ store, logger });
  const scanned = await scanVault({
    vaultRoot: vault,
    scanRoot: vault,
    property: "due",
    statusProperty: "Status",
    includeUndated: true,
    logger,
  });
  reconcile(
    store,
    scanned,
    {
      vaultName: "Rem",
      calendarId: "tasks",
      statusIcons: calendars[0]!.status_icons,
      urlFormat: calendars[0]!.url_format,
    },
    logger,
  );
  const app = await buildServer({
    host: "127.0.0.1",
    port: 0,
    username: USER,
    password: PASS,
    store,
    calendars,
    writer,
    logger,
    basePath: "",
  });
  return { app, store, vaults: [vault], calendars };
}

describe("CalDAV server (Reminders / VTODO)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupWithReminders();
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  const todoUrl = (uid: string) => `/calendars/${USER}/tasks-reminders/${encodeURIComponent(uid)}.ics`;
  const uidOf = (path: string) =>
    h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === path)!.uid;
  const todoBody = (uid: string, lines: string[]) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTODO",
      `UID:${uid}@obsidian-caldav`,
      ...lines,
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
  const put = (uid: string, lines: string[]) =>
    h.app.inject({
      method: "PUT",
      url: todoUrl(uid),
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: todoBody(uid, lines),
    });

  it("lists a VTODO collection next to the VEVENT one", async () => {
    const res = await h.app.inject({
      method: "PROPFIND",
      url: `/calendars/${USER}/`,
      headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
      payload: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:displayname/><c:supported-calendar-component-set/></d:prop></d:propfind>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain("/calendars/test/tasks/");
    expect(res.body).toContain("/calendars/test/tasks-reminders/");
    expect(res.body).toContain('<c:comp name="VEVENT"/>');
    expect(res.body).toContain('<c:comp name="VTODO"/>');
  });

  it("serves notes as VTODOs with STATUS, DUE and no icon prefix", async () => {
    const get = async (p: string) =>
      (await h.app.inject({ method: "GET", url: todoUrl(uidOf(p)), headers: { authorization: AUTH } })).body;
    const open = await get("open.md");
    expect(open).toContain("BEGIN:VTODO");
    expect(open).toContain("SUMMARY:open\r\n");
    expect(open).toContain("DUE:20260515T090000");
    expect(open).toContain("STATUS:NEEDS-ACTION");
    expect(open).toContain("URL;VALUE=URI:obsidian://open?vault=Rem&file=open.md");
    // Reminders only shows Notes for CalDAV lists, so the link is also in DESCRIPTION.
    expect(open).toContain("DESCRIPTION:obsidian://open?vault=Rem&file=open.md");
    expect(await get("wip.md")).toContain("STATUS:IN-PROCESS");
    const done = await get("done.md");
    expect(done).toContain("DUE;VALUE=DATE:20260517");
    expect(done).toContain("STATUS:COMPLETED");
    expect(done).toContain("PERCENT-COMPLETE:100");
    expect(done).toMatch(/COMPLETED:\d{8}T\d{6}Z/);
  });

  it("serves a different ETag for the to-do than for the event", async () => {
    const uid = uidOf("open.md");
    const ev = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(uid)}.ics`,
      headers: { authorization: AUTH },
    });
    const td = await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } });
    expect(ev.body).toContain("BEGIN:VEVENT");
    expect(td.headers["etag"]).toBeDefined();
    expect(td.headers["etag"]).not.toBe(ev.headers["etag"]);
  });

  it("does not serve a to-do under the event collection or vice versa", async () => {
    const uid = uidOf("open.md");
    const res = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/other/${encodeURIComponent(uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(res.statusCode).toBe(404);
  });

  it("ticking a reminder writes the completed status back to the note", async () => {
    const uid = uidOf("open.md");
    // A real client echoes our link in Notes, so its copy is current and no refetch is needed.
    const res = await put(uid, [
      "SUMMARY:open",
      "DUE:20260515T090000",
      "STATUS:COMPLETED",
      "DESCRIPTION:obsidian://open?vault=Rem&file=open.md",
    ]);
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).toMatch(/Status:\s*Complete/);
    const row = h.store.getEventByUid(uid)!;
    expect(row.status_value).toBe("Complete");
    expect(row.calendar_id).toBe("tasks"); // still owned by the event calendar
    // The to-do now renders as completed and the PUT's ETag matches a refetch.
    const get = await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } });
    expect(get.body).toContain("STATUS:COMPLETED");
    expect(res.headers["etag"]).toBe(get.headers["etag"]);
    // …and the VEVENT in Calendar picks up the ◉ icon.
    const ev = await h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/tasks/${encodeURIComponent(uid)}.ics`,
      headers: { authorization: AUTH },
    });
    expect(ev.body).toContain("◉");
  });

  it("un-ticking writes the needs-action status", async () => {
    const uid = uidOf("done.md");
    const res = await put(uid, ["SUMMARY:done", "DUE;VALUE=DATE:20260517", "STATUS:NEEDS-ACTION"]);
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "done.md"), "utf8")).toMatch(/Status:\s*Not started/);
  });

  it("leaves the status alone when the PUT echoes the current state", async () => {
    const uid = uidOf("wip.md");
    const before = readFileSync(join(h.vaults[0]!, "wip.md"), "utf8");
    const res = await put(uid, ["SUMMARY:wip", "DUE;VALUE=DATE:20260516", "STATUS:IN-PROCESS"]);
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "wip.md"), "utf8")).toBe(before);
  });

  it("keeps In progress when Reminders echoes NEEDS-ACTION (it has no in-progress state)", async () => {
    const uid = uidOf("wip.md");
    const before = readFileSync(join(h.vaults[0]!, "wip.md"), "utf8");
    const res = await put(uid, ["SUMMARY:wip renamed", "DUE;VALUE=DATE:20260516", "STATUS:NEEDS-ACTION"]);
    expect(res.statusCode).toBe(204);
    expect(h.store.getEventByUid(uid)!.status_value).toBe("In progress");
    expect(readFileSync(join(h.vaults[0]!, "wip renamed.md"), "utf8")).toBe(before);
  });

  it("ticking an In progress reminder still completes it", async () => {
    const uid = uidOf("wip.md");
    await put(uid, ["SUMMARY:wip", "DUE;VALUE=DATE:20260516", "STATUS:COMPLETED"]);
    expect(readFileSync(join(h.vaults[0]!, "wip.md"), "utf8")).toMatch(/Status:\s*Complete/);
  });

  it("changing the due date writes the date property and keeps the event's length", async () => {
    const uid = uidOf("open.md");
    h.store.upsertEvent({ ...h.store.getEventByUid(uid)!, duration_min: 90 });
    const res = await put(uid, ["SUMMARY:open", "DUE:20260601T140000", "STATUS:NEEDS-ACTION"]);
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).toMatch(/due:\s*'?2026-06-01T14:00:00'?/);
    expect(h.store.getEventByUid(uid)!.duration_min).toBe(90);
  });

  it("renaming a reminder renames the note", async () => {
    const uid = uidOf("open.md");
    const res = await put(uid, ["SUMMARY:renamed task", "DUE:20260515T090000", "STATUS:NEEDS-ACTION"]);
    expect(res.statusCode).toBe(204);
    expect(h.store.getEventByUid(uid)!.vault_path).toBe("renamed task.md");
  });

  it("deleting a reminder clears the date property", async () => {
    const uid = uidOf("open.md");
    const res = await h.app.inject({ method: "DELETE", url: todoUrl(uid), headers: { authorization: AUTH } });
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).not.toMatch(/due:/);
  });

  describe("text typed into a reminder's Notes", () => {
    const linkFor = (p: string) =>
      `obsidian://open?vault=Rem&file=${encodeURIComponent(p)}`;
    const getEtag = async (uid: string) =>
      (await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } })).headers["etag"];

    it("is appended to the end of the note body, and the client is told to refetch", async () => {
      const uid = uidOf("open.md");
      const res = await put(uid, [
        "SUMMARY:open",
        "DUE:20260515T090000",
        "STATUS:NEEDS-ACTION",
        `DESCRIPTION:${linkFor("open.md").replace(/,/g, "\\,")}\\nBuy a gift\\, wrap it`,
      ]);
      expect(res.statusCode).toBe(204);
      const text = readFileSync(join(h.vaults[0]!, "open.md"), "utf8");
      expect(text).toMatch(/---\n\nBuy a gift, wrap it\n$/);
      expect(text).not.toContain("obsidian://");
      // The PUT's ETag must not match what we now serve, so the client refetches.
      expect(res.headers["etag"]).not.toBe(await getEtag(uid));
      // The reminder is served with only the link.
      const body = (await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } })).body;
      expect(body).toContain(`DESCRIPTION:${linkFor("open.md")}`);
      expect(body).not.toContain("Buy a gift");
    });

    it("is not appended twice if the same PUT arrives again", async () => {
      const uid = uidOf("open.md");
      const lines = ["SUMMARY:open", "DUE:20260515T090000", "STATUS:NEEDS-ACTION", "DESCRIPTION:Call the bank"];
      await put(uid, lines);
      await put(uid, lines);
      const text = readFileSync(join(h.vaults[0]!, "open.md"), "utf8");
      expect(text.match(/Call the bank/g)).toHaveLength(1);
    });

    it("is appended after existing body text", async () => {
      writeFileSync(join(h.vaults[0]!, "wip.md"), `---\ndue: 2026-05-16\nStatus: In progress\n---\n\nExisting detail.\n`);
      const uid = uidOf("wip.md");
      await put(uid, ["SUMMARY:wip", "DUE;VALUE=DATE:20260516", "STATUS:IN-PROCESS", "DESCRIPTION:More"]);
      expect(readFileSync(join(h.vaults[0]!, "wip.md"), "utf8")).toMatch(/Existing detail\.\n\nMore\n$/);
    });

    it("leaves the note alone, with the real ETag, when Notes hold only our link", async () => {
      const uid = uidOf("open.md");
      const before = readFileSync(join(h.vaults[0]!, "open.md"), "utf8");
      const res = await put(uid, [
        "SUMMARY:open",
        "DUE:20260515T090000",
        "STATUS:NEEDS-ACTION",
        `DESCRIPTION:${linkFor("open.md")}`,
      ]);
      expect(res.statusCode).toBe(204);
      expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).toBe(before);
      expect(res.headers["etag"]).toBe(await getEtag(uid));
    });

    it("keeps a link to a different note that was pasted into Notes", async () => {
      const uid = uidOf("open.md");
      const other = "obsidian://open?vault=Rem&file=Notes%2FCar";
      await put(uid, [
        "SUMMARY:open",
        "DUE:20260515T090000",
        "STATUS:NEEDS-ACTION",
        `DESCRIPTION:${linkFor("open.md")}\\n${other}`,
      ]);
      expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).toMatch(/\n\nobsidian:\/\/open\?vault=Rem&file=Notes%2FCar\n$/);
    });

    it("a new reminder always makes the creating client refetch, with or without Notes", async () => {
      const withNotes = await put("44444444-4444-4444-4444-444444444444", [
        "SUMMARY:Has notes",
        "STATUS:NEEDS-ACTION",
        "DESCRIPTION:Some detail",
      ]);
      expect(withNotes.statusCode).toBe(201);
      expect(withNotes.headers["etag"]).not.toBe(await getEtag("44444444-4444-4444-4444-444444444444"));
      const bare = await put("55555555-5555-5555-5555-555555555555", ["SUMMARY:No notes", "STATUS:NEEDS-ACTION"]);
      expect(bare.statusCode).toBe(201);
      // It has no link in its Notes yet; the server added one, so it must refetch.
      expect(bare.headers["etag"]).not.toBe(await getEtag("55555555-5555-5555-5555-555555555555"));
    });

    it("an edit that leaves Notes without our link makes the client refetch it", async () => {
      const uid = uidOf("open.md");
      const res = await put(uid, ["SUMMARY:open", "DUE:20260515T090000", "STATUS:NEEDS-ACTION"]);
      expect(res.statusCode).toBe(204);
      expect(res.headers["etag"]).not.toBe(await getEtag(uid));
    });
  });

  describe("notes with no date and reminders added in the app", () => {
    const listHrefs = async (coll: string) => {
      const res = await h.app.inject({
        method: "PROPFIND",
        url: `/calendars/${USER}/${coll}/`,
        headers: { authorization: AUTH, depth: "1", "content-type": "application/xml" },
        payload: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`,
      });
      return res.body;
    };
    const rescan = async () => {
      const scanned = await scanVault({
        vaultRoot: h.vaults[0]!,
        scanRoot: h.vaults[0]!,
        property: "due",
        statusProperty: "Status",
        includeUndated: true,
        logger,
      });
      reconcile(h.store, scanned, { vaultName: "Rem", calendarId: "tasks" }, logger);
    };

    it("serves an undated note to Reminders but not to Calendar", async () => {
      const uid = uidOf("later.md");
      expect(await listHrefs("tasks-reminders")).toContain(encodeURIComponent(uid));
      expect(await listHrefs("tasks")).not.toContain(encodeURIComponent(uid));
      const todo = await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } });
      expect(todo.statusCode).toBe(200);
      expect(todo.body).not.toContain("DUE");
      expect(todo.body).toContain("STATUS:NEEDS-ACTION");
      const ev = await h.app.inject({
        method: "GET",
        url: `/calendars/${USER}/tasks/${encodeURIComponent(uid)}.ics`,
        headers: { authorization: AUTH },
      });
      expect(ev.statusCode).toBe(404);
    });

    it("creates a note when a new reminder is PUT", async () => {
      const uid = "58D943DD-7E68-4607-ABD5-2D866C994D4D";
      const res = await put(uid, [
        "SUMMARY:Buy milk",
        "DUE:20261010T090000",
        "STATUS:NEEDS-ACTION",
        "DESCRIPTION:Semi-skimmed\\, 2 litres",
      ]);
      expect(res.statusCode).toBe(201);
      expect(res.headers["etag"]).toBeDefined();
      const text = readFileSync(join(h.vaults[0]!, "Buy milk.md"), "utf8");
      expect(text).toMatch(/^---\nCreated: \d{4}-\d{2}-\d{2}\nStatus: Not started\nSummary: Not started\. Buy milk\.\ndue: 2026-10-10T09:00:00\n---\n/);
      expect(text).toContain("Semi-skimmed, 2 litres");
      const row = h.store.getEventByUid(uid)!;
      expect(row).toMatchObject({ calendar_id: "tasks", vault_path: "Buy milk.md", date_value: "2026-10-10T09:00:00" });
      // …and it is now served back, so the phone keeps it.
      const get = await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } });
      expect(get.statusCode).toBe(200);
      expect(get.body).toContain("SUMMARY:Buy milk");
      // A rescan sees the same note (no duplicate).
      await rescan();
      expect(h.store.getAllLiveEvents("tasks").filter((e) => e.vault_path === "Buy milk.md")).toHaveLength(1);
    });

    it("serves a client-created reminder under exactly the UID the client chose", async () => {
      const uid = "AC0E74F6-7CB1-40B7-B3CC-19239C1F88A8";
      // As Apple sends it: the bare UID, no "@obsidian-caldav" suffix.
      const created = await h.app.inject({
        method: "PUT",
        url: todoUrl(uid),
        headers: { authorization: AUTH, "content-type": "text/calendar" },
        payload: todoBody(uid, ["SUMMARY:Cut hair", "STATUS:NEEDS-ACTION"]).replace(`UID:${uid}@obsidian-caldav`, `UID:${uid}`),
      });
      expect(created.statusCode).toBe(201);
      const body = (await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } })).body;
      // No "@obsidian-caldav" suffix: the phone matches its copy by UID.
      expect(body).toContain(`UID:${uid}\r\n`);
      // Notes served back hold the link, so a refetch fills them in.
      expect(body).toContain("DESCRIPTION:obsidian://open?vault=Rem&file=Cut%20hair.md");
      // …and a later edit from the same client updates it in place.
      const again = await h.app.inject({
        method: "PUT",
        url: todoUrl(uid),
        headers: { authorization: AUTH, "content-type": "text/calendar" },
        payload: todoBody(uid, ["SUMMARY:Cut hair", "DUE:20261020T100000", "STATUS:NEEDS-ACTION"]).replace(`UID:${uid}@obsidian-caldav`, `UID:${uid}`),
      });
      expect(again.statusCode).toBe(204);
      expect(h.store.getEventByUid(uid)!.date_value).toBe("2026-10-20T10:00:00");
    });

    it("keeps our own UID format for notes that came from Obsidian", async () => {
      const uid = uidOf("open.md");
      const body = (await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } })).body;
      expect(body).toContain(`UID:${uid}@obsidian-caldav`);
    });

    it("creates an undated note, blank date and all", async () => {
      const uid = "11111111-2222-3333-4444-555555555555";
      const res = await put(uid, ["SUMMARY:Think about it", "STATUS:NEEDS-ACTION"]);
      expect(res.statusCode).toBe(201);
      expect(readFileSync(join(h.vaults[0]!, "Think about it.md"), "utf8")).toMatch(/\ndue:\n---\n/);
      expect(h.store.getEventByUid(uid)!.date_value).toBeNull();
      expect((await h.app.inject({ method: "GET", url: todoUrl(uid), headers: { authorization: AUTH } })).statusCode).toBe(200);
    });

    it("never overwrites an existing note with the same title", async () => {
      const res = await put("22222222-2222-2222-2222-222222222222", ["SUMMARY:open", "STATUS:NEEDS-ACTION"]);
      expect(res.statusCode).toBe(201);
      expect(h.store.getEventByUid("22222222-2222-2222-2222-222222222222")!.vault_path).toBe("open (2).md");
      expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).toContain("2026-05-15T09:00:00");
    });

    it("still rejects an unknown UID in the event collection", async () => {
      const uid = "33333333-3333-3333-3333-333333333333";
      const res = await h.app.inject({
        method: "PUT",
        url: `/calendars/${USER}/tasks/${uid}.ics`,
        headers: { authorization: AUTH, "content-type": "text/calendar" },
        payload: todoBody(uid, ["SUMMARY:nope", "DUE:20261010T090000"]).replace(/VTODO/g, "VEVENT"),
      });
      expect(res.statusCode).toBe(404);
    });

    it("a deleted undated reminder stays hidden until it gets a date", async () => {
      const uid = uidOf("later.md");
      const del = await h.app.inject({ method: "DELETE", url: todoUrl(uid), headers: { authorization: AUTH } });
      expect(del.statusCode).toBe(204);
      await rescan();
      expect(h.store.getAllLiveEvents("tasks").some((e) => e.vault_path === "later.md")).toBe(false);
      // Give it a date in Obsidian → it comes back with the same UID.
      writeFileSync(join(h.vaults[0]!, "later.md"), `---\nStatus: Not started\ndue: 2026-12-01\n---\n`);
      await rescan();
      const back = h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === "later.md")!;
      expect(back.uid).toBe(uid);
      expect(back.date_value).toBe("2026-12-01");
    });

    it("an undated note that gets a date appears in Calendar", async () => {
      const uid = uidOf("later.md");
      writeFileSync(join(h.vaults[0]!, "later.md"), `---\nStatus: Not started\ndue: 2026-12-01\n---\n`);
      await rescan();
      expect(await listHrefs("tasks")).toContain(encodeURIComponent(uid));
    });
  });

  it("REPORT on the to-do collection returns VTODO calendar-data", async () => {
    const res = await h.app.inject({
      method: "REPORT",
      url: `/calendars/${USER}/tasks-reminders/`,
      headers: { authorization: AUTH, "content-type": "application/xml" },
      payload: `<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>`,
    });
    expect(res.statusCode).toBe(207);
    expect(res.body.match(/BEGIN:VTODO/g)).toHaveLength(4);
    expect(res.body).not.toContain("BEGIN:VEVENT");
  });
});

describe("CalDAV server (compact note links)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupWithReminders({ url_format: "compact" });
  });
  afterEach(async () => {
    await h.app.close();
    h.store.db.close();
  });

  const uidOf = (path: string) =>
    h.store.getAllLiveEvents("tasks").find((e) => e.vault_path === path)!.uid;
  const get = async (coll: string, uid: string) =>
    h.app.inject({
      method: "GET",
      url: `/calendars/${USER}/${coll}/${encodeURIComponent(uid)}.ics`,
      headers: { authorization: AUTH },
    });

  it("uses o:// links in events and in reminders", async () => {
    const uid = uidOf("open.md");
    expect((await get("tasks", uid)).body).toContain("URL:o://open\r\n");
    const todo = (await get("tasks-reminders", uid)).body;
    expect(todo).toContain("DESCRIPTION:o://open\r\n");
    expect(todo).toContain("URL;VALUE=URI:o://open\r\n");
    expect(todo).not.toContain("obsidian://");
  });

  it("a Notes field holding the first compact encoding is our link too", async () => {
    // "open.md" has no characters that changed, so make one that has.
    writeFileSync(join(h.vaults[0]!, "re-sort.md"), `---\ndue: 2026-06-01\nStatus: Not started\n---\n`);
    const scanned = await scanVault({
      vaultRoot: h.vaults[0]!,
      scanRoot: h.vaults[0]!,
      property: "due",
      statusProperty: "Status",
      includeUndated: true,
      logger,
    });
    reconcile(h.store, scanned, { vaultName: "Rem", calendarId: "tasks", urlFormat: "compact" }, logger);
    const uid = uidOf("re-sort.md");
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks-reminders/${encodeURIComponent(uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: [
        "BEGIN:VCALENDAR",
        "BEGIN:VTODO",
        `UID:${uid}@obsidian-caldav`,
        "SUMMARY:re-sort",
        "DUE;VALUE=DATE:20260601",
        "STATUS:NEEDS-ACTION",
        "DESCRIPTION:o://re-sort", // what the first compact encoding produced
        "END:VTODO",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "re-sort.md"), "utf8")).not.toContain("o://");
    // The served link now has the hyphen escaped, so the client must refetch.
    const served = (await get("tasks-reminders", uid)).body;
    expect(served).toContain("DESCRIPTION:o://re%2Dsort\r\n");
    expect(res.headers["etag"]).not.toBe((await get("tasks-reminders", uid)).headers["etag"]);
  });

  it("a Notes field still holding the old obsidian:// link is our link, not user text", async () => {
    const uid = uidOf("open.md");
    const res = await h.app.inject({
      method: "PUT",
      url: `/calendars/${USER}/tasks-reminders/${encodeURIComponent(uid)}.ics`,
      headers: { authorization: AUTH, "content-type": "text/calendar" },
      payload: [
        "BEGIN:VCALENDAR",
        "BEGIN:VTODO",
        `UID:${uid}@obsidian-caldav`,
        "SUMMARY:open",
        "DUE:20260515T090000",
        "STATUS:NEEDS-ACTION",
        "DESCRIPTION:obsidian://open?vault=Rem&file=open.md",
        "END:VTODO",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(res.statusCode).toBe(204);
    expect(readFileSync(join(h.vaults[0]!, "open.md"), "utf8")).not.toContain("obsidian://");
    // The client's copy has the old-format link, so it is told to refetch the new one.
    const served = await get("tasks-reminders", uid);
    expect(res.headers["etag"]).not.toBe(served.headers["etag"]);
  });
});
