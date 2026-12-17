import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { du, type Item } from "./scan";
import type { DuProcess } from "./windu-server";

/**
 * Mac apps: what each one is (its bundle identifier), whether it is running,
 * when it last did anything, and the files it left in ~/Library.
 *
 * Leftovers are matched the strict way: a name in one of the Library folders
 * apps write to must be exactly the app's bundle identifier or its name, or
 * extend the identifier at a dot (com.acme.app.helper). Nothing is matched on
 * part of a name, Apple's own apps are left out, and anything another
 * installed app could own is left alone.
 */

export interface Bundle {
  path: string;
  id: string;
  name: string;
}

/** Library folders apps keep things in, relative to ~/Library. */
export const LEFTOVER_FOLDERS = [
  "Application Support",
  "Application Scripts",
  "Caches",
  "Containers",
  "Group Containers",
  "HTTPStorages",
  "Logs",
  "Preferences",
  "Preferences/ByHost",
  "Saved Application State",
  "WebKit",
  "Cookies",
];

/** Folders where a plain app name (not only an identifier) names the app's own folder. */
const NAME_FOLDERS = new Set(["Application Support", "Caches", "Logs"]);

/** Endings the Library adds to an identifier: com.acme.app.plist, com.acme.app.savedState. */
const SUFFIX = /\.(plist|savedState|binarycookies)$/;

/** Group containers are named group.<id> or <TEAMID>.<id>. */
const GROUP_PREFIX = /^(group\.|[A-Z0-9]{10}\.)/;

const bundles = new Map<string, Bundle | null>();

/** Reads an app's Info.plist (binary or XML) with plutil. Null when it is not a readable app. */
export async function readBundle(path: string): Promise<Bundle | null> {
  if (bundles.has(path)) return bundles.get(path)!;
  const plist = join(path, "Contents", "Info.plist");
  const bundle = await new Promise<Bundle | null>((done) => {
    execFile("plutil", ["-convert", "json", "-o", "-", plist], { maxBuffer: 4 << 20 }, (error, stdout) => {
      if (error) return done(null);
      try {
        const info = JSON.parse(stdout) as Record<string, unknown>;
        const id = typeof info.CFBundleIdentifier === "string" ? info.CFBundleIdentifier.trim() : "";
        const named = [info.CFBundleName, info.CFBundleDisplayName].find((v): v is string => typeof v === "string" && v.trim() !== "");
        done(id ? { path, id, name: (named ?? basename(path, ".app")).trim() } : null);
      } catch {
        done(null);
      }
    });
  });
  bundles.set(path, bundle);
  return bundle;
}

/** Folders apps are installed in, searched one level deep (for "Adobe/…app"). */
function appFolders(home: string): string[] {
  return ["/Applications", "/Applications/Utilities", join(home, "Applications"), "/System/Applications", "/System/Applications/Utilities"];
}

let installedCache: { at: number; home: string; list: Bundle[] } | null = null;

/** Every app in the Applications folders, to tell whose Library files are whose. */
export async function installedApps(home: string = homedir()): Promise<Bundle[]> {
  if (installedCache && installedCache.home === home && Date.now() - installedCache.at < 60_000) return installedCache.list;
  const paths: string[] = [];
  for (const folder of appFolders(home)) {
    let entries;
    try {
      entries = await fsp.readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.name.endsWith(".app")) paths.push(path);
      else if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "Utilities") {
        try {
          for (const inner of await fsp.readdir(path)) if (inner.endsWith(".app")) paths.push(join(path, inner));
        } catch {
          // unreadable
        }
      }
    }
  }
  const list = (await Promise.all(paths.map(readBundle))).filter((b): b is Bundle => b !== null);
  installedCache = { at: Date.now(), home, list };
  return list;
}

let runningCache: { at: number; commands: string[] } | null = null;

/** True when a process is running from inside the app. Running apps are never removed. */
export async function isRunning(appPath: string): Promise<boolean> {
  if (!runningCache || Date.now() - runningCache.at > 5000) {
    const out = await new Promise<string>((done) => {
      execFile("ps", ["-axo", "comm="], { maxBuffer: 8 << 20 }, (_error, stdout) => done(stdout ?? ""));
    });
    runningCache = { at: Date.now(), commands: out.split("\n").map((l) => l.trim()).filter(Boolean) };
  }
  const inside = appPath.replace(/\/$/, "") + "/";
  return runningCache.commands.some((command) => command.startsWith(inside));
}

