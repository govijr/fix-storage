import { afterEach, beforeEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { belongsTo, lastActivity, leftoverPaths, type Bundle } from "../src/core/apps";
import { pickAppUsage, trashDestination } from "../src/core/browse";
import { classify } from "../src/core/classify";
import { Journal } from "../src/core/journal";

const DAY = 864e5;
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "fix-storage-undo-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const journalIn = (dir: string) => new Journal({ receipts: join(dir, "state", "receipts.jsonl"), log: join(dir, "logs", "activity.log") });

// ---- undo -------------------------------------------------------------------

test("undo moves every piece of the last removal back and forgets the receipt", async () => {
  const journal = journalIn(root);
  const trash = join(root, "Trash");
  await fs.mkdir(trash);
  await fs.mkdir(join(root, "home", "Library", "Caches"), { recursive: true });
  // As if the app and one leftover had been moved to the Trash, the second renamed there.
  await fs.mkdir(join(trash, "Thing.app"));
  await fs.writeFile(join(trash, "com.acme.thing 10-11-12-345"), "cache");
  await journal.record("moved", "Thing.app and 1 leftover", [
    { from: join(root, "home", "Applications", "Thing.app"), to: join(trash, "Thing.app"), size: 10, dir: true },
    { from: join(root, "home", "Library", "Caches", "com.acme.thing"), to: join(trash, "com.acme.thing 10-11-12-345"), size: 5 },
  ]);

  const result = await journal.undo();
  expect(result?.restored.length).toBe(2);
  expect(await fs.readFile(join(root, "home", "Library", "Caches", "com.acme.thing"), "utf8")).toBe("cache");
  expect((await fs.stat(join(root, "home", "Applications", "Thing.app"))).isDirectory()).toBe(true);
  expect(await journal.lastUndoable()).toBeNull();

  const log = await fs.readFile(journal.paths.log, "utf8");
  expect(log.split("\n").filter((l) => l.includes("\trestored\t")).length).toBe(2);
});

test("undo leaves alone what was emptied from the Trash and what took its old place", async () => {
  const journal = journalIn(root);
  await fs.writeFile(join(root, "in-trash"), "x");
  await fs.writeFile(join(root, "taken"), "new file");
  await fs.writeFile(join(root, "in-trash-2"), "old file");
  await journal.record("moved", "three things", [
    { from: join(root, "back"), to: join(root, "in-trash"), size: 1 },
    { from: join(root, "emptied"), to: join(root, "not-there-any-more"), size: 1 },
    { from: join(root, "taken"), to: join(root, "in-trash-2"), size: 1 },
  ]);

  const result = await journal.undo();
  expect(result?.restored.map((m) => m.from)).toEqual([join(root, "back")]);
  expect(result?.missing.map((m) => m.from)).toEqual([join(root, "emptied")]);
  expect(result?.failed.map((f) => f.reason)).toEqual(["something else is there now"]);
  // The new file is untouched, and the one that could still come back stays on record.
  expect(await fs.readFile(join(root, "taken"), "utf8")).toBe("new file");
  expect((await journal.lastUndoable())?.items.map((m) => m.from)).toEqual([join(root, "taken")]);
});

test("things deleted for good are logged but never offered for undo", async () => {
  const journal = journalIn(root);
  await journal.record("deleted", "Caches cleared", [{ from: "/x/cache", to: null, size: 3 }]);
  expect(await journal.lastUndoable()).toBeNull();
  expect(await journal.undo()).toBeNull();
  expect(await fs.readFile(journal.paths.log, "utf8")).toContain("\tdeleted\t/x/cache");
});

test("a torn receipt line does not hide the others", async () => {
  const journal = journalIn(root);
  await journal.record("moved", "a", [{ from: "/a", to: "/t/a", size: 1 }]);
  await fs.appendFile(journal.paths.receipts, '{"id":"half');
  expect((await journal.receipts()).map((r) => r.title)).toEqual(["a"]);
});

test("reads where trash -v put an item, renamed or not", () => {
  expect(trashDestination('# Moved "/tmp/a b.txt" to "/Users/me/.Trash/a b.txt"\n')).toBe("/Users/me/.Trash/a b.txt");
  expect(trashDestination('# Moved "/tmp/a.txt" to "/Users/me/.Trash/a.txt 00-02-06-167.txt"')).toBe("/Users/me/.Trash/a.txt 00-02-06-167.txt");
  expect(trashDestination("")).toBeNull();
});

// ---- leftovers ----------------------------------------------------------------

const app: Bundle = { path: "/Applications/Thing.app", id: "com.acme.thing", name: "Thing" };

test("leftovers match the identifier exactly, or extend it at a dot", () => {
  expect(belongsTo("com.acme.thing", "Containers", app, [app])).toBe(true);
  expect(belongsTo("com.acme.thing.plist", "Preferences", app, [app])).toBe(true);
  expect(belongsTo("com.acme.thing.savedState", "Saved Application State", app, [app])).toBe(true);
  expect(belongsTo("com.acme.thing.helper", "Caches", app, [app])).toBe(true);
  expect(belongsTo("group.com.acme.thing", "Group Containers", app, [app])).toBe(true);
  expect(belongsTo("ABCDE12345.com.acme.thing", "Group Containers", app, [app])).toBe(true);
  // Never on part of a name.
  expect(belongsTo("com.acme.thingamajig", "Caches", app, [app])).toBe(false);
  expect(belongsTo("com.acme", "Caches", app, [app])).toBe(false);
  expect(belongsTo("Thing Pro", "Application Support", app, [app])).toBe(false);
});

test("an app's plain name counts only in the folders apps name after themselves", () => {
  expect(belongsTo("Thing", "Application Support", app, [app])).toBe(true);
  expect(belongsTo("Thing", "Containers", app, [app])).toBe(false);
});

test("anything another installed app could own is left alone", () => {
  const helper: Bundle = { path: "/Applications/Thing Helper.app", id: "com.acme.thing.helper", name: "Thing Helper" };
  const copy: Bundle = { path: "/Users/me/Applications/Thing.app", id: "com.acme.thing", name: "Thing" };
  const namesake: Bundle = { path: "/Applications/Other.app", id: "org.other.thing", name: "Thing" };
  expect(belongsTo("com.acme.thing.helper", "Caches", app, [app, helper])).toBe(false);
  expect(belongsTo("com.acme.thing", "Caches", app, [app, helper])).toBe(true);
  expect(belongsTo("com.acme.thing", "Caches", app, [app, copy])).toBe(false);
  expect(belongsTo("Thing", "Application Support", app, [app, namesake])).toBe(false);
});

test("Apple's own apps never have leftovers", () => {
  const notes: Bundle = { path: "/System/Applications/Notes.app", id: "com.apple.Notes", name: "Notes" };
  expect(belongsTo("com.apple.Notes", "Containers", notes, [notes])).toBe(false);
});

test("finds leftovers on disk and dates the app's last activity from them", async () => {
  const home = join(root, "home");
  const appPath = join(root, "Thing.app");
  await fs.mkdir(join(appPath, "Contents"), { recursive: true });
  await fs.writeFile(
    join(appPath, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.acme.thing</string><key>CFBundleName</key><string>Thing</string></dict></plist>`,
  );
  const lib = (...parts: string[]) => join(home, "Library", ...parts);
  await fs.mkdir(lib("Caches", "com.acme.thing"), { recursive: true });
  await fs.mkdir(lib("Application Support", "Thing"), { recursive: true });
  await fs.mkdir(lib("Preferences"), { recursive: true });
  await fs.writeFile(lib("Preferences", "com.acme.thing.plist"), "");
  await fs.writeFile(lib("Preferences", "com.acme.thingamajig.plist"), "");
  await fs.writeFile(lib("Caches", "com.acme.thing", "recent"), "");
  const recent = new Date(Date.now() - 2 * DAY);
  const old = new Date(Date.now() - 400 * DAY);
  for (const p of [lib("Preferences", "com.acme.thing.plist"), lib("Application Support", "Thing"), lib("Caches", "com.acme.thing")]) await fs.utimes(p, old, old);
  await fs.utimes(lib("Caches", "com.acme.thing", "recent"), recent, recent);

  if (process.platform !== "darwin") return; // plutil reads the Info.plist
  const found = (await leftoverPaths(appPath, home, [])).sort();
  expect(found).toEqual([lib("Application Support", "Thing"), lib("Caches", "com.acme.thing"), lib("Preferences", "com.acme.thing.plist")].sort());
  expect(await lastActivity(appPath, home, [])).toBe(recent.getTime());
});

// ---- the unused signal ------------------------------------------------------------

test("an app's newest evidence of use wins, and a never-opened app says so", () => {
  const now = Date.now();
  expect(pickAppUsage(now - 400 * DAY, now - 3 * DAY, now - 900 * DAY)).toEqual({ at: now - 3 * DAY, kind: "used" });
  expect(pickAppUsage(now - 3 * DAY, now - 400 * DAY, null)).toEqual({ at: now - 3 * DAY, kind: "opened" });
  expect(pickAppUsage(null, null, now - 200 * DAY)).toEqual({ at: now - 200 * DAY, kind: "installed" });
  expect(pickAppUsage(null, null, null)).toBeNull();
});

test("labels: a login-item app is not called unused, a running one never is", () => {
  const now = Date.now();
  const item = { path: "/Applications/Thing.app", size: 1e9, dir: true };
  // Spotlight alone would have said two years.
  expect(classify(item, "apps", { at: now - 2 * DAY, kind: "used" }, now)).toEqual({ verdict: "yours", reason: "last active 2 days ago" });
  expect(classify(item, "apps", { at: now - 400 * DAY, kind: "used" }, now)).toEqual({ verdict: "unused", reason: "not used in 1 year" });
  expect(classify(item, "apps", { at: now, kind: "running" }, now).verdict).toBe("yours");
  expect(classify(item, "apps", { at: now - 120 * DAY, kind: "installed" }, now)).toEqual({
    verdict: "unused",
    reason: "never opened · installed 3 months ago",
  });
  expect(classify(item, "apps", { at: now - 10 * DAY, kind: "installed" }, now).verdict).toBe("yours");
});

test.skipIf(process.platform !== "linux")("Linux: modification time alone cannot establish disuse", () => {
  const now = Date.now();
  const file = { path: "/home/user/manual.pdf", size: 100, dir: false };
  const old = { at: now - 400 * DAY, kind: "changed" } as const;
  expect(classify(file, "documents", old, now)).toEqual({ verdict: "yours", reason: "changed 1 year ago" });

  const download = { ...file, path: "/home/user/Downloads/manual.pdf" };
  const at = now - 200 * DAY;
  expect(classify(download, "documents", { at, kind: "changed" }, now).verdict).toBe("yours");
  expect(classify(download, "documents", { at, kind: "opened" }, now).verdict).toBe("unused");
  expect(classify({ ...file, path: "/home/user/node_modules", dir: true }, "developer", old, now)).toEqual({
    verdict: "junk",
    reason: "rebuilds with npm install · changed 1 year ago",
  });
});
