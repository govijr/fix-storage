#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const appDir = path.resolve(__dirname, "..");

const linux = process.platform === "linux";
const windows = process.platform === "win32";
// Systems with more than one drive to choose from.
const drives = linux || windows;

const HELP = `fix-storage: see what is filling your ${drives ? "disks" : "Mac's disk"} and clear what is safe to clear.

Usage: fix-storage [options]

  (no options)   Open the interactive view. ${windows
    ? `The disk meter is drawn as an image in
                 terminals that show Sixel images (Windows Terminal 1.22 or
                 newer, WezTerm); others get a simpler one.`
    : `Needs a terminal with kitty
                 graphics (Ghostty, kitty, iTerm2, WezTerm); other terminals
                 get a simpler character view.`}
  --dry-run      Interactive view, but clearing only pretends: nothing is deleted.
  --demo         Interactive view on a made-up disk. Reads and deletes nothing.
  --plain        Print a text summary and exit. Deletes nothing.
  --json         Print the summary as JSON and exit. Deletes nothing.
  --undo         Put the last thing moved to the Trash back where it was, and
                 exit. The same as pressing u in the interactive view.
  --view <v>     Start in a view: lists (the default), galaxy or map. Press t
                 to switch views while it runs.
  --theme <t>    light or dark. By default it follows the terminal's colors.
${drives ? `  --drives       List mounted drives, and partitions that are not mounted, and exit.
  --drive <d>    Start on drive <d>: its number from --drives, its name, mount
                 point, label or device, or any path on it.
` : ""}  -h, --help     Show this help.
`;

if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(HELP);
  process.exit(0);
}

const known = new Set(["--dry-run", "--demo", "--plain", "--json", "--drives", "--undo"]);
let unknown;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--drive") {
    if (i + 1 >= args.length || args[i + 1].startsWith("--")) {
      process.stderr.write(`fix-storage: --drive needs a drive\n\n${HELP}`);
      process.exit(2);
    }
    i++;
  } else if (arg === "--view" || arg.startsWith("--view=")) {
    const value = arg === "--view" ? args[++i] : arg.slice("--view=".length);
    if (!["lists", "galaxy", "map"].includes(value)) {
      process.stderr.write(`fix-storage: --view takes lists, galaxy or map\n\n${HELP}`);
      process.exit(2);
    }
  } else if (arg === "--theme" || arg.startsWith("--theme=")) {
    const value = arg === "--theme" ? args[++i] : arg.slice("--theme=".length);
    if (!["light", "dark"].includes(value)) {
      process.stderr.write(`fix-storage: --theme takes light or dark\n\n${HELP}`);
      process.exit(2);
    }
  } else if (!known.has(arg) && !arg.startsWith("--drive=")) {
    unknown = arg;
    break;
  }
}
if (unknown) {
  process.stderr.write(`fix-storage: unknown option ${unknown}\n\n${HELP}`);
  process.exit(2);
}

function runPlain(note) {
  if (note) process.stderr.write(`fix-storage: ${note}\n\n`);
  require(path.join(appDir, "dist", "plain.js"))
    .runPlain(args)
    .catch((error) => {
      process.stderr.write(`fix-storage: ${error && error.message ? error.message : error}\n`);
      process.exit(1);
    });
}

