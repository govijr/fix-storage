import { basename, extname } from "node:path";
import type { CategoryId } from "./categories";
import { byOs, IS_LINUX, IS_WINDOWS, TRASH } from "./platform";
import type { Item } from "./scan";

/**
 * junk:   regenerates by itself or is a leftover; removing it loses nothing.
 * unused: probably not needed any more (old, or one of a kind you can redo); your call.
 * yours:  your data, in use; shown for context only.
 * system: the OS or a tool manages it; leave it to them.
 */
export type Verdict = "junk" | "unused" | "yours" | "system";

export interface Usage {
  /** Milliseconds since epoch. */
  at: number;
  /**
   * opened:    a last-opened date is known (Spotlight, or a newer access time on Linux).
   * changed:   only the modification time is known.
   * used:      an app wrote to its own Library files then, more recently than it was opened.
   * installed: an app that was never opened; when it was added.
   * running:   an app running right now.
   */
  kind: "opened" | "changed" | "used" | "installed" | "running";
}

export interface Label {
  verdict: Verdict;
  /** Short, lowercase reason, e.g. "rebuilds with npm install". */
  reason: string;
}

const DAY = 24 * 3600 * 1000;

/**
 * Folders that are one thing as far as the user is concerned: a culprit search
 * stops at them instead of digging into their internals.
 */
export function isWhole(path: string): boolean {
  const name = basename(path).toLowerCase();
  return (
    name === "node_modules" ||
    BUILD_CACHES.has(name) ||
    /\.(app|framework|photoslibrary|fcpbundle|logicx|imovielibrary|bundle|vmwarevm|pvm|utm|sparsebundle|xcarchive)$/.test(name)
  );
}

/** "3 days", "7 months", "2 years". */
export function age(ms: number): string {
  const days = Math.max(0, Math.floor(ms / DAY));
  if (days < 1) return "today";
  if (days < 30) return `${days} ${days === 1 ? "day" : "days"}`;
  const months = Math.floor(days / 30.4);
  if (months < 12) return `${months} ${months === 1 ? "month" : "months"}`;
  const years = Math.floor(days / 365);
  return `${years} ${years === 1 ? "year" : "years"}`;
}

/** "today", "3 days ago". */
export function ago(ms: number): string {
  const text = age(ms);
  return text === "today" ? "today" : `${text} ago`;
}

