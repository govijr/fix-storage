import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { byOs, IS_LINUX, IS_MAC, IS_WINDOWS, TRASH } from "./platform";
import { forgetTrashInfo } from "./trash";
import { forgetRecord } from "./windows";

/**
 * What fix-storage has done, kept between runs:
 *
 * - receipts: one line per removal, with where each piece was and where it
 *   went in the Trash, so `u` (or `fix-storage --undo`) can put it back while
 *   it is still in the Trash.
 * - the activity log: one tab-separated line per scan, removal, undo and
 *   failure, so "it deleted X" can be checked afterwards.
 */

export interface Moved {
  /** Where it was. */
  from: string;
  /** Where it went in the Trash; null when it was deleted for good, or the Trash did not say. */
  to: string | null;
  size: number;
  dir?: boolean;
}

export interface Receipt {
  id: string;
  /** Milliseconds since epoch. */
  at: number;
  /** "moved" to the Trash, or "deleted" for good. */
  kind: "moved" | "deleted";
  /** Short name for messages, e.g. "Figma.app and 6 leftovers". */
  title: string;
  items: Moved[];
}

export interface Paths {
  receipts: string;
  log: string;
}

/** Where the receipts and the log live: macOS's Application Support and Logs, $XDG_STATE_HOME, or %LOCALAPPDATA%. */
export function journalPaths(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): Paths {
  return byOs({
    mac: () => ({
      receipts: join(home, "Library", "Application Support", "fix-storage", "receipts.jsonl"),
      log: join(home, "Library", "Logs", "fix-storage", "activity.log"),
    }),
    linux: () => {
      const state = env.XDG_STATE_HOME && env.XDG_STATE_HOME.startsWith("/") ? env.XDG_STATE_HOME : join(home, ".local", "state");
      return { receipts: join(state, "fix-storage", "receipts.jsonl"), log: join(state, "fix-storage", "activity.log") };
    },
    windows: () => {
      const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
      return { receipts: join(local, "fix-storage", "receipts.jsonl"), log: join(local, "fix-storage", "activity.log") };
    },
  })();
}

/** Receipts older than this are dropped: whatever they point at has long left the Trash. */
const KEEP_DAYS = 90;
const KEEP_COUNT = 500;
/** The log rotates to activity.1.log past this size. */
const LOG_LIMIT = 1 << 20;

export class Journal {
  constructor(readonly paths: Paths = journalPaths()) {}

  /** Appends one line to the activity log. Never throws: logging must not stop a removal. */
  async log(kind: string, ...details: string[]): Promise<void> {
    const clean = (text: string) => text.replace(/[\t\n\r]/g, " ");
    const line = [new Date().toISOString(), kind, ...details.map(clean)].join("\t") + "\n";
    try {
      await fsp.mkdir(dirname(this.paths.log), { recursive: true, mode: 0o700 });
      try {
        if ((await fsp.stat(this.paths.log)).size > LOG_LIMIT) await fsp.rename(this.paths.log, this.paths.log.replace(/\.log$/, ".1.log"));
      } catch {
        // no log yet
      }
      await fsp.appendFile(this.paths.log, line, { mode: 0o600 });
    } catch {
      // A log that cannot be written is not worth failing over.
    }
  }

