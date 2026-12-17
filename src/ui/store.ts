import { basename, join, sep } from "node:path";
import { CATEGORIES, CATEGORY, CLEARABLE, type CategoryId } from "../core/categories";
import { classify, type Label, type Usage } from "../core/classify";
import {
  cannotRemove,
  demoCulprit,
  demoUsage,
  findCulprit,
  forgetAllSizes,
  forgetSizes,
  usage as lookUpUsage,
  type Culprit,
  deleteForGood,
  deletesForGood,
  demoChildren,
  listFolder,
  moveToTrash,
  reveal,
  trashPathFor,
  type ListHandle,
} from "../core/browse";
import { findLeftovers, forgetApps, isRunning } from "../core/apps";
import { clean, plan, type Clearable } from "../core/clean";
import { Journal, type Moved } from "../core/journal";
import { demoDrives, demoLayout, demoPlan, startDemoScan } from "../core/demo";
import { listDrives, pickDrive, type Drive, type Partition } from "../core/drives";
import { size, tilde } from "../core/format";
import { layoutFor, type Layout } from "../core/layout";
import { byOs, FILE_MANAGER, IS_MAC, OS_NAME, TRASH } from "../core/platform";
import { diskSpace, emptySnapshot, measure, startScan, unmeasuredBytes, type Item, type ScanHandle, type ScanSnapshot } from "../core/scan";
import { isRecycled } from "../core/windows";

export interface Action {
  id: Clearable;
  /** Path being removed right now. */
  current: string;
}

/** Which side of the screen the arrow keys move in. */
export type Pane = "sidebar" | "list";

/** What fills the lower half: the category and folder lists, the disk as a river of stardust, or as a treemap. */
export type View = "lists" | "galaxy" | "map";
export const VIEWS: View[] = ["lists", "galaxy", "map"];

/** A folder opened inside the detail pane. */
export interface Level {
  path: string;
  size: number;
}

export interface AppState {
  /** Mounted drives; one on a Mac. */
  drives: Drive[];
  /** Index of the drive on screen. */
  drive: number;
  /** How the drive on screen is measured; null while it is being worked out. */
  layout: Layout | null;
  /** Partitions with files on them that are not mounted. */
  unmounted: Partition[];
  scan: ScanSnapshot;
  /** Category shown in the detail pane. */
  selected: CategoryId;
  /** Category under the pointer in the bar or sidebar. */
  hover: CategoryId | null;
  pane: Pane;
  /** Highlighted row in the detail list. */
  row: number;
  /** Folders opened below the category, outermost first. */
  stack: Level[];
  /** Contents of the innermost opened folder. */
  children: Item[];
  /** True while the opened folder is still being measured. */
  listing: boolean;
  /** Category-wide clearing in progress. */
  action: Action | null;
  /**
   * What is waiting for a second press: a category to clear, or one item to
   * remove. For a Mac app, the files it left in ~/Library go with it;
   * "pending" while they are being found.
   */
  confirm: { kind: "category"; id: Clearable } | { kind: "item"; path: string; leftovers?: Item[] | "pending" } | null;
  /** Item being moved or deleted right now. */
  removing: string | null;
  /** Estimated bytes cleared since the app started. */
  freed: number;
  /** One line about the last action, shown until the next one. */
  note: string | null;
  /** When each listed item was last opened or changed, by path. */
  usage: Record<string, Usage>;
  /** Where the space inside each folder is, by path; "pending" while it is being measured. */
  culprits: Record<string, Culprit | "pending">;
  /** Show only things labelled junk or unused. */
  junkOnly: boolean;
  view: View;
}

export interface Options {
  demo: boolean;
  dryRun: boolean;
  /** Drive to open first: a number, name, mount point or any path on it. */
  drive?: string;
  view?: View;
}

type Listener = () => void;

/** Sizes below this are not worth a suggestion. */
const WORTH_CLEARING = 50e6;
/** Longest list the detail pane draws. */
export const MAX_ROWS = 150;

