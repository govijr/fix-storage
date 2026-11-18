import { execFile, spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { CategoryId } from "./categories";
import { isWhole, type Usage } from "./classify";
import { homeTrash, type Layout } from "./layout";
import { IS_LINUX, IS_MAC, IS_WINDOWS, OS_NAME } from "./platform";
import { installedApps, isRunning, lastActivity, type Bundle } from "./apps";
import { du, startDu, type Item } from "./scan";
import type { DuProcess } from "./windu-server";
import { forgetTrashInfo, trashLinux } from "./trash";
import { forgetRecord, originalPath, recycle } from "./windows";

export interface ListHandle {
  cancel(): void;
}

/**
 * Folder sizes measured on the way to a culprit. Opening one of those folders
 * later reuses them instead of measuring again, so diving in is instant.
 */
const known = new Map<string, number>();

/** Drops remembered sizes for a path, everything inside it, and every folder above it. */
export function forgetSizes(path: string) {
  for (const key of known.keys()) {
    if (key === path || key.startsWith(path + sep) || path.startsWith(key + sep)) known.delete(key);
  }
}

export function forgetAllSizes() {
  known.clear();
}

/**
 * Measures everything directly inside a folder: loose files straight away,
 * subfolders with du, a few at a time. Calls back with the list so far,
 * largest first, and once more with done = true. Folders where another drive
 * is mounted are left out: they are not on this drive.
 */
export function listFolder(
  path: string,
  onUpdate: (items: Item[], done: boolean, current: string) => void,
  foreign: (path: string) => boolean = () => false,
): ListHandle {
  const children = new Set<DuProcess>();
  let cancelled = false;
  const items: Item[] = [];
  const sorted = () => [...items].sort((a, b) => b.size - a.size);

  const run = async () => {
    let entries;
    try {
      entries = await fsp.readdir(path, { withFileTypes: true });
    } catch {
      if (!cancelled) onUpdate([], true, "");
      return;
    }
    const folders: string[] = [];
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (!foreign(child)) folders.push(child);
        continue;
      }
      try {
        const stat = await fsp.lstat(child);
        items.push({ path: child, size: stat.blocks * 512, dir: false });
      } catch {
        // vanished
      }
    }
    if (cancelled) return;
    onUpdate(sorted(), folders.length === 0, folders[0] ?? "");

    let next = 0;
    const worker = async () => {
      while (!cancelled && next < folders.length) {
        const folder = folders[next++];
        const cached = known.get(folder);
        const bytes = cached ?? (await du(folder, children)).bytes;
        if (cancelled) return;
        items.push({ path: folder, size: bytes, dir: true });
        onUpdate(sorted(), false, folder);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    if (!cancelled) onUpdate(sorted(), true, "");
  };
  void run();

  return {
    cancel() {
      cancelled = true;
      for (const child of children) child.kill();
    },
  };
}

// ---- culprits -------------------------------------------------------------

export interface Culprit {
  /** Folders, then maybe one file, each holding most of the one before it. Empty when the space is spread out. */
  chain: Item[];
  /** The biggest things directly inside, for when no single one dominates. */
  top: Item[];
}

/** A child holding at least this share of its parent counts as "where the space is". */
const DOMINANT = 0.5;
const DEPTH = 12;

/**
 * Finds where the space inside a folder actually is: measures every subfolder
 * in one du walk, then follows the biggest child down for as long as it holds
 * most of its parent.
 */
export function findCulprit(path: string, onDone: (culprit: Culprit) => void): ListHandle {
  let cancelled = false;
  let child: DuProcess | null = null;
  const sizes = new Map<string, number>();
  const kids = new Map<string, Item[]>();
  let buffer = "";
  const take = (line: string) => {
    const tab = line.indexOf("\t");
    if (tab < 0) return;
    const kb = Number.parseInt(line.slice(0, tab), 10);
    const dir = line.slice(tab + 1);
    if (!Number.isFinite(kb)) return;
    const bytes = kb * 1024;
    sizes.set(dir, bytes);
    if (dir === path) return;
    const parent = dirname(dir);
    const list = kids.get(parent) ?? [];
    list.push({ path: dir, size: bytes, dir: true });
    kids.set(parent, list);
  };

  const finish = async () => {
    if (cancelled) return;
    if (buffer) take(buffer);
    for (const [dir, bytes] of sizes) known.set(dir, bytes);

    const chain: Item[] = [];
    let current = path;
    let currentSize = sizes.get(path) ?? 0;
    for (let depth = 0; depth < DEPTH; depth++) {
      const best = (kids.get(current) ?? []).reduce<Item | null>((a, b) => (!a || b.size > a.size ? b : a), null);
      if (!best || best.size < currentSize * DOMINANT) break;
      chain.push(best);
      current = best.path;
      currentSize = best.size;
      if (isWhole(best.path)) break;
    }
    // A single huge file at the bottom (a video, a disk image) is the real answer.
    const last = chain[chain.length - 1];
    if (!last || !isWhole(last.path)) {
      const biggestFile = (await looseFiles(current))[0];
      if (biggestFile && biggestFile.size >= currentSize * DOMINANT) chain.push(biggestFile);
    }

    const top = [...(kids.get(path) ?? []), ...(await looseFiles(path))].sort((a, b) => b.size - a.size).slice(0, 3);
    if (!cancelled) onDone({ chain, top });
  };
  void startDu(["-d", String(DEPTH)], path).then((started) => {
    if (cancelled) return started.kill();
    child = started;
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) take(line);
    });
    // Unread errors would fill the pipe and stall du.
    child.stderr.resume();
    child.on("close", () => void finish());
    child.on("error", () => void finish());
  });

  return {
    cancel() {
      cancelled = true;
      child?.kill();
    },
  };
}

