# obsidian-caldav

A small CalDAV server that exposes Obsidian markdown files as calendar events,
with two-way sync. Each file's date lives in a frontmatter property; editing
the event in Apple Calendar (date or title) writes back to the file. No extra
frontmatter is added — the event ↔ file mapping is kept in a sidecar SQLite DB
outside the vault.

You can serve multiple calendars from one server. Each calendar is fully
self-describing — it points at its own vault, folder, and frontmatter
property, so you can mix calendars from different Obsidian vaults under one
CalDAV account (e.g. a `Personal` vault `Tasks` calendar and a `Work` vault
`Events` calendar).

## What it does

- Watches one or more folders in your vault for `.md` files with a configurable
  date property (`due:`, `scheduled:`, etc.).
- Serves them as CalDAV collections — one per configured calendar — that Apple
  Calendar can subscribe to.
- When you drag an event in the calendar → updates the date property in the
  file's frontmatter.
- When you rename an event title in the calendar → renames the `.md` file.
- When you delete an event in the calendar → clears the date property (the
  file itself is kept).
- Each event includes an `obsidian://` deep link so clicking opens the source
  note in Obsidian.

## Install

```bash
git clone <repo> obsidian-caldav
cd obsidian-caldav
npm install
npm run build
```

## Configure

```bash
mkdir -p ~/.config/obsidian-caldav
cp config.example.json ~/.config/obsidian-caldav/config.json
$EDITOR ~/.config/obsidian-caldav/config.json   # set vault path & a password
chmod 600 ~/.config/obsidian-caldav/config.json
```

The password lives inline in `server.password`. If you'd rather not commit it
to the same file, you can instead set `server.password_file` (a path to a file
containing the password) or the `OBSIDIAN_CALDAV_PASSWORD` env var, which take
precedence over each other in this order: env > inline > file.

### Defining calendars

`calendars` is an array — one entry per calendar you want to expose. Each:

| Field | Required | What it is |
|---|---|---|
| `id` | yes | URL-safe slug (`[a-z0-9][a-z0-9-]{0,63}`); used in the CalDAV URL `/calendars/<user>/<id>/` |
| `name` | yes | Display name shown in the calendar client |
| `vault_path` | yes | Absolute path to the Obsidian vault on disk |
| `vault_name` | yes | Vault name used in `obsidian://open?vault=...` deep links |
| `folder` | yes | Vault-relative folder to watch (relative to `vault_path`) |
| `property` | yes | Frontmatter key whose value is the event date |
| `color` | no | `#RRGGBB` calendar color shown in Apple Calendar |
| `description` | no | Per-calendar description shown by some clients |
| `status_property` | no | Frontmatter key whose value selects an icon to prepend to the event title |
| `status_icons` | no | Map of status value → icon string (e.g. `{ "Complete": "◉" }`). Values can repeat |
| `url_format` | no | How the link to each note looks: `default` (full `obsidian://open?vault=…&file=…`) or `compact` (`o://Notes/Domain-names`). See below |
| `reminders` | no | Also serve the notes as an Apple Reminders list. `{}` enables it with defaults; see below. Requires `status_property` |

If both `status_property` and `status_icons` are set, the server reads that
frontmatter key from each note and, if its value (case-insensitively, after
trim) matches a key in `status_icons`, prepends the matched icon to the
event's SUMMARY. The icon is separated from the filename by a hidden U+200B
marker, so renaming the event in Apple Calendar never pushes the icon into
the underlying `.md` filename — even after you change which icon a status
maps to.

### Note link format

Each event and reminder carries a link to its note. `url_format` picks the
shape:

| `url_format` | `Notes/Domain names.md` becomes |
|---|---|
| `default` | `obsidian://open?vault=Personal&file=Notes%2FDomain%20names.md` |
| `compact` | `o://Notes/Domain-names` |

`compact` is for the Short Links app, which expands `o://<path>` to the note
in your vault. The link has no vault name and no `.md`. Each path segment is
encoded so the app reads it back unchanged (it turns `-` into a space, then
percent-decodes):

- a space becomes `-`, and a literal hyphen becomes `%2D`;
- emoji and other non-ASCII text stay as written (`o://Projects/🚀-Launch-plan`),
  except invisible or look-alike characters (non-ASCII whitespace, C1 controls,
  bidi overrides), which are percent-encoded;
- `A–Z a–z 0–9 . _ ~ ! $ & ' * + , ; = : @` stay; every other ASCII character,
  including `% ? # / ( )`, is percent-encoded.

The iCalendar `URL` property has to be a strict URI, so there the non-ASCII
text is percent-encoded too; the Notes field keeps the readable form. Changing
the format refreshes every existing event and reminder on the next start, and a
Notes field still holding a link in an older format is recognised as ours.

### Apple Reminders

Add `"reminders": {}` to a calendar and the server exposes a second collection,
`<id>-reminders`, holding the same notes as `VTODO` to-dos. Apple Calendar shows
the event collection and Apple Reminders shows the to-do list, from the same
CalDAV account.

```json
"reminders": {
  "name": "Personal Tasks",
  "needs_action": "Not started",
  "in_process": "In progress",
  "completed": "Complete"
}
```

All fields are optional; the values above are the defaults. The three status
values are matched (case-insensitively) against `status_property` to give each
to-do its state, and are what get written back:

| In Reminders | Written to the note |
|---|---|
| Tick a reminder | `status_property` = `completed` |
| Untick it | `status_property` = `needs_action` |
| Change its due date | the calendar's date `property` |
| Rename it | the `.md` file is renamed |
| Delete it | the date `property` is cleared (file kept) |

**Notes with no date** are served to Reminders too, as to-dos with no due date;
they never appear in Calendar (an event needs a date). Deleting such a reminder
hides it until the note gets a date.