/** Compact age for a column: "3d", "7mo", "2y". */
export function shortAge(ms: number): string {
  const days = Math.max(0, Math.floor(ms / DAY));
  if (days < 1) return "today";
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.floor(days / 30.4)}mo`;
  return `${Math.floor(days / 365)}y`;
}

const BUILD_CACHES = new Set([
  ".next",
  ".vs",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".svelte-kit",
  ".angular",
  ".expo",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".dart_tool",
]);
const INSTALLERS = new Set([".dmg", ".pkg", ".mpkg", ".iso", ".xip", ".deb", ".rpm", ".msi", ".msix", ".msixbundle", ".appx", ".appxbundle"]);
const ARCHIVES = new Set([".zip", ".tar", ".gz", ".tgz", ".rar", ".7z", ".bz2", ".xz"]);
const SCREEN_CAPTURE = /^(screen recording|screenshot|cleanshot|screen shot|recording)\b/i;

/** "not opened", "not touched", "not used": how to say an item has sat idle. */
function idleVerb(kind: Usage["kind"]): string {
  return kind === "opened" ? "not opened" : kind === "used" ? "not used" : "not touched";
}

/** "not opened in 7 months", or "never opened · installed 2 years ago". */
function idleText(usage: Usage, since: number): string {
  return usage.kind === "installed" ? `never opened · installed ${ago(since)}` : `${idleVerb(usage.kind)} in ${age(since)}`;
}

function idle(usage: Usage | undefined, now: number): number | null {
  return usage ? now - usage.at : null;
}

/** What a piece of System data is, and the command that shrinks it when there is one. */
const SYSTEM_REASONS: Array<[RegExp, string]> = [
  [/^\/var\/cache\/pacman(\/|$)/, "pacman's package downloads · sudo paccache -rk1 keeps one version"],
  [/^\/var\/cache\/apt(\/|$)/, "apt's package downloads · sudo apt clean"],
  [/^\/var\/cache\/(dnf|libdnf5|yum)(\/|$)/, "dnf's package downloads · sudo dnf clean all"],
  [/^\/var\/cache\/zypp(\/|$)/, "zypper's package downloads · sudo zypper clean"],
  [/^\/var\/log\/journal(\/|$)/, "systemd journal · sudo journalctl --vacuum-size=500M shrinks it"],
  [/^\/var\/log(\/|$)/, "system logs"],
  [/^\/var\/lib\/systemd\/coredump(\/|$)/, "crash dumps · coredumpctl lists them; safe to delete with sudo"],
  [/^\/var\/tmp(\/|$)/, "temporary files · systemd-tmpfiles clears old ones"],
  [/^\/var\/cache(\/|$)/, "system caches"],
  [/^\/usr(\/|$)/, "installed packages · remove ones you don't use with your package manager"],
  [/^\/nix(\/|$)/, "nix store · nix-collect-garbage -d frees old generations"],
  [/^\/boot(\/|$)/, "kernels and boot files · removing them can stop your computer from starting"],
  [/^\/(swapfile|swap)(\/|$)|\/swap(file)?(\.img)?$/i, "swap file · the system uses it as extra memory"],
  [/^\/(\.snapshots|timeshift)(\/|$)/, "snapshots · remove old ones with snapper or timeshift"],
  [/^\/etc(\/|$)/, "system settings"],
  [/\/hiberfil\.sys$/i, "windows hibernation file · powercfg /h off in windows removes it"],
  [/\/pagefile\.sys$/i, "windows page file · windows sizes it itself"],
  [/\/swapfile\.sys$/i, "windows swap file"],
  [/\/System Volume Information(\/|$)/, "restore points · manage them in windows system protection"],
  [/\/Windows\/WinSxS(\/|$)/, "windows component store · disk cleanup in windows shrinks it"],
  [/\/\$Windows\.~(BT|WS)(\/|$)/, "leftovers from a windows upgrade · disk cleanup in windows removes them"],
  [/^[a-z]:\/Windows\/Temp(\/|$)/i, "windows temporary files · disk cleanup clears them (run it as administrator)"],
  [/^[a-z]:\/Windows\/SoftwareDistribution\/Download(\/|$)/i, "windows update downloads · disk cleanup clears them"],
  [/^[a-z]:\/Windows\/(MEMORY\.DMP|Minidump)(\/|$)/i, "crash dumps · disk cleanup removes them (system error memory dump files)"],
  [/^[a-z]:\/Windows\/Installer(\/|$)/i, "installer cache · windows needs it to update and remove programs"],
  [/^[a-z]:\/Windows\.old(\/|$)/i, "the previous windows · remove it in settings › system › storage › temporary files"],
  [/^[a-z]:\/ProgramData\/Microsoft(\/|$)/i, "windows data: defender, search index and more"],
  [/^[a-z]:\/\$Recycle\.Bin(\/|$)/i, "other accounts' recycle bins"],
  [/^[a-z]:\/Users(\/|$)/i, "other accounts on this computer"],
  [/\/(Windows|Recovery|\$WinREAgent)(\/|$)/, "windows itself"],
  [/\/EFI\/Microsoft(\/|$)/, "the windows boot loader · removing it stops windows from starting"],
  [/\/EFI(\/|$)/, "boot loaders · removing them can stop your computer from starting"],
];

function systemReason(path: string): string {
  for (const [pattern, reason] of SYSTEM_REASONS) if (pattern.test(path)) return reason;
  return byOs({ mac: "managed by macOS", linux: "managed by the system", windows: "managed by windows" });
}

/** Decides what an item probably is, from its name, where it lives, and when it was last used. */
export function classify(item: Item, category: CategoryId, usage?: Usage, now: number = Date.now()): Label {
  // The rules are written with forward slashes; Windows paths are read the same way.
  const path = IS_WINDOWS ? item.path.replace(/\\/g, "/") : item.path;
  const name = basename(path);
  const lower = name.toLowerCase();
  const ext = extname(lower);
  const since = idle(usage, now);
  const untouched = since !== null && usage && since > 30 * DAY ? ` · ${idleText(usage, since)}` : "";

  if (category === "system") return { verdict: "system", reason: systemReason(path) };
  if (category === "trash") return { verdict: "junk", reason: `already in the ${TRASH.toLowerCase()}` };
  if (path.includes("/SoftwareDistribution/Download"))
    return { verdict: "junk", reason: "windows update downloads · disk cleanup in windows clears them" };
  if (category === "caches") return { verdict: "junk", reason: "cache · apps rebuild it when they need it" };

  // Things that rebuild themselves.
  if (lower === "node_modules") return { verdict: "junk", reason: `rebuilds with npm install${untouched}` };
  if (BUILD_CACHES.has(lower)) return { verdict: "junk", reason: `build cache · rebuilds itself${untouched}` };
  if (lower === "pods" && item.dir) return { verdict: "junk", reason: `rebuilds with pod install${untouched}` };
  if (path.includes("/Xcode/DerivedData")) return { verdict: "junk", reason: "xcode build products · rebuild on next build" };
  if (path.includes("/iOS DeviceSupport/") || path.includes("/watchOS DeviceSupport/"))
    return { verdict: "junk", reason: "debug symbols for one device os · xcode fetches them again" };
  if (path.includes("/CoreSimulator/Caches")) return { verdict: "junk", reason: "simulator cache" };
  if (/\/steamapps\/shadercache(\/|$)/.test(path)) return { verdict: "junk", reason: "shader cache · steam rebuilds it" };
  if (/\/\.var\/app\/[^/]+\/cache$/.test(path)) return { verdict: "junk", reason: "flatpak app cache · the app rebuilds it" };

  // Installers and leftovers.
  if (INSTALLERS.has(ext)) return { verdict: "junk", reason: `installer · not needed once installed${untouched}` };
  // A downloaded setup program; elsewhere an .exe is the program itself.
  if (IS_WINDOWS && ext === ".exe" && path.includes("/Downloads/"))
    return { verdict: "junk", reason: `installer · not needed once installed${untouched}` };

  // Probably not needed, but yours to decide.
  if ((lower === "target" || lower === "dist" || lower === "build" || lower === "out" || lower === "obj") && item.dir && path.includes("/"))
    return { verdict: "unused", reason: `build output · rebuilds from source${untouched}` };
  if ((lower === ".venv" || lower === "venv" || lower === "env") && item.dir)
    return { verdict: "unused", reason: `python environment · recreate with pip install${untouched}` };
  if (path.includes("/CoreSimulator/Devices/")) return { verdict: "unused", reason: `simulator device${untouched}` };
  if (path.includes("/Xcode/Archives/")) return { verdict: "unused", reason: `old app archive${untouched}` };
  if (path.includes("/MobileSync/Backup/")) return { verdict: "unused", reason: `iphone or ipad backup${untouched}` };
  if (ARCHIVES.has(ext) && path.includes("/Downloads/")) return { verdict: "unused", reason: `downloaded archive${untouched}` };
  if (SCREEN_CAPTURE.test(name) && since !== null && since > 14 * DAY)
    return { verdict: "unused", reason: `screen capture from ${ago(since)}` };
  if (lower === "windows.old" && item.dir)
    return { verdict: "unused", reason: "previous windows install · disk cleanup in windows removes it" };

  // Things a tool owns; deleting by hand breaks the tool.
  if (lower === "ext4.vhdx" || /\/Packages\/[^/]*(CanonicalGroupLimited|TheDebianProject|KaliLinux|SUSE)[^/]*\/LocalState$/i.test(path))
    return { verdict: "system", reason: "wsl's linux disk · wsl --manage <distro> --set-sparse true lets it give space back" };
  if (lower === "docker.raw" || lower === "docker_data.vhdx" || path.includes("/com.docker.docker/"))
    return { verdict: "system", reason: "docker's disk · shrink it with docker system prune" };
  if (path.includes("/.ollama/models")) return { verdict: "system", reason: "local ai models · remove with ollama rm" };
  if (path.startsWith("/opt/homebrew") || path.startsWith("/usr/local/Cellar") || path.startsWith("/home/linuxbrew/"))
    return { verdict: "system", reason: "homebrew manages this · brew cleanup removes old versions" };
  if (/^\/var\/lib\/docker(\/|$)|\/\.local\/share\/docker(\/|$)/.test(path))
    return { verdict: "system", reason: "docker's images and volumes · shrink them with docker system prune" };
  if (/^\/var\/lib\/containers(\/|$)|\/\.local\/share\/containers(\/|$)/.test(path))
    return { verdict: "system", reason: "podman's images · shrink them with podman system prune" };
  if (/^\/var\/lib\/flatpak(\/|$)|\/\.local\/share\/flatpak(\/|$)/.test(path))
    return { verdict: "system", reason: "flatpak manages this · flatpak uninstall --unused removes leftovers" };
  if (/^\/var\/lib\/snapd(\/|$)/.test(path))
    return { verdict: "system", reason: "snap manages this · snap remove --revision drops old versions" };
  if (/^\/var\/lib\/libvirt(\/|$)/.test(path))
    return { verdict: "system", reason: "virtual machines · remove them in virt-manager" };
  if (IS_LINUX && /^\/(opt|usr\/local)(\/|$)/.test(path))
    return { verdict: "system", reason: "installed software · uninstall it with your package manager" };

  // Nothing about the name says junk; fall back to how long it has sat there.
  if (usage?.kind === "running") return { verdict: "yours", reason: "running now · quit it before removing it" };
  if (since !== null && usage) {
    if (since > 365 * DAY) return { verdict: "unused", reason: idleText(usage, since) };
    if (since > 180 * DAY && (ext === ".app" || category === "movies" || path.includes("/Downloads/")))
      return { verdict: "unused", reason: idleText(usage, since) };
    // An app nobody has opened in a few months, which was not just installed.
    if (usage.kind === "installed" && ext === ".app" && since > 90 * DAY) return { verdict: "unused", reason: idleText(usage, since) };
    const what = usage.kind === "used" ? "last active" : usage.kind;
    return { verdict: "yours", reason: `${what} ${ago(since)}` };
  }
  return { verdict: "yours", reason: "" };
}