  /** Every receipt still kept, oldest first. */
  async receipts(): Promise<Receipt[]> {
    let text: string;
    try {
      text = await fsp.readFile(this.paths.receipts, "utf8");
    } catch {
      return [];
    }
    const list: Receipt[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as Receipt;
        if (value && typeof value.id === "string" && Array.isArray(value.items)) list.push(value);
      } catch {
        // a torn line from a crash: skip it
      }
    }
    return list;
  }

  private async write(list: Receipt[]): Promise<void> {
    const cutoff = Date.now() - KEEP_DAYS * 864e5;
    const kept = list.filter((r) => r.at >= cutoff).slice(-KEEP_COUNT);
    await fsp.mkdir(dirname(this.paths.receipts), { recursive: true, mode: 0o700 });
    const temp = `${this.paths.receipts}.${process.pid}.tmp`;
    await fsp.writeFile(temp, kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""), { mode: 0o600 });
    await fsp.rename(temp, this.paths.receipts);
  }

  /** Records a removal and logs each piece of it. */
  async record(kind: Receipt["kind"], title: string, items: Moved[]): Promise<Receipt> {
    const receipt: Receipt = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, at: Date.now(), kind, title, items };
    for (const item of items) await this.log(kind, item.from, item.to ?? "", String(item.size));
    try {
      await this.write([...(await this.receipts()), receipt]);
    } catch (error) {
      await this.log("failed", "could not save receipt", error instanceof Error ? error.message : String(error));
    }
    return receipt;
  }

  /** The newest removal that can still be put back, or null. */
  async lastUndoable(): Promise<Receipt | null> {
    const list = await this.receipts();
    for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === "moved" && list[i].items.some((m) => m.to)) return list[i];
    return null;
  }

  /**
   * Puts the newest removal back where it was. Pieces no longer in the Trash,
   * or whose old place is taken again, are left alone and reported.
   */
  async undo(): Promise<UndoResult | null> {
    const receipt = await this.lastUndoable();
    if (!receipt) return null;
    const result: UndoResult = { receipt, restored: [], missing: [], failed: [] };
    // Last moved first, so a folder comes back before anything that went inside it.
    for (const item of [...receipt.items].reverse()) {
      if (!item.to) continue;
      const outcome = await restore(item);
      if (outcome === "ok") result.restored.push(item);
      else if (outcome === "gone") result.missing.push(item);
      else result.failed.push({ item, reason: outcome });
    }
    for (const item of result.restored) await this.log("restored", item.to ?? "", item.from, String(item.size));
    for (const item of result.missing) await this.log("not restored", item.from, `no longer in the ${TRASH.toLowerCase()}`);
    for (const { item, reason } of result.failed) await this.log("not restored", item.from, reason);
    // Keep the receipt only for pieces that could still come back later.
    const left = result.failed.map((f) => f.item);
    const list = (await this.receipts()).filter((r) => r.id !== receipt.id);
    if (left.length > 0) list.push({ ...receipt, items: left });
    await this.write(list);
    return result;
  }
}

export interface UndoResult {
  receipt: Receipt;
  restored: Moved[];
  /** Emptied from the Trash since, or moved out by hand. */
  missing: Moved[];
  failed: Array<{ item: Moved; reason: string }>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await fsp.lstat(path);
    return true;
  } catch (error) {
    // Permission errors mean something may be there: treat it as present.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Moves one piece from the Trash back to where it was. Returns "ok", "gone" or why it could not. */
export async function restore(item: Moved): Promise<string> {
  if (!item.to) return "gone";
  try {
    await fsp.lstat(item.to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "gone";
    if (!(IS_MAC && (code === "EPERM" || code === "EACCES"))) return (error as Error).message;
  }
  if (await exists(item.from)) return "something else is there now";
  await fsp.mkdir(dirname(item.from), { recursive: true });
  try {
    await fsp.rename(item.to, item.from);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Without Full Disk Access a terminal may not touch ~/.Trash; Finder can.
    if (IS_MAC && (code === "EPERM" || code === "EACCES")) {
      try {
        await finderMove(item.to, item.from);
      } catch (finderError) {
        return finderError instanceof Error ? finderError.message.split("\n")[0] : String(finderError);
      }
      return "ok";
    }
    if (code === "ENOENT") return "gone";
    return (error as Error).message;
  }
  if (IS_LINUX) await forgetTrashInfo(item.to);
  if (IS_WINDOWS) await forgetRecord(item.to);
  return "ok";
}

/** Asks Finder to move a Trash item back into a folder, then renames it if the Trash had renamed it. */
function finderMove(from: string, to: string): Promise<void> {
  const script = [
    "on run argv",
    'tell application "Finder"',
    "set moved to move (POSIX file (item 1 of argv) as alias) to (POSIX file (item 2 of argv) as alias)",
    "if name of moved is not (item 3 of argv) then set name of moved to (item 3 of argv)",
    "end tell",
    "end run",
  ];
  const args = script.flatMap((line) => ["-e", line]);
  return new Promise((done, fail) => {
    execFile("osascript", [...args, from, dirname(to), basename(to)], (error, _out, stderr) => {
      if (error) fail(new Error(stderr.trim() || error.message));
      else done();
    });
  });
}
