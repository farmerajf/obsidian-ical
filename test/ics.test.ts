import { describe, expect, it } from "vitest";
import { allNoteUrls, compactUrl, noteUrl, parseEvent, renderEvent, renderTodo, obsidianUrl } from "../src/caldav/ics.js";
import type { EventRow } from "../src/db.js";

function row(over: Partial<EventRow> = {}): EventRow {
  return {
    uid: "01900000-0000-7000-8000-000000000001",
    vault_path: "Tasks/Ship feature.md",
    date_value: "2026-05-15",
    etag: '"abc"',
    tombstoned: 0,
    updated_at: 0,
    ...over,
  };
}

describe("compactUrl", () => {
  it("drops .md, turns spaces into hyphens, keeps folders", () => {
    expect(compactUrl("Notes/Domain names.md")).toBe("o://Notes/Domain-names");
    expect(compactUrl("Base Items/Tasks/Pay rent.md")).toBe("o://Base-Items/Tasks/Pay-rent");
  });

  // The Short Links app's published test vectors.
  it.each([
    ["Notes/Domain names", "o://Notes/Domain-names"],
    ["Projects/🚀 Launch plan", "o://Projects/🚀-Launch-plan"],
    ["Notes/👩‍💻 Dev log", "o://Notes/👩‍💻-Dev-log"],
    ["Café list", "o://Café-list"],
    ["Projects/Short-links", "o://Projects/Short%2Dlinks"],
    ["Notes/Q&A (draft)", "o://Notes/Q&A-%28draft%29"],
    ["100% done?", "o://100%25-done%3F"],
  ])("encodes %s as %s", (note, link) => {
    expect(compactUrl(`${note}.md`)).toBe(link);
    expect(compactUrl(note)).toBe(link); // .md is optional
  });

  it("keeps casing, and encodes #, /, and invisible or confusable characters", () => {
    expect(compactUrl("Notes/MixedCase.md")).toBe("o://Notes/MixedCase");
    expect(compactUrl("Notes/C#.md")).toBe("o://Notes/C%23");
    expect(compactUrl("a\u00A0b.md")).toBe("o://a%C2%A0b"); // non-breaking space
    expect(compactUrl("a\u202Eb.md")).toBe("o://a%E2%80%AEb"); // bidi override
    expect(compactUrl("a\u0085b.md")).toBe("o://a%C2%85b"); // C1 control
  });

  it("asciiOnly percent-encodes all non-ASCII, for the strict-URI URL property", () => {
    expect(compactUrl("Projects/🚀 Launch plan.md", true)).toBe("o://Projects/%F0%9F%9A%80-Launch-plan");
    expect(compactUrl("Café list.md", true)).toBe("o://Caf%C3%A9-list");
  });

  it("recognises every form we have served as ours", () => {
    const forms = allNoteUrls("Personal", "Tasks/Cut hair 💇.md");
    expect(forms).toContain("o://Tasks/Cut-hair-💇");
    expect(forms).toContain("o://Tasks/Cut-hair-%F0%9F%92%87"); // ASCII form, and the first encoding we shipped
    expect(forms).toContain("obsidian://open?vault=Personal&file=Tasks%2FCut%20hair%20%F0%9F%92%87.md");
  });

  it("noteUrl picks the format; allNoteUrls lists both", () => {
    expect(noteUrl("Personal", "Notes/Domain names.md", "compact")).toBe("o://Notes/Domain-names");
    expect(noteUrl("Personal", "Notes/Domain names.md")).toBe(
      "obsidian://open?vault=Personal&file=Notes%2FDomain%20names.md",
    );
    expect(allNoteUrls("Personal", "Notes/Domain names.md")).toHaveLength(2);
  });

  it("is used for the URL of a rendered event", () => {
    const ics = renderEvent(row(), "Personal", undefined, "compact");
    expect(ics).toContain("URL:o://Tasks/Ship-feature\r\n");
  });

  it("keeps emoji readable in Notes but encodes them in the strict URL property", () => {
    const r = row({ vault_path: "Tasks/🚀 Launch plan.md", date_value: "2026-05-15", status_value: null });
    expect(renderEvent(r, "Personal", undefined, "compact")).toContain("URL:o://Tasks/%F0%9F%9A%80-Launch-plan\r\n");
    const todo = renderTodo(r, "Personal", { needs_action: "n", in_process: "i", completed: "c", create_frontmatter: {} }, "compact");
    expect(todo).toContain("DESCRIPTION:o://Tasks/🚀-Launch-plan\r\n");
    expect(todo).toContain("URL;VALUE=URI:o://Tasks/%F0%9F%9A%80-Launch-plan\r\n");
  });
});

