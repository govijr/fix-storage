# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Windows support (Windows 10 and 11) for the text modes, installed with `npm install -g`: `fix-storage` prints the summary, and `--plain`, `--json`, `--drives` and `--demo` work. Categories follow Windows: `Program Files`, Store apps and `AppData` under Apps; WSL and Docker disks under Developer; the folders Windows says Documents, Downloads and Pictures are (OneDrive included); `Temp`, npm, pip, NuGet, browser and graphics caches. The Recycle Bin lists items by the names they had. Sizes match File Explorer's, and each local drive gets its own scan, measured from Windows' directory listings (a full scan of `C:` in well under a minute). The removal rules are in place for the interactive view: items go to the Recycle Bin, USB drives are look only as they have no Recycle Bin, and Windows' own folders, installed programs, stored passwords and keys and `NTUSER.DAT` are never removed.
- The interactive view on Windows: the same interface as on macOS, drawn by fix-storage's own character renderer because the graphics runtime has no Windows build, with the disk meter in real pixels (Sixel) in Windows Terminal 1.22+ and WezTerm and as a bar of colored cells elsewhere. Keyboard and mouse both work, and removed items go to the Recycle Bin.

## [0.2.0] - 2026-12-16

### Added

- Two new views, switched with `t` or picked at start with `--view galaxy|map`. The galaxy draws the disk as a river of stardust: the full height is the drive's capacity, each category a band as thick as its share, a strand per folder, junk glittering, free space the sky above. The treemap shows every folder as a block of flickering glyph dots. Clearing makes what you removed thin out or fall away while a dot-matrix counter shows the space freed.
- The interface follows the terminal's colors, light or dark. `--theme light|dark` overrides it.
- Undo: `u` (or `fix-storage --undo`) puts the last thing moved to the Trash back where it was, from this run or an earlier one, until the Trash is emptied. Each removal is kept as a receipt of where every piece was and where it went.
- An activity log of scans, removals, undos and failures: `~/Library/Logs/fix-storage/activity.log` on macOS, `~/.local/state/fix-storage/activity.log` on Linux. It rotates at 1 MB.
- Removing a Mac app takes the files it left in `~/Library` with it (preferences, caches, containers, saved state, support folders). They are listed before the second press, go to the Trash with the app, and come back with it on undo. Matching is strict: the exact bundle identifier or app name, or the identifier extended at a dot. Apple's apps and anything another installed app could own are left alone.

### Changed

- Better "unused" for Mac apps. A running app is never labelled unused and cannot be removed until you quit it. An app that has written to its own Library files more recently than Spotlight says it was opened (common for apps that start at login) is dated by that. An app never opened says so, with when it was installed.
- Reduced Galaxy rendering traffic and stopped redraws when the view is idle, improving responsiveness.

### Added

- Homebrew: `brew install govijr/tap/fix-storage`.
- Linux support (x86_64 and arm64). Categories follow Linux conventions (XDG folders, Flatpak, Snap, `~/.local/share`, `~/.config`, `~/.cache`), System data lists where it is (`/usr`, package caches, the journal, crash dumps, swap) with the command that shrinks each, and removed items go to the freedesktop.org trash, so the file manager can put them back.
- Multiple drives on Linux: every mounted drive can be scanned on its own. `v` or `1`–`9` switch drives, `--drive` picks one at start, and `--drives` lists them along with partitions that are not mounted. A drive mounted twice (a bind mount, btrfs subvolumes) is measured once, and another drive mounted inside a folder is not counted in it.
- Dual boot: a mounted Windows partition, another Linux install, or an EFI/boot partition is shown look only, with Windows-aware labels (`hiberfil.sys`, `pagefile.sys`, `WinSxS`, `Windows.old`, Windows Update downloads). A read-only NTFS mount says Windows may be hibernated (fast startup).

### Fixed

- The installer now checks the downloaded package against the release's published `.sha256` and stops on a mismatch.
- On Linux, the graphics view no longer fails without explanation. On Ubuntu 23.10 and later, the first run explains the one-time AppArmor profile its sandbox needs and asks before using `sudo`. If you say no, run it as root, or the runtime is missing, you get the text summary and the command that fixes it.
- The installer works on Linux: it checks with `sha256sum`, needs `unzip`, and unpacks the graphics runtime on the same filesystem as the install, so a tmpfs `/tmp` no longer breaks it.

## [0.1.0] - 2026-11-14

### Added

- Interactive disk view with a live dot-matrix meter, a category list and a folder browser you can dive into at any depth.
- Culprit finder: shows which nested folder or file holds most of a folder's space; `g` jumps straight to it.
- Labels on every item (`junk`, `unused`, `system`) with a one-line reason, plus a filter (`f`) to show only junk and unused.
- Last-used ages from Spotlight's last-opened dates, falling back to modification time.
- Reveal in Finder, move to Trash, and delete for good (caches and Trash only), each behind a second keypress.
- One-step clearing of caches and emptying the Trash.
- `--dry-run`, `--demo`, `--plain` and `--json` modes.
- `curl | sh` installer with `--version` and `--uninstall`.

[Unreleased]: https://github.com/govijr/fix-storage/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/govijr/fix-storage/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/govijr/fix-storage/releases/tag/v0.1.0