async function looseFiles(path: string): Promise<Item[]> {
  let entries;
  try {
    entries = await fsp.readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: Item[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    try {
      const stat = await fsp.lstat(join(path, entry.name));
      files.push({ path: join(path, entry.name), size: stat.blocks * 512, dir: false });
    } catch {
      // vanished
    }
  }
  return files.sort((a, b) => b.size - a.size);
}

// ---- when things were last used --------------------------------------------

/**
 * Last-opened dates from Spotlight where it has one (apps, documents, media),
 * otherwise the modification time. Apps get more evidence, strongest first:
 * running now; the newer of Spotlight's date and the app's last write to its
 * own Library files (apps started at login never update Spotlight); and for
 * an app never opened at all, when it was installed. Linux has no Spotlight:
 * see statUsage.
 */
export async function usage(paths: string[]): Promise<Map<string, Usage>> {
  if (IS_LINUX || IS_WINDOWS) return statUsage(paths);
  const result = new Map<string, Usage>();
  const apps = paths.filter((p) => p.endsWith(".app"));
  const others = apps.length > 0 ? await installedApps() : [];
  for (let i = 0; i < paths.length; i += 40) {
    const batch = paths.slice(i, i + 40);
    const [opened, added] = await Promise.all([spotlight(batch, "kMDItemLastUsedDate"), spotlight(batch, "kMDItemDateAdded")]);
    for (let j = 0; j < batch.length; j++) {
      const path = batch[j];
      if (path.endsWith(".app")) {
        const found = await appUsage(path, opened[j], added[j], others);
        if (found) result.set(path, found);
        continue;
      }
      if (opened[j] !== null) {
        result.set(path, { at: opened[j]!, kind: "opened" });
        continue;
      }
      try {
        const stat = await fsp.stat(path);
        result.set(path, { at: stat.mtimeMs, kind: "changed" });
      } catch {
        // vanished
      }
    }
  }
  return result;
}

/** One Spotlight date per path, null where Spotlight has none. */
async function spotlight(paths: string[], name: string): Promise<Array<number | null>> {
  const values = await new Promise<string[]>((done) => {
    execFile("mdls", ["-raw", "-name", name, ...paths], { maxBuffer: 1 << 20 }, (_error, stdout) => {
      const list = stdout ? stdout.split("\0") : [];
      done(list.length === paths.length ? list : []);
    });
  });
  return paths.map((_, i) => parseSpotlightDate(values[i]));
}

/** "2024-03-02 13:37:29 +0000" → milliseconds; null for "(null)" or nothing. */
export function parseSpotlightDate(value: string | undefined): number | null {
  if (!value || value === "(null)") return null;
  const at = Date.parse(value.replace(" +0000", "Z").replace(" ", "T"));
  return Number.isFinite(at) ? at : null;
}

/** The best evidence of when an app was last used. */
async function appUsage(path: string, opened: number | null, added: number | null, others: Bundle[]): Promise<Usage | null> {
  if (await isRunning(path)) return { at: Date.now(), kind: "running" };
  const wrote = await lastActivity(path, undefined, others);
  return pickAppUsage(opened, wrote, added ?? (await birth(path)));
}

/** Combines an app's dates: the newer of opened and wrote wins; with neither, it was never opened. */
export function pickAppUsage(opened: number | null, wrote: number | null, installed: number | null): Usage | null {
  if (opened !== null && (wrote === null || opened >= wrote)) return { at: opened, kind: "opened" };
  if (wrote !== null) return { at: wrote, kind: "used" };
  if (installed !== null) return { at: installed, kind: "installed" };
  return null;
}

async function birth(path: string): Promise<number | null> {
  try {
    const stat = await fsp.stat(path);
    return stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Linux and Windows: a file's access time when it is newer than its modification time,
 * which means it was opened since it last changed (with the default relatime
 * mount option, to within a day). Folders use their modification time: every
 * du pass reads them, so their access times say nothing.
 */
async function statUsage(paths: string[]): Promise<Map<string, Usage>> {
  const result = new Map<string, Usage>();
  for (const path of paths) {
    try {
      const stat = await fsp.stat(path);
      const opened = !stat.isDirectory() && stat.atimeMs > stat.mtimeMs + 60_000;
      result.set(path, opened ? { at: stat.atimeMs, kind: "opened" } : { at: stat.mtimeMs, kind: "changed" });
    } catch {
      // vanished
    }
  }
  return result;
}

// ---- demo --------------------------------------------------------------

/** What a demo folder holds on Windows, where Mac names like Info.plist would look out of place. */
const WINDOWS_DEMO_NAMES: Partial<Record<CategoryId, string[]>> = {
  apps: ["resources", "locales", "app-1.4.2", "bin", "plugins", "data", "Update.exe", "unins000.exe"],
  developer: ["LocalState", "disk", "toolchains", "node_modules", "VC", ".venv", "obj", "build.log"],
  photos: ["2024", "2023", "Screenshots", "Camera Roll", "Saved Pictures", "edits"],
  movies: ["Captures", "Screen Recordings", "Exports", "Proxy Media", "Final.mp4", "Draft 2.mp4"],
  documents: ["node_modules", "renders", ".next", "Screen Recording 2025-03-02 133729.mp4", "Figma-Setup.exe", "2024", "Archive.zip", "notes.md"],
  music: ["iTunes Media", "Projects", "Samples", "Bounces", "Playlists", "Library.xml"],
  caches: ["Cache_Data", "index", "js", "wasm", "tmp", "data_0", "f_000123", "Cache.db"],
  trash: ["exports", "renders", "build", "old", "backup.zip", "recording.mp4", "data.sqlite"],
  system: ["WinSxS", "System32", "SysWOW64", "Installer", "assembly", "Logs"],
};

const DEMO_NAMES: Partial<Record<CategoryId, string[]>> = {
  apps: ["Contents", "Frameworks", "Resources", "PlugIns", "Helpers", "SharedSupport", "Library", "Info.plist"],
  developer: ["Devices", "node_modules", "Runtimes", "iOS DeviceSupport", "toolchains", ".venv", "target", "logs.txt"],
  photos: ["originals", "resources", "derivatives", "database", "scopes", "private", "Thumbnails"],
  movies: ["Render Files", "Original Media", "Transcoded Media", "Proxy Media", "Final.mov", "Draft 2.mov"],
  documents: ["node_modules", "renders", ".next", "Screen Recording 2025-03-02 at 1.37.29 PM.mov", "Figma-124.1.dmg", "2024", "Archive.zip", "notes.md"],
  music: ["Media.localized", "Apple Loops", "Projects", "Samples", "Bounces", "Library.musicdb"],
  caches: ["v3", "metadata", "content-v2", "index-v5", "blobs", "tmp", "fsCachedData", "Cache.db"],
  trash: ["exports", "renders", "build", "old", "backup.zip", "recording.mov", "data.sqlite"],
  system: ["logs", "snapshots", "swapfile0", "swapfile1", "diagnostics"],
};

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

/** Made-up contents for a demo folder, so the drill-down has something to show. */
export function demoChildren(category: CategoryId, path: string, size: number, depth: number): Item[] {
  const pools = IS_WINDOWS ? WINDOWS_DEMO_NAMES : DEMO_NAMES;
  const pool = pools[category] ?? pools.documents!;
  const count = 4 + Math.floor(hash(path) * (pool.length - 3));
  const start = Math.floor(hash(path + "#") * pool.length);
  const names = Array.from({ length: count }, (_, i) => pool[(start + i) % pool.length]);
  // About half the folders have one child holding most of the space, so the demo has culprits to find.
  const lopsided = hash(path + "!") < 0.55;
  const weights = names.map((name, i) => (1 / (i + 1.2)) * (0.6 + hash(path + name)) * (lopsided && i === 0 ? 5 : 1));
  const sum = weights.reduce((a, b) => a + b, 0);
  return names
    .map((name, i) => ({
      path: `${path}${sep}${name}`,
      size: (size * weights[i]) / sum,
      dir: depth < 7 && !/\.[a-z0-9]+$/i.test(name),
    }))
    .sort((a, b) => b.size - a.size);
}

/** Demo stand-in for findCulprit: follows the made-up tree down. */
export function demoCulprit(category: CategoryId, path: string, size: number, depth: number): Culprit {
  const chain: Item[] = [];
  let current = { path, size, dir: true } as Item;
  for (let d = depth; d < depth + 6 && current.dir; d++) {
    const kids = demoChildren(category, current.path, current.size, d);
    const best = kids[0];
    if (!best || best.size < current.size * 0.5) break;
    chain.push(best);
    current = best;
    if (isWhole(best.path)) break;
  }
  return { chain, top: demoChildren(category, path, size, depth).slice(0, 3) };
}

/** Demo stand-in for usage: stable made-up dates between today and three years ago. */
export function demoUsage(path: string, now: number = Date.now()): Usage {
  const days = Math.floor(hash(path + "@") ** 2 * 1100);
  return { at: now - days * 24 * 3600 * 1000, kind: /\.(app|mov|mp4|key|dmg)$/i.test(path) ? "opened" : "changed" };
}

// ---- acting on one item -------------------------------------------------

/** Folders whose removal would break the system or the user's account, whatever is inside. */
function protectedPaths(layout: Layout): Set<string> {
  const { home } = layout;
  const shared = [...layout.roots.map((r) => r.path), ...layout.drive.mounts.map((m) => m.point), "/", home];
  if (IS_WINDOWS) return new Set([...shared, ...windowsProtected(layout)].map((p) => resolve(p).toLowerCase()));
  if (IS_LINUX) {
    const h = (...parts: string[]) => join(home, ...parts);
    return new Set(
      [
        ...shared,
        "/home",
        h(".local"),
        h(".local", "share"),
        h(".config"),
        dirname(homeTrash(home)),
        homeTrash(home),
        h(".local", "share", "keyrings"),
        h(".local", "share", "kwalletd"),
        h(".gnupg"),
        h(".ssh"),
        h(".pki"),
        h(".password-store"),
        h(".mozilla"),
        h(".thunderbird"),
        h(".config", "google-chrome"),
        h(".config", "chromium"),
        h(".config", "BraveSoftware"),
      ].map((p) => resolve(p)),
    );
  }
  const lib = (name: string) => join(home, "Library", name);
  return new Set(
    [
      ...shared,
      "/",
      "/System",
      "/Library",
      "/usr",
      "/usr/local/bin",
      "/usr/local/lib",
      "/opt/homebrew/bin",
      "/opt/homebrew/lib",
      join(home, "Library"),
      lib("Keychains"),
      lib("Preferences"),
      lib("Mail"),
      lib("Messages"),
      lib("Accounts"),
      lib("Cookies"),
      lib("Calendars"),
      lib("Safari"),
      lib("Photos"),
      lib("Biome"),
    ].map((p) => resolve(p)),
  );
}

/**
 * Linux folders a package manager or the system owns. Anything inside them is
 * removed with that tool, never by hand.
 */
const LINUX_MANAGED = [
  "/usr", "/etc", "/boot", "/efi", "/var", "/opt", "/root", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32",
  "/proc", "/sys", "/dev", "/snap", "/nix", "/.snapshots", "/timeshift", "/swapfile", "/swap", "/home/linuxbrew",
];

/** Windows folders whose removal would break Windows or the account, whatever is inside. */
function windowsProtected(layout: Layout): string[] {
  const { home, drive } = layout;
  const t = (...parts: string[]) => join(drive.mount, ...parts);
  const h = (...parts: string[]) => join(home, ...parts);
  const local = process.env.LOCALAPPDATA ?? h("AppData", "Local");
  const roaming = process.env.APPDATA ?? h("AppData", "Roaming");
  return [
    drive.mount,
    t("Windows"),
    t("Program Files"),
    t("Program Files (x86)"),
    t("ProgramData"),
    t("Users"),
    home,
    h("AppData"),
    h("AppData", "LocalLow"),
    local,
    roaming,
    join(local, "Microsoft"),
    join(roaming, "Microsoft"),
    join(local, "Programs"),
    join(local, "Packages"),
    h("NTUSER.DAT"),
    h(".ssh"),
    h(".gnupg"),
    join(local, "Google", "Chrome", "User Data"),
    join(local, "Microsoft", "Edge", "User Data"),
    join(local, "BraveSoftware", "Brave-Browser", "User Data"),
    join(roaming, "Mozilla", "Firefox"),
  ];
}

/** Windows folders where nothing inside may be removed by hand, and why. */
function windowsManaged(layout: Layout): { managed: string[]; secrets: string[]; installed: string[] } {
  const { home, drive } = layout;
  const t = (...parts: string[]) => join(drive.mount, ...parts);
  const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const roaming = process.env.APPDATA ?? join(home, "AppData", "Roaming");
  return {
    managed: [
      t("Windows"),
      t("Program Files", "WindowsApps"),
      t("ProgramData", "Microsoft"),
      t("System Volume Information"),
      t("Recovery"),
      t("$WinREAgent"),
      t("$Windows.~BT"),
      t("$Windows.~WS"),
      t("Windows.old"),
      t("Boot"),
      t("EFI"),
    ],
    secrets: [
      join(roaming, "Microsoft", "Credentials"),
      join(roaming, "Microsoft", "Protect"),
      join(roaming, "Microsoft", "Crypto"),
      join(roaming, "Microsoft", "SystemCertificates"),
      join(roaming, "Microsoft", "Vault"),
      join(local, "Microsoft", "Credentials"),
      join(local, "Microsoft", "Vault"),
      join(home, ".ssh"),
      join(home, ".gnupg"),
    ],
    installed: [t("Program Files"), t("Program Files (x86)"), join(local, "Programs"), join(local, "Packages")],
  };
}

/** After recycling, the $R... item Windows made for a path, from the newest record that names it. */
async function findRecycled(path: string, layout: Layout): Promise<string | null> {
  const bin = layout.roots.find((root) => root.category === "trash")?.path;
  if (!bin) return null;
  let names: string[];
  try {
    names = await fsp.readdir(bin);
  } catch {
    return null;
  }
  const wanted = resolve(path).toLowerCase();
  let best: { path: string; at: number } | null = null;
  for (const name of names) {
    if (!/^\$R/i.test(name)) continue;
    const recycled = join(bin, name);
    if ((await originalPath(recycled))?.toLowerCase() !== wanted) continue;
    const at = (await fsp.lstat(recycled).catch(() => null))?.ctimeMs ?? 0;
    if (!best || at > best.at) best = { path: recycled, at };
  }
  return best?.path ?? null;
}

/** Why an item cannot be removed, or null when it can. */
export function cannotRemove(path: string, layout: Layout): string | null {
  // On Windows only a path on a drive letter: a network path has no Recycle Bin.
  if (IS_WINDOWS ? !/^[a-z]:\\/i.test(path) : !path.startsWith("/")) return "Not a real path.";
  if (layout.lookOnly) return capitalize(layout.lookOnly) + ".";
  // Judge a second view of a folder (a bind mount) by the folder it shows.
  const target = layout.canonical(resolve(path));
  // Windows paths match whatever their case.
  const key = IS_WINDOWS ? target.toLowerCase() : target;
  if (protectedPaths(layout).has(key)) return `${OS_NAME} or your account needs this folder.`;
  if (IS_MAC) {
    if (target.startsWith("/System/") || target.startsWith("/private/")) return "macOS manages this.";
  } else if (IS_LINUX) {
    if (LINUX_MANAGED.some((dir) => target.startsWith(dir + "/"))) return "Linux or a package manager manages this.";
    const flatpak = join(dirname(homeTrash(layout.home)), "flatpak");
    if (target.startsWith(flatpak + "/")) return "Flatpak manages this · use flatpak uninstall.";
    if (layout.foreign(target)) return "Another drive is mounted here.";
  } else if (IS_WINDOWS) {
    const within = (dirs: string[]) => dirs.some((dir) => key.startsWith(resolve(dir).toLowerCase() + sep));
    const { managed, secrets, installed } = windowsManaged(layout);
    if (within(managed)) return "Windows manages this.";
    if (within(secrets)) return "Windows keeps your passwords and keys here.";
    if (within(installed)) return "Installed with the app · uninstall it in Settings › Apps instead.";
  }
  const fold = (p: string) => (IS_WINDOWS ? p.toLowerCase() : p);
  const known = layout.roots.some((root) => key.startsWith(fold(resolve(root.path)) + sep));
  if (!known) return "Outside the folders this tool looks at.";
  return null;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** True when the item lives where permanent deletion is fine: caches and the Trash. */
export function deletesForGood(category: CategoryId): boolean {
  return category === "caches" || category === "trash";
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(file, args, (error, stdout, stderr) => {
      if (error) fail(new Error(stderr.trim() || error.message));
      else done(stdout);
    });
  });
}

/**
 * Moves a file or folder to the Trash, where it can be put back from Finder or
 * the file manager. Returns exactly where it went, or null when the Trash did
 * not say (then undo cannot find it, and says so).
 */
export async function moveToTrash(path: string, layout: Layout): Promise<string | null> {
  if (IS_LINUX) return trashLinux(path, layout.home);
  if (IS_WINDOWS) {
    await recycle(path);
    return findRecycled(path, layout);
  }
  let out: string;
  try {
    await fsp.access("/usr/bin/trash");
    out = await run("/usr/bin/trash", ["-v", "-s", path]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Before macOS 15: Finder, which answers with the item's new place.
    out = await run("osascript", [
      "-e",
      "on run argv",
      "-e",
      'tell application "Finder" to return POSIX path of ((delete (POSIX file (item 1 of argv) as alias)) as alias)',
      "-e",
      "end run",
      path,
    ]);
    const dest = out.trim().replace(/\/$/, "");
    return dest.startsWith("/") && (await present(dest)) ? dest : null;
  }
  const dest = trashDestination(out);
  return dest && (await present(dest)) ? dest : null;
}

/** Reads where `trash -v` put an item: `# Moved "/a/b" to "/Users/me/.Trash/b 10-11-12-345"`. */
export function trashDestination(out: string): string | null {
  const line = out.split("\n").reverse().find((l) => l.startsWith("# Moved \"") && l.endsWith("\""));
  if (!line) return null;
  const at = line.lastIndexOf('" to "');
  return at < 0 ? null : line.slice(at + 6, -1);
}

/** True when something is at a path, or a privacy rule hides it (~/.Trash without Full Disk Access). */
async function present(path: string): Promise<boolean> {
  try {
    await fsp.lstat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Where moving an item to the Trash puts it, near enough to list it there (and for dry runs). */
export function trashPathFor(path: string, layout: Layout): string {
  if (IS_MAC) return join(layout.home, ".Trash", basename(path));
  if (IS_WINDOWS) {
    const bin = layout.roots.find((root) => root.category === "trash");
    return join(bin?.path ?? dirname(path), basename(path));
  }
  if (layout.drive.home) return join(homeTrash(layout.home), "files", basename(path));
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(layout.drive.mount, `.Trash-${uid}`, "files", basename(path));
}

/** Deletes for good. Only used for caches and things already in the Trash. */
export async function deleteForGood(path: string, category: CategoryId): Promise<void> {
  await fsp.rm(path, { recursive: true, force: true });
  if (IS_LINUX && category === "trash") await forgetTrashInfo(path);
  if (IS_WINDOWS && category === "trash") await forgetRecord(path);
}

/**
 * Shows the item in Finder, or in the Linux file manager with the item
 * selected (Nautilus, Dolphin, Nemo, Thunar), else just opens its folder.
 */
export async function reveal(path: string): Promise<void> {
  if (IS_MAC) return void (await run("open", ["-R", path]));
  if (IS_WINDOWS) {
    // Explorer exits with 1 even when it worked, so only a failure to start counts.
    // Windows paths cannot contain quotes, so quoting the path here is safe.
    return new Promise((done, fail) => {
      const child = spawn("explorer.exe", [`/select,"${path}"`], { detached: true, stdio: "ignore", windowsVerbatimArguments: true });
      child.on("error", fail);
      child.on("spawn", () => {
        child.unref();
        done();
      });
    });
  }
  const uri = pathToFileURL(path).href.replace(/,/g, "%2C");
  try {
    await run("dbus-send", [
      "--session",
      "--print-reply",
      "--reply-timeout=3000",
      "--dest=org.freedesktop.FileManager1",
      "--type=method_call",
      "/org/freedesktop/FileManager1",
      "org.freedesktop.FileManager1.ShowItems",
      `array:string:${uri}`,
      "string:",
    ]);
  } catch {
    await new Promise<void>((done, fail) => {
      const child = spawn("xdg-open", [dirname(path)], { detached: true, stdio: "ignore" });
      child.on("error", fail);
      child.on("spawn", () => {
        child.unref();
        done();
      });
    });
  }
}