/** Forgets cached process and app lists, for tests and after a removal. */
export function forgetApps() {
  installedCache = null;
  runningCache = null;
  bundles.clear();
}

/** The identifier-like part of a Library entry's name: com.acme.app.plist → com.acme.app. */
function stem(name: string, folder: string): string {
  let n = name.replace(SUFFIX, "");
  if (folder === "Group Containers") n = n.replace(GROUP_PREFIX, "");
  return n;
}

/** True when the identifier is the app's, or extends it at a dot. */
const extendsId = (n: string, id: string) => n === id || n.startsWith(id + ".");

/**
 * Decides whether a Library entry belongs to the app. `others` are the
 * other installed apps: an entry one of them could own is not a leftover.
 */
export function belongsTo(name: string, folder: string, app: Bundle, others: Bundle[]): boolean {
  if (app.id.startsWith("com.apple.")) return false;
  const n = stem(name, folder);
  const byId = extendsId(n, app.id);
  const byName = NAME_FOLDERS.has(folder) && app.name.length >= 3 && n === app.name;
  if (!byId && !byName) return false;
  for (const other of others) {
    if (other.path === app.path) continue;
    // Another copy of the same app shares everything.
    if (other.id === app.id) return false;
    if (byId && other.id.length > app.id.length && extendsId(n, other.id)) return false;
    if (byName && other.name === app.name) return false;
  }
  return true;
}

/** Library entries by folder, read once per lookup round. */
async function libraryEntries(home: string): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  await Promise.all(
    LEFTOVER_FOLDERS.map(async (folder) => {
      try {
        map.set(folder, await fsp.readdir(join(home, "Library", folder)));
      } catch {
        map.set(folder, []);
      }
    }),
  );
  return map;
}

/** The paths the app left in ~/Library, without sizes. */
export async function leftoverPaths(appPath: string, home: string = homedir(), others?: Bundle[]): Promise<string[]> {
  const app = await readBundle(appPath);
  if (!app) return [];
  const installed = others ?? (await installedApps(home));
  const entries = await libraryEntries(home);
  const found: string[] = [];
  for (const folder of LEFTOVER_FOLDERS) {
    for (const name of entries.get(folder) ?? []) {
      if (folder === "Preferences" && name === "ByHost") continue;
      if (belongsTo(name, folder, app, installed)) found.push(join(home, "Library", folder, name));
    }
  }
  return found;
}

/** The app's leftovers with their sizes, largest first. */
export async function findLeftovers(appPath: string, home: string = homedir()): Promise<Item[]> {
  const children = new Set<DuProcess>();
  const items = await Promise.all(
    (await leftoverPaths(appPath, home)).map(async (path): Promise<Item | null> => {
      try {
        const stat = await fsp.lstat(path);
        if (!stat.isDirectory()) return { path, size: stat.blocks * 512, dir: false };
        return { path, size: (await du(path, children)).bytes, dir: true };
      } catch {
        return null;
      }
    }),
  );
  return items.filter((i): i is Item => i !== null).sort((a, b) => b.size - a.size);
}

/**
 * When the app last wrote to its own preferences, saved state, caches or
 * support folder: a sign of use that Spotlight's last-opened date misses for
 * apps that start at login. Looks one level inside folders. Null when the app
 * has left nothing.
 */
export async function lastActivity(appPath: string, home: string = homedir(), others?: Bundle[]): Promise<number | null> {
  let newest: number | null = null;
  const bump = (ms: number) => {
    // Clock skew or a restored backup can put dates in the future: ignore those.
    if (ms <= Date.now() + 60_000 && (newest === null || ms > newest)) newest = ms;
  };
  for (const path of await leftoverPaths(appPath, home, others)) {
    try {
      const stat = await fsp.lstat(path);
      bump(stat.mtimeMs);
      if (!stat.isDirectory()) continue;
      const inner = (await fsp.readdir(path)).slice(0, 200);
      for (const name of inner) {
        try {
          bump((await fsp.lstat(join(path, name))).mtimeMs);
        } catch {
          // vanished
        }
      }
    } catch {
      // unreadable without Full Disk Access (Containers): skip
    }
  }
  return newest;
}