export class Store {
  private state: AppState = {
    drives: [],
    drive: 0,
    layout: null,
    unmounted: [],
    scan: emptySnapshot(),
    selected: CATEGORIES[0].id,
    hover: null,
    pane: "sidebar",
    row: 0,
    stack: [],
    children: [],
    listing: false,
    action: null,
    confirm: null,
    removing: null,
    freed: 0,
    note: null,
    usage: {},
    culprits: {},
    junkOnly: false,
    view: "lists",
  };
  private listeners = new Set<Listener>();
  private scanHandle: ScanHandle | null = null;
  private listHandle: ListHandle | null = null;
  private confirmTimer: NodeJS.Timeout | null = null;
  private culpritHandle: ListHandle | null = null;
  private culpritQueue: Item[] = [];
  private usagePending = new Set<string>();
  private enrichScheduled = false;
  /** Finished scans by drive, so switching back to a drive is instant. */
  private scans = new Map<string, ScanSnapshot>();
  /** Bumped on every drive load, so a slow one that was overtaken is dropped. */
  private loads = 0;
  /** Receipts for undo, and the activity log. */
  readonly journal = new Journal();

  constructor(readonly options: Options) {
    if (options.view) this.state = { ...this.state, view: options.view };
  }

  /** Steps through the lists, the tree and the treemap. */
  cycleView(step = 1) {
    const index = VIEWS.indexOf(this.state.view);
    this.set({ view: VIEWS[(index + step + VIEWS.length) % VIEWS.length] });
  }