**Adding a reminder in the app creates a note** in the calendar's folder: the
title becomes the filename (never overwriting; a clash becomes `Title (2)`),
the due date goes in the date property, the status in `status_property`, and
the Notes text becomes the note body. Text typed into an existing reminder's
Notes later is appended to the end of its note body, and the reminder is
refetched so its Notes show only the Obsidian link again. Use `create_frontmatter` to shape the
frontmatter, in order, with `{{today}}`, `{{title}}`, `{{status}}` and
`{{date}}` (the due date, or empty):

```json
"reminders": {
  "create_frontmatter": {
    "Created": "{{today}}",
    "Task status": "{{status}}",
    "Reminder": "{{date}}"
  }
}
```

`status_property` and the date property are appended if you leave them out.
Afterwards the reminder's Notes show the Obsidian link, not the text you
typed; that text is now in the note. Clearing a reminder's due date in the app
is ignored. Reminders can't create new lists.

Calendar `id`s must be unique across the whole config. Within a single vault,
calendar folders must be disjoint (no duplicates, no prefix overlap). Two
calendars in *different* vaults can have the same `folder` string — they
point at different files.

### Serving behind a reverse proxy at a path prefix

Set `server.base_path` if you're putting the server behind a reverse proxy
that mounts the app at a path prefix. The server emits all hrefs in
PROPFIND/REPORT responses with the prefix included so calendar clients walk
back through the proxy correctly.

```json
"server": {
  "base_path": "/obsidian-caldav",
  ...
}
```

Then in Apple Calendar, Server Path = `/obsidian-caldav/`. Leave `base_path`
unset (or `""`) when serving at the root.

Incoming requests are matched leniently — both `/<base_path>/principals/...`
and `/principals/...` route the same way. This means the server works with
proxies that preserve the prefix *and* with proxies that strip it before
forwarding (e.g. Tailscale Serve's default behavior).

Then run it:

```bash
npm start
# or run the compiled build once, without watching (run `npm run build` first)
npm run start:built
```

`npm start` runs from source and restarts automatically when any source file
or `config.json` changes.

## Add the calendar in Apple Calendar

**On macOS:** *Calendar → Settings → Accounts → +* → Add CalDAV Account →
Account Type: Manual.

- Server Address: `localhost` (or your Tailscale machine name, e.g.
  `mac.tailnet.ts.net`)
- Server Path: `/`
- Port: `3036`
- Username/Password: as configured

One calendar appears for each entry in your `calendars` config (named via the
`name` field).

**On iOS over Tailscale:** *Settings → Calendar → Accounts → Add Account →
Other → Add CalDAV Account*. Use the Tailscale hostname for the server.

If the calendar doesn't appear, watch the server logs (`LOG_LEVEL=debug npm
start`) — Apple Calendar's discovery is finicky and the response payload may
need tweaks for your client version.

## How it stays in sync

| Trigger | What happens |
|---|---|
| New file appears with date property | Event inserted, new UID generated, calendar refreshes |
| Date property edited in Obsidian | Existing event updated, same UID |
| File renamed in Obsidian (date unchanged) | Path updated in DB, UID kept — calendar sees no change |
| File deleted in Obsidian | Event tombstoned, calendar issues DELETE on next poll |
| Event dragged in calendar | The calendar's configured property is rewritten via `gray-matter` (preserves rest of frontmatter) |
| Event title edited in calendar | `.md` file renamed (sanitized for filesystem) |
| Event deleted in calendar | The calendar's configured property is removed; file itself kept |

A pending-write table in SQLite suppresses the watcher's echo when the server
writes to the vault — so calendar edits don't cause a redundant rescan.

The DB lives at `<state_dir>/state.db`. By default that's `./state/state.db`,
resolved relative to the working directory the server is launched from.
Override with `state_dir` in your config if you want it elsewhere.

## Limitations

- **No wiki-link rewriting on rename.** If you rename an event title, the
  `.md` file is renamed but `[[other-note → renamed-note]]` links elsewhere
  in your vault are not updated. Use Obsidian's built-in rename inside Obsidian
  if link maintenance matters for that file.
- **No recurring events** — one frontmatter date per file.
- **VTODO only via `reminders`** — to-dos mirror the notes in the calendar's folder (dated or not) and new ones can be added from the app; there is no separate to-do storage.
- **Single user** — no multi-tenant support (one user can have any number of calendars).
- **Disjoint folders within a vault** — within one vault, calendars must watch non-overlapping subtrees. Across vaults, anything goes.
- **Floating local time** — timed events are stored as wall-clock local time
  with no timezone. Fine if you don't travel between zones; lossy if you do.
- **Apple Calendar / Fantastical / Thunderbird tested.** Google Calendar
  cannot subscribe to CalDAV — it would need a separate ICS-only path.

## Project layout

```
src/
  index.ts          # CLI entry; wires watcher + writer + server
  config.ts         # JSON config loader (zod)
  db.ts             # better-sqlite3 store
  logger.ts         # pino setup
  vault/
    scanner.ts      # walk folder + parse frontmatter
    watcher.ts      # chokidar with loop suppression
    writer.ts       # gray-matter round-trip + atomic rename
  caldav/
    server.ts       # fastify with PROPFIND/REPORT support
    handlers.ts     # OPTIONS / PROPFIND / REPORT / GET
    put.ts          # date / title write-back
    delete.ts       # clear date property
    ics.ts          # render & parse VEVENT
    xml.ts          # tiny DAV XML helpers
  sync/
    reconciler.ts   # diff scan vs DB, emit & apply actions
test/               # vitest suites
```

## Tests

```bash
npm test
```