describe("event duration", () => {
  it("renders a stored duration as DTEND", () => {
    const ics = renderEvent(
      row({ date_value: "2026-05-16T14:30:00", duration_min: 135 }),
      "Personal",
    );
    expect(ics).toContain("DTEND:20260516T164500");
  });

  it("parses DTEND − DTSTART into minutes for timed events", () => {
    const body = [
      "BEGIN:VEVENT",
      "UID:x@obsidian-caldav",
      "DTSTART:20260516T143000",
      "DTEND:20260516T164500",
      "END:VEVENT",
    ].join("\r\n");
    expect(parseEvent(body).durationMin).toBe(135);
  });

  it("returns null duration for all-day events and missing DTEND", () => {
    expect(
      parseEvent(
        "BEGIN:VEVENT\r\nUID:x\r\nDTSTART;VALUE=DATE:20260516\r\nDTEND;VALUE=DATE:20260518\r\nEND:VEVENT",
      ).durationMin,
    ).toBeNull();
    expect(
      parseEvent("BEGIN:VEVENT\r\nUID:x\r\nDTSTART:20260516T143000\r\nEND:VEVENT").durationMin,
    ).toBeNull();
  });
});

describe("renderEvent", () => {
  it("renders an all-day VEVENT with DTEND = next day", () => {
    const ics = renderEvent(row(), "Personal");
    expect(ics).toContain("BEGIN:VEVENT");
    expect(ics).toContain("UID:01900000-0000-7000-8000-000000000001@obsidian-caldav");
    expect(ics).toContain("SUMMARY:Ship feature");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260515");
    expect(ics).toContain("DTEND;VALUE=DATE:20260516");
    expect(ics).toContain(`URL:${obsidianUrl("Personal", "Tasks/Ship feature.md")}`);
  });

  it("renders a timed VEVENT with DTEND = +1 hour", () => {
    const ics = renderEvent(
      row({ date_value: "2026-05-16T14:30:00" }),
      "Personal",
    );
    expect(ics).toContain("DTSTART:20260516T143000");
    expect(ics).toContain("DTEND:20260516T153000");
  });

  it("is deterministic so ETag is stable", () => {
    const a = renderEvent(row(), "Personal");
    const b = renderEvent(row(), "Personal");
    expect(a).toEqual(b);
  });
});

describe("parseEvent", () => {
  it("round-trips render → parse", () => {
    const r = row();
    const ics = renderEvent(r, "Personal");
    const parsed = parseEvent(ics);
    expect(parsed.uid).toBe(r.uid);
    expect(parsed.summary).toBe("Ship feature");
    expect(parsed.dateValue).toBe("2026-05-15");
  });

  it("round-trips timed events", () => {
    const r = row({ date_value: "2026-05-16T14:30:00" });
    const parsed = parseEvent(renderEvent(r, "Personal"));
    expect(parsed.dateValue).toBe("2026-05-16T14:30:00");
  });

  it("handles line folding (RFC 5545 §3.1)", () => {
    const folded = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:abc",
      "SUMMARY:This is a really long summary that has been folded acro",
      " ss two lines for fun",
      "DTSTART;VALUE=DATE:20260601",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const parsed = parseEvent(folded);
    expect(parsed.summary).toBe(
      "This is a really long summary that has been folded across two lines for fun",
    );
    expect(parsed.dateValue).toBe("2026-06-01");
  });

  it("escapes commas, semicolons, and newlines in SUMMARY", () => {
    const r = row({ vault_path: "Tasks/foo, bar; baz.md" });
    const ics = renderEvent(r, "Personal");
    expect(ics).toMatch(/SUMMARY:foo\\, bar\\; baz/);
    const parsed = parseEvent(ics);
    expect(parsed.summary).toBe("foo, bar; baz");
  });
});
