import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import matter from "gray-matter";
import type { Store } from "../db.js";
import type { Logger } from "../logger.js";

export interface WriterOptions {
  store: Store;
  logger: Logger;
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function sanitizeFilename(name: string): string {
  // POSIX-safe; also strip Windows-illegal characters in case the user uses
  // iCloud-synced vaults that travel between machines.
  return name
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/**
 * Update or remove a frontmatter property on a file. Round-trips the rest of
 * the YAML and the body via gray-matter. Records the post-write absolute path
 * so the watcher can suppress its own echo.
 */
export class VaultWriter {
  constructor(private readonly opts: WriterOptions) {}

  /** Set property to `value` (or unset if value === null). Returns true if file changed. */
  async setDateProperty(
    vaultRoot: string,
    vaultPath: string,
    property: string,
    value: string | null,
  ): Promise<boolean> {
    const absPath = join(vaultRoot, vaultPath);
    const original = await readFile(absPath, "utf8");
    const parsed = matter(original);
    const data = { ...(parsed.data as Record<string, unknown>) };

    if (value === null) {
      if (!(property in data)) return false;
      delete data[property];
    } else {
      if (data[property] === value) return false;
      data[property] = value;
    }

    const next = matter.stringify(parsed.content, data);
    if (next === original) return false;

    await writeFile(absPath, next, "utf8");
    const st = await stat(absPath);
    this.opts.store.recordPendingWrite(absPath, st.mtimeMs);
    this.opts.logger.info(
      { vaultPath, property, value },
      "wrote frontmatter property",
    );
    return true;
  }

  /**
   * Append text to the end of a note's body, as a new paragraph. Raw append, so
   * the frontmatter is left exactly as it is. A no-op (returns false) if the
   * note already ends with that text, so a repeated PUT can't duplicate it.
   */
  async appendToBody(vaultRoot: string, vaultPath: string, text: string): Promise<boolean> {
    const add = text.trim();
    if (!add) return false;
    const absPath = join(vaultRoot, vaultPath);
    const original = await readFile(absPath, "utf8");
    if (original.trimEnd().endsWith(add)) return false;
    const sep = original.endsWith("\n\n") ? "" : original.endsWith("\n") ? "\n" : "\n\n";
    await writeFile(absPath, `${original}${sep}${add}\n`, "utf8");
    const st = await stat(absPath);
    this.opts.store.recordPendingWrite(absPath, st.mtimeMs);
    this.opts.logger.info({ vaultPath }, "appended reminder notes to note body");
    return true;
  }

  /**
   * Create a new note from a reminder added in a client. The frontmatter is
   * written in the order given; values are plain unless they need quoting, and
   * dates are left unquoted so Obsidian reads them as date properties. Never
   * overwrites: a taken name gets " (2)", " (3)", ….
   */
  async createNote(opts: {
    vaultRoot: string;
    folderAbs: string;
    title: string;
    frontmatter: Record<string, string>;
    body: string;
  }): Promise<{ vaultPath: string; fileId: string }> {
    const base = sanitizeFilename(opts.title) || "Untitled";
    const yaml = (v: string): string =>
      v === ""
        ? ""
        : /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2})?$/.test(v) || /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(v)
          ? ` ${v}`
          : ` ${JSON.stringify(v)}`;
    const fm = Object.entries(opts.frontmatter).map(([k, v]) => `${k}:${yaml(v)}`);
    const text = ["---", ...fm, "---", ""].join("\n") + (opts.body.trim() ? `\n${opts.body.trim()}\n` : "");

    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base} (${n})`;
      const absPath = join(opts.folderAbs, `${name}.md`);
      try {
        await writeFile(absPath, text, { encoding: "utf8", flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
      const st = await stat(absPath);
      this.opts.store.recordPendingWrite(absPath, st.mtimeMs);
      const vaultPath = toPosix(relative(opts.vaultRoot, absPath));
      this.opts.logger.info({ vaultPath }, "created note from reminder");
      return { vaultPath, fileId: `${st.dev}:${st.ino}` };
    }
  }

  /**
   * Rename file to match a new title (basename without extension). Returns the
   * new vault-relative path, or null if no rename was needed.
   *
   * Throws if the target path already exists, to avoid silent overwrites.
   */
  async renameToTitle(
    vaultRoot: string,
    vaultPath: string,
    newTitle: string,
  ): Promise<string | null> {
    const sanitized = sanitizeFilename(newTitle);
    if (!sanitized) return null;
    const absOld = join(vaultRoot, vaultPath);
    const dir = dirname(absOld);
    const absNew = join(dir, `${sanitized}.md`);
    if (absOld === absNew) return null;

    // Refuse overwrites
    try {
      await stat(absNew);
      this.opts.logger.warn(
        { from: vaultPath, to: relative(vaultRoot, absNew) },
        "rename target exists, skipping",
      );
      return null;
    } catch {
      // ENOENT — good
    }

    await rename(absOld, absNew);
    const newRel = toPosix(relative(vaultRoot, absNew));
    const st = await stat(absNew);
    this.opts.store.recordPendingWrite(absNew, st.mtimeMs);
    // Also record the old absolute path so the watcher's "deleted" event is suppressed.
    this.opts.store.recordPendingWrite(absOld, 0);
    this.opts.logger.info({ from: vaultPath, to: newRel }, "renamed file");
    return newRel;
  }
}