  get = (): AppState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<AppState>) {
    const before = this.state;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    if (
      before.selected !== this.state.selected ||
      before.stack !== this.state.stack ||
      before.children !== this.state.children ||
      before.row !== this.state.row ||
      before.scan.phase !== this.state.scan.phase ||
      before.junkOnly !== this.state.junkOnly
    ) {
      this.scheduleEnrich();
    }
  }

  // ---- labels, last-used dates and culprits ---------------------------------

  /** What an item probably is, and why. */
  label(item: Item, state: AppState = this.state): Label {
    return classify(item, state.selected, state.usage[item.path]);
  }

  toggleJunkOnly() {
    this.clearConfirm();
    this.set({ junkOnly: !this.state.junkOnly, row: 0 });
  }

  /** Fetches dates and culprits for whatever just came on screen, once things settle. */
  private scheduleEnrich() {
    if (this.enrichScheduled) return;
    this.enrichScheduled = true;
    setTimeout(() => {
      this.enrichScheduled = false;
      this.enrich();
    }, 120);
  }

  private enrich() {
    const { scan, listing, row } = this.state;
    if (scan.phase !== "done" && this.state.stack.length === 0) return;
    const all = this.allEntries().slice(0, MAX_ROWS);

    // Last-used dates for every visible row.
    const missing = all.map((i) => i.path).filter((p) => !(p in this.state.usage) && !this.usagePending.has(p));
    if (missing.length > 0) {
      if (this.options.demo) {
        const usage = { ...this.state.usage };
        for (const p of missing) usage[p] = demoUsage(p);
        this.set({ usage });
      } else {
        for (const p of missing) this.usagePending.add(p);
        void lookUpUsage(missing).then((found) => {
          for (const p of missing) this.usagePending.delete(p);
          this.set({ usage: { ...this.state.usage, ...Object.fromEntries(found) } });
        });
      }
    }

    // Culprits: the highlighted folder first, then the biggest few on screen.
    if (listing) return;
    const entries = this.entries();
    const wanted = [entries[row], ...entries.filter((i) => i.dir).slice(0, 4)].filter(
      (i): i is Item => !!i && !!i.dir && !(i.path in this.state.culprits),
    );
    const seen = new Set<string>();
    this.culpritQueue = wanted.filter((i) => (seen.has(i.path) ? false : (seen.add(i.path), true)));
    this.nextCulprit();
  }

  private nextCulprit(): void {
    if (this.culpritHandle) return;
    const item = this.culpritQueue.shift();
    if (!item) return;
    if (item.path in this.state.culprits) return this.nextCulprit();
    this.set({ culprits: { ...this.state.culprits, [item.path]: "pending" } });
    const finish = (culprit: Culprit) => {
      this.culpritHandle = null;
      this.set({ culprits: { ...this.state.culprits, [item.path]: culprit } });
      this.nextCulprit();
    };
    if (this.options.demo) {
      const category = this.state.selected;
      const depth = this.state.stack.length + 1;
      const timer = setTimeout(() => finish(demoCulprit(category, item.path, item.size, depth)), 350);
      this.culpritHandle = { cancel: () => clearTimeout(timer) };
      return;
    }
    this.culpritHandle = findCulprit(item.path, finish);
  }

  /** Stops measuring culprits that are no longer on screen. */
  private dropCulpritWork() {
    this.culpritQueue = [];
    if (this.culpritHandle) {
      this.culpritHandle.cancel();
      this.culpritHandle = null;
      const culprits = { ...this.state.culprits };
      for (const [path, value] of Object.entries(culprits)) if (value === "pending") delete culprits[path];
      this.state = { ...this.state, culprits };
    }
  }

  /** Opens every folder on the way to the highlighted folder's culprit and lands on it. */
  goToCulprit(row = this.state.row) {
    const item = this.entries()[row];
    const culprit = item ? this.state.culprits[item.path] : undefined;
    if (!item || !culprit || culprit === "pending" || culprit.chain.length === 0 || this.state.removing) return;
    this.listHandle?.cancel();
    this.dropCulpritWork();
    this.clearConfirm();
    const path = [item, ...culprit.chain];
    const last = path[path.length - 1];
    // Land in the folder that holds the culprit, with the culprit highlighted.
    const target = path[path.length - 2];
    const above = path.slice(0, path.length - 2).map((i) => ({ path: i.path, size: i.size }));
    this.set({ stack: [...this.state.stack, ...above] });
    this.openItem(target, last.path);
  }

  /** True when nothing is deleted for real. */
  get pretend(): boolean {
    return this.options.demo || this.options.dryRun;
  }

  // ---- scanning ------------------------------------------------------------

  /** Lists the drives again and measures the one on screen from scratch. */
  rescan() {
    if (this.state.action || this.state.removing) return;
    this.stopWork();
    forgetAllSizes();
    this.scans.clear();
    this.set({ scan: emptySnapshot(), note: null, stack: [], children: [], listing: false, row: 0, culprits: {}, usage: {} });
    forgetApps();
    const current = this.state.drives[this.state.drive];
    void this.load(async () => {
      const { drives, unmounted } = this.options.demo ? { drives: demoDrives(), unmounted: [] } : await listDrives();
      const keep = current ? drives.findIndex((d) => d.id === current.id) : -1;
      const asked = pickDrive(this.options.drive, drives);
      const note = this.options.drive && !asked && !current ? `No drive matches ${this.options.drive}.` : this.state.note;
      this.set({ drives, unmounted, drive: keep >= 0 ? keep : Math.max(0, drives.indexOf(asked ?? drives[0])), note });
    });
  }

  private stopWork() {
    this.scanHandle?.cancel();
    this.scanHandle = null;
    this.listHandle?.cancel();
    this.clearConfirm();
    this.dropCulpritWork();
  }

  /** Works out the drive's layout, then shows its last scan or measures it. */
  private async load(before?: () => Promise<void>) {
    const ticket = ++this.loads;
    this.set({ layout: null });
    await before?.();
    const drive = this.state.drives[this.state.drive];
    if (ticket !== this.loads || !drive) return;
    const layout = this.options.demo ? demoLayout(drive) : await layoutFor(drive);
    if (ticket !== this.loads) return;
    this.set({ layout });
    const cached = this.scans.get(drive.id);
    if (cached) {
      this.set({ scan: cached });
      return;
    }
    const start = this.options.demo ? startDemoScan : startScan;
    if (!this.pretend) void this.journal.log("scan", drive.mount);
    const handle = start(layout, (scan) => {
      if (this.scanHandle !== handle) return;
      if (scan.phase === "done") this.scans.set(drive.id, scan);
      this.set({ scan });
    });
    this.scanHandle = handle;
  }

  /** Shows another drive: by index, or relative to this one with step. */
  setDrive(index: number) {
    const { drives, drive, action, removing } = this.state;
    if (action || removing || drives.length < 2) return;
    const next = ((index % drives.length) + drives.length) % drives.length;
    if (next === drive) return;
    // Keep what the current drive's scan knows, deletions included.
    if (this.state.scan.phase === "done") this.scans.set(drives[drive].id, this.state.scan);
    this.stopWork();
    this.set({ drive: next, scan: emptySnapshot(), note: null, stack: [], children: [], listing: false, row: 0, pane: "sidebar" });
    void this.load();
  }

  nextDrive(step = 1) {
    this.setDrive(this.state.drive + step);
  }

  // ---- moving around -------------------------------------------------------

  setHover(hover: CategoryId | null) {
    if (hover !== this.state.hover) this.set({ hover });
  }

  /** Shows a category in the detail pane, back at its top level. */
  select(id: CategoryId, pane: Pane = this.state.pane) {
    if (id === this.state.selected && this.state.stack.length === 0) {
      if (pane !== this.state.pane) this.set({ pane });
      return;
    }
    this.listHandle?.cancel();
    this.dropCulpritWork();
    this.clearConfirm();
    this.set({ selected: id, stack: [], children: [], listing: false, row: 0, pane });
  }

  moveCategory(delta: number) {
    const index = CATEGORIES.findIndex((c) => c.id === this.state.selected);
    const next = CATEGORIES[Math.max(0, Math.min(CATEGORIES.length - 1, index + delta))];
    this.select(next.id, "sidebar");
  }

  setPane(pane: Pane) {
    if (pane === "list" && this.entries().length === 0) return;
    if (pane !== this.state.pane) this.set({ pane });
  }

  /** What the detail pane lists right now. */
  entries(state: AppState = this.state): Item[] {
    const list = this.allEntries(state);
    return list.length > MAX_ROWS ? list.slice(0, MAX_ROWS) : list;
  }

  /** Every entry, including those past the drawing limit. */
  allEntries(state: AppState = this.state): Item[] {
    const list = state.stack.length === 0 ? state.scan.items[state.selected] : state.children;
    if (!state.junkOnly) return list;
    return list.filter((item) => {
      const { verdict } = this.label(item, state);
      return verdict === "junk" || verdict === "unused";
    });
  }

  /** Bytes in the current list labelled junk, and labelled unused. */
  reclaimable(state: AppState = this.state): { junk: number; unused: number } {
    const list = state.stack.length === 0 ? state.scan.items[state.selected] : state.children;
    let junk = 0;
    let unused = 0;
    for (const item of list) {
      const { verdict } = this.label(item, state);
      if (verdict === "junk") junk += item.size;
      else if (verdict === "unused") unused += item.size;
    }
    return { junk, unused };
  }

  /** Size of whatever the detail pane is looking at. */
  scopeSize(state: AppState = this.state): number {
    const top = state.stack[state.stack.length - 1];
    return top ? top.size : state.scan.sizes[state.selected];
  }

  moveRow(delta: number) {
    const count = this.entries().length;
    if (count === 0) return;
    const row = Math.max(0, Math.min(count - 1, this.state.row + delta));
    if (row !== this.state.row) {
      this.clearConfirm();
      this.set({ row });
    }
  }

  setRow(row: number) {
    if (row !== this.state.row) this.clearConfirm();
    this.set({ row, pane: "list" });
  }

  /** Opens the highlighted folder and measures what is inside. */
  open(row = this.state.row) {
    const item = this.entries()[row];
    if (!item || !item.dir || this.state.removing) return;
    this.listHandle?.cancel();
    this.dropCulpritWork();
    this.clearConfirm();
    const stack = [...this.state.stack, { path: item.path, size: item.size }];

    if (this.options.demo) {
      this.set({
        stack,
        children: demoChildren(this.state.selected, item.path, item.size, stack.length),
        listing: false,
        row: 0,
        pane: "list",
        note: null,
      });
      return;
    }

    this.set({ stack, children: [], listing: true, row: 0, pane: "list", note: null });
    const handle = listFolder(
      item.path,
      (children, done) => {
        if (this.listHandle !== handle) return;
        this.set({ children, listing: !done });
      },
      this.state.layout?.foreign,
    );
    this.listHandle = handle;
  }

  /** Goes up one folder; from the category's top level, back to the sidebar. */
  back() {
    this.clearConfirm();
    const { stack } = this.state;
    if (stack.length === 0) {
      this.set({ pane: "sidebar" });
      return;
    }
    this.listHandle?.cancel();
    this.dropCulpritWork();
    const left = stack[stack.length - 1];
    const rest = stack.slice(0, -1);
    if (rest.length === 0) {
      const row = Math.max(0, this.state.scan.items[this.state.selected].findIndex((i) => i.path === left.path));
      this.set({ stack: [], children: [], listing: false, row });
      return;
    }
    // Measure the parent again and land on the folder we just left.
    const parent = rest[rest.length - 1];
    this.set({ stack: rest.slice(0, -1) });
    this.openItem({ path: parent.path, size: parent.size, dir: true }, left.path);
  }

  /** Opens a folder that is not necessarily in the current list. */
  private openItem(item: Item, highlight?: string) {
    const stack = [...this.state.stack, { path: item.path, size: item.size }];
    const pick = (children: Item[]) => Math.max(0, children.findIndex((c) => c.path === highlight));
    if (this.options.demo) {
      const children = demoChildren(this.state.selected, item.path, item.size, stack.length);
      this.set({ stack, children, listing: false, row: pick(children), pane: "list" });
      return;
    }
    this.set({ stack, children: [], listing: true, row: 0, pane: "list" });
    const handle = listFolder(
      item.path,
      (children, done) => {
        if (this.listHandle !== handle) return;
        this.set({ children, listing: !done, row: done ? pick(children) : this.state.row });
      },
      this.state.layout?.foreign,
    );
    this.listHandle = handle;
  }

  /** Jumps back to a level in the breadcrumb: -1 is the category itself. */
  jump(level: number) {
    const { stack } = this.state;
    if (level >= stack.length - 1) return;
    this.listHandle?.cancel();
    this.dropCulpritWork();
    this.clearConfirm();
    if (level < 0) {
      this.set({ stack: [], children: [], listing: false, row: 0 });
      return;
    }
    const target = stack[level];
    this.set({ stack: stack.slice(0, level) });
    this.openItem({ path: target.path, size: target.size, dir: true });
  }

  // ---- acting on items -----------------------------------------------------

  /** Why the highlighted item cannot be removed, or null. */
  blocked(item: Item | undefined): string | null {
    if (!item) return "Nothing selected.";
    const { layout, selected } = this.state;
    if (!layout) return "Still working out this drive.";
    if (layout.lookOnly) return layout.lookOnly.charAt(0).toUpperCase() + layout.lookOnly.slice(1) + ".";
    if (selected === "system") return byOs({ mac: "macOS manages System data.", linux: `${OS_NAME} manages System data · the label says how to shrink it.`, windows: `${OS_NAME} manages System data · the label says how to shrink it.` });
    if (this.options.demo) return null;
    if (this.state.usage[item.path]?.kind === "running") return `Quit ${basename(item.path, ".app")} first.`;
    return cannotRemove(item.path, layout);
  }

  async reveal(row = this.state.row) {
    const item = this.entries()[row];
    if (!item) return;
    if (this.options.demo) {
      this.set({ note: `Demo: would show ${tilde(item.path)} in ${FILE_MANAGER}.` });
      return;
    }
    try {
      await reveal(item.path);
      this.set({ note: `Showing ${basename(item.path)} in ${FILE_MANAGER}.` });
    } catch {
      this.set({ note: `Could not show ${tilde(item.path)} in ${FILE_MANAGER}.` });
    }
  }

  /** First press arms, second press within a few seconds removes. */
  removeItem(row = this.state.row) {
    const { state } = this;
    if (state.action || state.removing || state.scan.phase !== "done") return;
    const item = this.entries()[row];
    const reason = this.blocked(item);
    if (reason) {
      this.set({ note: reason });
      return;
    }
    if (state.confirm?.kind === "item" && state.confirm.path === item.path) {
      const { leftovers } = state.confirm;
      if (leftovers === "pending") {
        this.set({ note: "Still looking for what this app left behind…" });
        return;
      }
      this.clearConfirm();
      void this.runRemove(item, leftovers ?? []);
      return;
    }
    const app = IS_MAC && item.path.endsWith(".app") && !deletesForGood(state.selected);
    this.arm({ kind: "item", path: item.path, ...(app ? { leftovers: "pending" as const } : {}) });
    if (row !== state.row) this.set({ row, pane: "list" });
    if (app) void this.lookForLeftovers(item);
  }

  /** Finds the files an app left in ~/Library, while its removal waits for the second press. */
  private async lookForLeftovers(app: Item) {
    const found = this.options.demo ? demoLeftovers(app.path) : await findLeftovers(app.path).catch(() => [] as Item[]);
    const layout = this.state.layout;
    const removable = found.filter((i) => this.options.demo || (layout && !cannotRemove(i.path, layout)));
    const { confirm } = this.state;
    if (confirm?.kind !== "item" || confirm.path !== app.path) return;
    // Give the person time to read the list before the confirmation runs out.
    this.arm({ kind: "item", path: app.path, leftovers: removable }, 8000);
  }

  /** Category whose folders hold a path: the innermost root that contains it. */
  private categoryOf(path: string): CategoryId | null {
    let best: { length: number; category: CategoryId } | null = null;
    for (const root of this.state.layout?.roots ?? []) {
      if ((path.startsWith(root.path + sep) || path === root.path) && (!best || root.path.length > best.length)) {
        best = { length: root.path.length, category: root.category };
      }
    }
    return best?.category ?? null;
  }

  /** Puts back the last thing moved to the Trash, from this run or an earlier one. */
  async undo() {
    if (this.state.action || this.state.removing) return;
    if (this.pretend) {
      this.set({ note: this.options.demo ? "Demo: nothing was really removed, so there is nothing to undo." : "Dry run: nothing was really removed, so there is nothing to undo." });
      return;
    }
    this.clearConfirm();
    this.set({ note: "Putting it back…" });
    const result = await this.journal.undo().catch((e: unknown) => {
      this.set({ note: `Could not undo: ${e instanceof Error ? e.message : String(e)}` });
      return undefined;
    });
    if (result === undefined) return;
    if (result === null) {
      this.set({ note: `Nothing to undo: nothing moved to the ${TRASH} is on record.` });
      return;
    }
    const { receipt, restored, missing, failed } = result;
    const parts: string[] = [];
    if (restored.length > 0) {
      const bytes = restored.reduce((sum, m) => sum + m.size, 0);
      parts.push(`Put back ${receipt.title} (${size(bytes)}).`);
    }
    if (missing.length > 0) parts.push(`${missing.length} ${missing.length === 1 ? "piece is" : "pieces are"} no longer in the ${TRASH}.`);
    if (failed.length > 0) parts.push(`${failed.length} could not come back: ${failed[0].reason}.`);
    if (restored.length > 0) this.rescan();
    this.set({ note: parts.join(" ") || "Nothing came back." });
  }

  private async runRemove(item: Item, leftovers: Item[] = []) {
    const category = this.state.selected;
    const layout = this.state.layout;
    if (!layout) return;
    const forGood = deletesForGood(category);
    if (IS_MAC && !this.options.demo && item.path.endsWith(".app") && (await isRunning(item.path))) {
      this.set({ note: `${basename(item.path, ".app")} is running. Quit it first.` });
      return;
    }
    this.set({ removing: item.path, note: null });

    // What went where, for the receipt and for updating the lists.
    const gone: Array<{ item: Item; category: CategoryId; trashed: string | null }> = [];
    const moved: Moved[] = [];
    try {
      let trashed: string | null = null;
      if (this.pretend) await new Promise((done) => setTimeout(done, 450));
      else if (forGood) await deleteForGood(item.path, category);
      else trashed = await moveToTrash(item.path, layout);
      gone.push({ item, category, trashed });
      moved.push({ from: item.path, to: trashed, size: item.size, dir: item.dir });
    } catch (e) {
      const short = (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 120);
      if (!this.pretend) void this.journal.log("failed", item.path, short);
      this.set({ removing: null, note: `Could not remove ${basename(item.path)}${short ? `: ${short}` : "."}` });
      return;
    }

    // An app's leftovers always go to the Trash, so undo can bring them back too.
    let skipped = 0;
    for (const extra of leftovers) {
      const where = this.categoryOf(extra.path) ?? category;
      if (this.pretend) {
        gone.push({ item: extra, category: where, trashed: null });
        continue;
      }
      try {
        if (cannotRemove(extra.path, layout)) throw new Error("protected");
        const trashed = await moveToTrash(extra.path, layout);
        gone.push({ item: extra, category: where, trashed });
        moved.push({ from: extra.path, to: trashed, size: extra.size, dir: extra.dir });
      } catch (e) {
        skipped++;
        void this.journal.log("failed", extra.path, e instanceof Error ? e.message.split("\n")[0] : String(e));
      }
    }
    const count = gone.length - 1;
    const title = count > 0 ? `${basename(item.path)} and ${count} ${count === 1 ? "leftover" : "leftovers"}` : basename(item.path);
    const total = gone.reduce((sum, g) => sum + g.item.size, 0);
    if (!this.pretend) await this.journal.record(forGood ? "deleted" : "moved", title, moved);

    if (this.options.dryRun && !this.options.demo) {
      const verb = forGood ? "delete" : "move to Trash";
      this.set({ removing: null, note: `Dry run: would ${verb} ${title} (${size(total)}).` });
      return;
    }

    let { scan, stack, children, freed } = this.state;
    let sizes = { ...scan.sizes };
    const items = { ...scan.items };
    let measured = scan.measured;
    const culprits = { ...this.state.culprits };
    for (const g of gone) {
      const path = g.item.path;
      const bytes = g.item.size;
      // Anything measured above or inside it is out of date now.
      forgetSizes(path);
      for (const key of Object.keys(culprits)) if (key === path || path.startsWith(key + sep)) delete culprits[key];

      // Take it out of every list that holds it, and shrink the folders above it.
      const drop = (list: Item[]) => list.filter((i) => i.path !== path);
      const shrink = (list: Item[]) => list.map((i) => (path.startsWith(i.path + sep) ? { ...i, size: Math.max(0, i.size - bytes) } : i));
      const before = sizes[g.category];
      items[g.category] = shrink(drop(items[g.category]));
      sizes[g.category] = Math.max(0, before - bytes);
      stack = stack.map((level) => (path.startsWith(level.path + sep) ? { ...level, size: Math.max(0, level.size - bytes) } : level));
      if (stack.length > 0) children = shrink(drop(children));

      const taken = before - sizes[g.category];
      if (forGood && g.item === item) {
        measured -= taken;
        freed += bytes;
      } else {
        // Still on disk, only in the Trash now.
        sizes.trash += bytes;
        measured += bytes - taken;
        const shown = g.trashed ?? trashPathFor(path, layout);
        const origin = isRecycled(shown) ? path : undefined;
        items.trash = [{ path: shown, size: bytes, dir: g.item.dir, origin }, ...items.trash].sort((a, b) => b.size - a.size);
      }
    }
    this.state = { ...this.state, culprits };

    let space = scan;
    if (this.options.demo && forGood) {
      const taken = Math.min(item.size, scan.used);
      space = { ...scan, used: scan.used - taken, available: scan.available + taken };
    } else if (!this.pretend) {
      const after = await diskSpace(layout.drive);
      if (after.total > 0) space = { ...scan, ...after };
      sizes = { ...sizes, system: sizes.system + unmeasuredBytes({ ...space, measured }) - unmeasuredBytes(scan) };
    }

    const list = stack.length === 0 ? items[category] : children;
    const verb = forGood ? "Deleted" : `Moved to ${TRASH}:`;
    const prefix = this.pretend ? "Dry run, nothing changed. Would have " + (forGood ? "deleted" : `moved to ${TRASH}`) : verb;
    const after = forGood || this.pretend ? "" : " Press u to put it back.";
    const held = skipped > 0 ? ` ${skipped} ${skipped === 1 ? "leftover was" : "leftovers were"} in use and left alone.` : "";
    this.set({
      scan: { ...space, sizes, items, measured },
      stack,
      children,
      row: Math.min(this.state.row, Math.max(0, Math.min(list.length, MAX_ROWS) - 1)),
      removing: null,
      freed,
      note: `${prefix} ${title} (${size(total)}).${held}${after}`,
    });
  }

  // ---- clearing a whole category ------------------------------------------

  /** The next thing worth clearing, or null. */
  suggestion(): Clearable | null {
    const { scan, action } = this.state;
    if (action) return action.id;
    if (scan.phase !== "done") return null;
    return CLEARABLE.find((id) => scan.sizes[id] >= WORTH_CLEARING) ?? null;
  }

  canClear(id: CategoryId): id is Clearable {
    const { layout, scan } = this.state;
    return !!layout && !layout.lookOnly && (CLEARABLE as CategoryId[]).includes(id) && scan.sizes[id] >= WORTH_CLEARING;
  }

  /** First press arms the button, second press within a few seconds clears. */
  press(id: Clearable) {
    if (this.state.action || this.state.removing || this.state.scan.phase !== "done") return;
    if (this.state.confirm?.kind === "category" && this.state.confirm.id === id) {
      this.clearConfirm();
      void this.run(id);
      return;
    }
    this.arm({ kind: "category", id });
  }

  private arm(confirm: NonNullable<AppState["confirm"]>, ms = 4000) {
    this.clearConfirm();
    this.set({ confirm });
    this.confirmTimer = setTimeout(() => this.set({ confirm: null }), ms);
  }

  private clearConfirm() {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
    if (this.state.confirm) this.set({ confirm: null });
  }

  private async run(id: Clearable) {
    const layout = this.state.layout;
    if (!layout || layout.lookOnly) return;
    const original = this.state.scan;
    const dryRun = this.options.dryRun && !this.options.demo;
    const before = original.sizes[id];
    this.listHandle?.cancel();
    this.set({ action: { id, current: "" }, note: null, hover: null, selected: id, stack: [], children: [], row: 0 });

    const items = this.options.demo ? demoPlan(id, layout) : await plan(id, this.state.scan.items[id], layout);

    const onProgress = ({ path, freed }: { path: string; freed: number }) => {
      const scan = this.state.scan;
      const taken = Math.min(freed, scan.sizes[id]);
      const simulated = this.options.demo ? Math.min(taken, scan.used) : 0;
      this.set({
        action: { id, current: path },
        scan: {
          ...scan,
          sizes: { ...scan.sizes, [id]: scan.sizes[id] - taken },
          measured: dryRun ? scan.measured : scan.measured - taken,
          used: scan.used - simulated,
          available: scan.available + simulated,
        },
      });
    };

    let skipped = 0;
    if (this.options.demo) {
      for (const item of items) {
        await new Promise((done) => setTimeout(done, 70));
        onProgress({ path: item.path, freed: item.size });
      }
    } else {
      const result = await clean(id, items, layout, { dryRun: this.options.dryRun, onProgress });
      skipped = result.skipped.length;
      if (!dryRun) {
        const done = items.filter((i) => !result.skipped.includes(i.path));
        await this.journal.record("deleted", `${CATEGORY[id].name} cleared`, done.map((i) => ({ from: i.path, to: null, size: i.size })));
      }
    }

    // Replace the running estimate with what is actually on disk now.
    let scan = this.state.scan;
    if (!this.pretend) {
      const [left, space] = await Promise.all([measure(id, layout), diskSpace(layout.drive)]);
      const sizes = { ...scan.sizes, [id]: left };
      const measured = scan.measured + (left - scan.sizes[id]);
      scan = { ...scan, ...(space.total > 0 ? space : {}), sizes, measured };
      sizes.system += unmeasuredBytes(scan) - unmeasuredBytes(original);
    }
    const freed = Math.max(0, before - scan.sizes[id]);
    scan = { ...scan, items: { ...scan.items, [id]: [] } };

    const outcome = dryRun ? "would be cleared" : "cleared (estimated)";
    const parts = [`${CATEGORY[id].name}: ${size(freed)} ${outcome}.`];
    if (skipped > 0) parts.push(`${skipped} ${skipped === 1 ? "item was" : "items were"} in use or protected and left alone.`);
    this.set({
      scan: dryRun ? original : scan,
      action: null,
      pane: "sidebar",
      freed: this.state.freed + (dryRun ? 0 : freed),
      note: parts.join(" "),
    });
  }

  stop() {
    this.scanHandle?.cancel();
    this.listHandle?.cancel();
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
  }
}

/** Made-up leftovers for a demo app, so the review has something to show. */
function demoLeftovers(app: string): Item[] {
  const name = basename(app, ".app");
  const id = `com.example.${name.toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
  const lib = (...parts: string[]) => join("/Users/demo/Library", ...parts);
  return [
    { path: lib("Application Support", name), size: 412e6, dir: true },
    { path: lib("Caches", id), size: 96e6, dir: true },
    { path: lib("Saved Application State", `${id}.savedState`), size: 2.1e6, dir: true },
    { path: lib("Preferences", `${id}.plist`), size: 24e3, dir: false },
  ];
}