function readSetting(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * Asks a yes/no question on the terminal; anything but y or yes is no.
 * Reads fd 0 directly and never touches process.stdin, which would switch the
 * terminal to non-blocking mode and make the read fail before anyone types.
 */
function confirm(question) {
  process.stderr.write(question);
  const answer = Buffer.alloc(64);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let read = 0;
  for (;;) {
    try {
      read = fs.readSync(0, answer, 0, answer.length, null);
      break;
    } catch (error) {
      if (!error || error.code !== "EAGAIN") return false;
      Atomics.wait(pause, 0, 0, 50);
    }
  }
  return /^\s*y(es)?\s*$/i.test(answer.toString("utf8", 0, read));
}

/**
 * The graphics view runs on a bundled chromium, whose sandbox some Linux
 * systems restrict. pixel finds the same problems, but only by failing (or by
 * asking for a sudo password without saying why). This checks first, explains,
 * and falls back to the text summary when the view cannot start.
 * Returns true when the graphics view can be launched.
 */
function linuxPreflight(pixelDir) {
  const dist = path.join(pixelDir, "electron", "dist");
  const electron = path.join(dist, "pixel");
  if (!fs.existsSync(path.join(dist, ".zenbu-electron-sha256"))) {
    runPlain(
      "the graphics runtime is not installed, so here is the text summary instead.\n" +
        "Reinstall to fetch it (it downloads during install):\n" +
        "  curl -fsSL https://raw.githubusercontent.com/govijr/fix-storage/main/install.sh | sh",
    );
    return false;
  }
  if (process.getuid && process.getuid() === 0) {
    runPlain(
      "the graphics view does not run as root, so here is the text summary instead.\n" +
        "Run fix-storage as yourself, without sudo: it measures your own files, and counts\n" +
        "folders only root can read under System data.",
    );
    return false;
  }

  const helper = fs.statSync(path.join(dist, "chrome-sandbox"), { throwIfNoEntry: false });
  if (helper && helper.uid === 0 && (helper.mode & 0o4000) !== 0) return true;

  let resolved = electron;
  try {
    resolved = fs.realpathSync(electron);
  } catch {}
  const slug = crypto.createHash("sha256").update(resolved).digest("hex").slice(0, 12);
  const profile = `/etc/apparmor.d/pixel-${slug}`;
  if ((readSetting(profile) || "").includes(resolved)) return true;

  if (readSetting("/proc/sys/user/max_user_namespaces") === "0" || readSetting("/proc/sys/kernel/unprivileged_userns_clone") === "0") {
    runPlain(
      "this system turns off user namespaces, which the graphics view's sandbox needs,\n" +
        "so here is the text summary instead. To allow them:\n" +
        "  sudo sysctl -w user.max_user_namespaces=15000 kernel.unprivileged_userns_clone=1",
    );
    return false;
  }

  if (readSetting("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1") {
    const script = path.join(pixelDir, "scripts", "apparmor.sh");
    const command = `sudo bash ${script} ${resolved}`;
    process.stderr.write(
      "fix-storage: one-time setup for the graphics view.\n\n" +
        "Its bundled chromium sandbox needs user namespaces, which this system (Ubuntu 23.10\n" +
        `and later) allows only for programs with an AppArmor profile. This writes one, for\n` +
        `fix-storage's own copy of chromium only, at ${profile}.\n` +
        "It needs sudo once; later runs need nothing.\n\n",
    );
    if (require("node:tty").isatty(0) && confirm("Set it up now? [y/N] ")) {
      process.stderr.write("\n");
      const setup = spawnSync("bash", [script, resolved], { stdio: "inherit" });
      if (setup.status === 0) return true;
      runPlain(`the setup did not finish, so here is the text summary instead. To retry:\n  ${command}`);
      return false;
    }
    runPlain(`skipped. Here is the text summary instead. To set it up later:\n  ${command}`);
    return false;
  }
  return true;
}

if (args.includes("--plain") || args.includes("--json") || args.includes("--drives") || args.includes("--undo") || !process.stdout.isTTY) {
  runPlain();
} else if (windows) {
  // pixel has no Windows build; fix-storage draws the same interface itself.
  require(path.join(appDir, "dist", "main.js"));
} else {
  const pixel = require.resolve("@zenbu-labs/pixel/package.json", { paths: [appDir] });
  const pixelDir = path.dirname(pixel);
  if (!linux || linuxPreflight(pixelDir)) {
    const bin = path.join(pixelDir, "dist", "bin.js");
    const result = spawnSync(process.execPath, [bin, appDir, "--", ...args], { stdio: "inherit" });
    const status = result.status === null ? 1 : result.status;
    if (status !== 0 && status !== 130 && linux) {
      process.stderr.write(
        "fix-storage: the graphics view stopped. If it keeps failing, `fix-storage --plain`\n" +
          "prints the same summary as text; a bug report with the log above helps:\n" +
          "  https://github.com/govijr/fix-storage/issues\n",
      );
    }
    process.exit(status);
  }
}
