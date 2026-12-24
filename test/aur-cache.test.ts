import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cannotRemove } from "../src/core/browse";
import { classify } from "../src/core/classify";
import { clean, plan } from "../src/core/clean";
import { MAC_DRIVE, mountOf, readMounts } from "../src/core/drives";
import { layoutFor } from "../src/core/layout";
import { measure, startScan } from "../src/core/scan";

for (const folder of [".cache", "custom cache"]) {
  test.skipIf(process.platform !== "linux")(`AUR worktrees survive cache cleanup in ${folder}`, async () => {
    const home = await fs.mkdtemp(join(tmpdir(), "fix-storage-aur-"));
    const cache = join(home, folder);
    const previous = process.env.XDG_CACHE_HOME;
    try {
      if (folder === ".cache") delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = cache;
      const yay = join(cache, "yay");
      const paru = join(cache, "paru");
      const ordinary = join(cache, "yay-extra");
      const recipes = [join(yay, "pkg"), join(paru, "clone", "pkg")];
      for (const path of [...recipes, ordinary]) {
        await fs.mkdir(path, { recursive: true });
        await fs.writeFile(join(path, "PKGBUILD"), Buffer.alloc(16384, 1));
      }

      const mount = mountOf(home, readMounts())!;
      const layout = await layoutFor({ ...MAC_DRIVE, id: mount.id, mounts: [mount], mount: mount.point }, home);
      // Restrict both the scan and the real cleanup to this temporary directory.
      layout.roots = layout.roots.filter((root) => root.path === cache);
      expect(layout.roots).toHaveLength(1);
      const scan = await startScan(layout, () => {}).done;
      expect(scan.items.system.map((i) => i.path).sort()).toEqual([paru, yay]);
      expect(scan.items.caches.map((i) => i.path)).toEqual([ordinary]);
      expect(scan.sizes.caches).toBe(scan.items.caches[0].size);
      if (folder === ".cache") expect(classify(scan.items.system[0], "system").reason).toContain("aur");
      const items = await plan("caches", scan.items.caches, layout);
      expect(items.map((i) => i.path)).toEqual([ordinary]);
      expect(cannotRemove(ordinary, layout)).toBeNull();
      for (const path of [yay, paru, ...recipes]) expect(cannotRemove(path, layout)).toContain("AUR");
      const alias = { ...layout, canonical: (path: string) => path.replace("/alias", cache) };
      expect(cannotRemove("/alias/yay/pkg", alias)).toContain("AUR");

      const stale = [yay, ...recipes].map((path) => ({ path, size: 100 }));
      const dry = await clean("caches", [...items, ...stale], layout, { dryRun: true });
      expect(dry.skipped).toEqual([yay, ...recipes]);
      expect(await fs.stat(ordinary)).toBeDefined();
      const result = await clean("caches", [...items, ...stale], layout);
      expect(result.removed).toBe(1);
      expect(result.skipped).toEqual(dry.skipped);
      expect(await measure("caches", layout)).toBe(0);
      for (const path of recipes) expect((await fs.stat(join(path, "PKGBUILD"))).size).toBe(16384);
    } finally {
      if (previous === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previous;
      await fs.rm(home, { recursive: true, force: true });
    }
  });
}
