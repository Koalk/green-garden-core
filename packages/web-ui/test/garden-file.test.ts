// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { setLocale, t } from "@green-garden/i18n";
import {
  BrowserStore,
  emptyData,
  exportData,
  type AppData,
  type KeyValue,
} from "@green-garden/storage";
import {
  GardenFile,
  LoadGate,
  addRoom,
  importReasons,
  importStepsHtml,
  loadBannerHtml,
  loadBannerState,
  openBrowserStorage,
  readImportFile,
  saveFailedHtml,
} from "../src/index.ts";

const KEY = "green-garden";
const COPY = "green-garden.before-import";

/** Storage with a size limit, like the browser's. */
class Box implements KeyValue {
  readonly m: Map<string, string>;
  limit = Infinity;
  constructor(initial: Record<string, string> = {}) {
    this.m = new Map(Object.entries(initial));
  }
  get length(): number {
    return this.m.size;
  }
  key(i: number): string | null {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    let size = k.length + v.length;
    for (const [x, y] of this.m) if (x !== k) size += x.length + y.length;
    if (size > this.limit) throw new Error("QuotaExceededError");
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  full(): void {
    this.limit = [...this.m].reduce((n, [k, v]) => n + k.length + v.length, 0);
  }
}

const tab = (kv: KeyValue): { file: GardenFile; data: AppData } => {
  const file = new GardenFile(kv);
  return { file, data: file.load() };
};
const roomNames = (d: AppData): string[] => d.rooms.map((r) => r.name).sort();
const inBox = (kv: Box): AppData => new BrowserStore(kv).load();

afterEach(() => {
  setLocale("en-GB");
});

describe("two tabs on one garden", () => {
  it("a save goes on top of what the other tab saved", () => {
    const kv = new Box();
    const a = tab(kv);
    const b = tab(kv);
    a.data = a.file.save(addRoom(a.data, "Alpha"));
    b.data = b.file.save(addRoom(b.data, "Beta"));
    assert.deepEqual(roomNames(inBox(kv)), ["Alpha", "Beta"]);
    assert.deepEqual(roomNames(b.data), ["Alpha", "Beta"]);
    assert.deepEqual(roomNames(a.data), ["Alpha"], "not read yet");
    a.data = a.file.catchUp(a.data);
    assert.deepEqual(roomNames(a.data), ["Alpha", "Beta"]);
    assert.equal(a.file.catchUp(a.data), a.data, "nothing new: the same data");
  });

  it("a change that could not be saved survives the other tab's save", () => {
    const kv = new Box();
    const a = tab(kv);
    const b = tab(kv);
    kv.limit = 0;
    a.data = a.file.save(addRoom(a.data, "Alpha"));
    assert.equal(a.file.failed, true);
    kv.limit = Infinity;
    b.file.save(addRoom(b.data, "Beta"));
    a.data = a.file.catchUp(a.data);
    assert.deepEqual(roomNames(a.data), ["Alpha", "Beta"]);
    assert.equal(a.file.failed, true, "still not saved");
    a.file.save(a.data);
    assert.deepEqual(roomNames(inBox(kv)), ["Alpha", "Beta"]);
    assert.equal(a.file.failed, false);
  });

  it("storage emptied elsewhere does not empty this tab", () => {
    const kv = new Box();
    const a = tab(kv);
    a.data = a.file.save(addRoom(a.data, "Alpha"));
    kv.m.clear();
    assert.equal(a.file.catchUp(a.data), a.data);
    a.file.save(a.data);
    assert.deepEqual(roomNames(inBox(kv)), ["Alpha"]);
  });

  it("text that became unreadable meanwhile is not saved over, and this tab keeps its garden", () => {
    const kv = new Box();
    const a = tab(kv);
    a.data = a.file.save(addRoom(a.data, "Alpha"));
    kv.m.set(KEY, "{nope");
    a.data = a.file.save(addRoom(a.data, "Beta"));
    assert.equal(kv.m.get(KEY), "{nope");
    assert.equal(a.file.gate.readOnly, true);
    assert.deepEqual(roomNames(a.data), ["Alpha", "Beta"]);
  });
});

describe("a save that fails", () => {
  it("leaves the stored garden, says so, and works again once there is room", () => {
    const kv = new Box();
    const a = tab(kv);
    a.data = a.file.save(addRoom(a.data, "Alpha"));
    const before = kv.m.get(KEY);
    kv.full();
    a.data = a.file.save(addRoom(a.data, "Beta"));
    assert.equal(a.file.failed, true);
    assert.equal(kv.m.get(KEY), before);
    assert.deepEqual(roomNames(a.data), ["Alpha", "Beta"], "the change stays on the page");
    kv.limit = Infinity;
    a.file.save(a.data);
    assert.equal(a.file.failed, false);
  });

  it("the message has Retry and Download, in every language", () => {
    for (const l of ["en-GB", "es", "it"] as const) {
      setLocale(l);
      const html = saveFailedHtml();
      assert.match(html, /role="alert"/);
      assert.match(html, /data-action="save-retry"/);
      assert.match(html, /data-action="export"/);
    }
  });
});

describe("start-up never throws", () => {
  it("blocked storage gives a stand-in and the reason", () => {
    const denied = (): Box => {
      throw new Error("SecurityError");
    };
    const s = openBrowserStorage(denied);
    assert.equal(s.blocked, true);
    const file = new GardenFile(s.kv, s.blocked);
    const data = file.load();
    assert.deepEqual(data.plants, []);
    assert.equal(file.gate.readOnly, true);
    const html = loadBannerHtml(loadBannerState(file.gate.lastLoad, data, file.gate));
    assert.match(html, /data-kind="blocked"/);
    assert.ok(!html.includes("load-overwrite"), "nothing to overwrite");
    assert.equal(openBrowserStorage(() => new Box()).blocked, false);
  });

  it("damaged text with no room for a copy is held and can be downloaded", () => {
    const kv = new Box({ [KEY]: "{damaged" });
    kv.full();
    const { file, data } = tab(kv);
    assert.equal(file.gate.readOnly, true);
    assert.equal(file.gate.lastLoad?.backupKey, undefined);
    file.save(addRoom(data, "Alpha"));
    assert.equal(kv.m.get(KEY), "{damaged");
    assert.equal(file.gate.storedText(), "{damaged");
    const html = loadBannerHtml(loadBannerState(file.gate.lastLoad, data, file.gate));
    assert.match(html, /data-kind="unreadableNoCopy"/);
    assert.match(html, /data-action="load-download"/);
    file.gate.overwrite();
    file.save(addRoom(data, "Alpha"));
    assert.equal(file.failed, true, "no room even now, and it says so");
    kv.limit = Infinity;
    file.save(addRoom(data, "Alpha"));
    assert.deepEqual(roomNames(inBox(kv)), ["Alpha"]);
  });
});

describe("a stored garden whose plants, rooms or spaces are not a list", () => {
  for (const change of [
    { plants: "Fern" },
    { plants: null },
    { rooms: "Kitchen" },
    { spaces: "Home" },
  ]) {
    const text = JSON.stringify({ ...(JSON.parse(exportData(emptyData())) as object), ...change });

    it(`${JSON.stringify(change)} is held, copied and reported`, () => {
      const kv = new Box({ [KEY]: text });
      const { file, data } = tab(kv);
      file.save(addRoom(data, "Alpha"));
      assert.equal(kv.m.get(KEY), text);
      const copy = file.gate.lastLoad?.backupKey ?? "";
      assert.equal(kv.m.get(copy), text);
      const html = loadBannerHtml(loadBannerState(file.gate.lastLoad, data, file.gate));
      assert.match(html, /data-kind="unreadable"/);
      file.gate.overwrite();
      file.save(addRoom(data, "Alpha"));
      assert.equal(file.failed, false);
      assert.deepEqual(roomNames(inBox(kv)), ["Alpha"], "overwriting still works once chosen");
    });

    it(`${JSON.stringify(change)} in an import file is refused, and says which list`, () => {
      const said = { "en-GB": /cannot be read/, es: /no se puede leer/, it: /non si può leggere/ };
      const res = readImportFile(text);
      assert.deepEqual([res.data.plants, res.data.rooms], [[], []]);
      for (const l of ["en-GB", "es", "it"] as const) {
        setLocale(l);
        assert.match(importReasons(res.issues), said[l]);
      }
    });
  }
});

describe("a stored garden with damaged rooms and settings", () => {
  const damaged = ["Kitchen", { name: "no id" }, null];
  const text = JSON.stringify({
    ...(JSON.parse(exportData(emptyData())) as object),
    rooms: damaged,
    settings: "damaged",
  });
  const stored = (kv: Box): { rooms: unknown[]; settings: unknown } =>
    JSON.parse(kv.m.get(KEY) ?? "") as { rooms: unknown[]; settings: unknown };

  it("keeps them while two tabs add a room each", () => {
    const kv = new Box({ [KEY]: text });
    const one = tab(kv);
    const two = tab(kv);
    one.file.save(addRoom(one.data, "Alpha"));
    two.file.save(addRoom(two.data, "Beta"));
    assert.deepEqual(stored(kv).rooms.slice(0, 3), damaged);
    assert.deepEqual(roomNames(inBox(kv)), ["Alpha", "Beta"]);
    assert.equal(stored(kv).settings, "damaged");
  });

  it("settings chosen in one tab stand when the other tab saves", () => {
    const kv = new Box({ [KEY]: text });
    const one = tab(kv);
    const two = tab(kv);
    one.file.save({ ...one.data, settings: { ...one.data.settings, locale: "es" } });
    two.file.save(addRoom(two.data, "Beta"));
    assert.equal(inBox(kv).settings.locale, "es");
    assert.deepEqual(stored(kv).rooms.slice(0, 3), damaged);
  });

  it("an import replaces them, and undoing it brings them back", () => {
    const kv = new Box({ [KEY]: text });
    const { file, data } = tab(kv);
    assert.equal(file.importOver(data, addRoom(emptyData(), "New"), "2026-11-10"), true);
    assert.equal(stored(kv).rooms.length, 1);
    assert.equal(file.stepImport("undo", inBox(kv)).ok, true);
    assert.deepEqual(stored(kv).rooms, damaged);
    assert.equal(stored(kv).settings, "damaged");
  });
});

describe("Leave it on a damaged garden", () => {
  it("stops saving and says so, with the way out still there", () => {
    const kv = new Box({ [KEY]: "{damaged" });
    const { file, data } = tab(kv);
    file.save(addRoom(data, "Alpha"));
    assert.equal(kv.m.get(KEY), "{damaged", "held before the question is answered too");
    file.gate.leave();
    file.save(addRoom(data, "Alpha"));
    assert.equal(kv.m.get(KEY), "{damaged");
    const html = loadBannerHtml(loadBannerState(file.gate.lastLoad, data, file.gate));
    assert.match(html, /data-kind="left"/);
    assert.ok(html.includes(t("loadBanner.left")));
    assert.match(html, /data-action="load-overwrite"/);
    assert.ok(!html.includes("load-leave"));
  });

  it("starting again does not copy the same text again", () => {
    const kv = new Box({ [KEY]: "{damaged" });
    let n = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, n++));
    for (let i = 0; i < 3; i++) new LoadGate(new BrowserStore(kv, KEY, now)).load();
    assert.equal([...kv.m.keys()].filter((k) => k.startsWith(`${KEY}.backup-`)).length, 1);
  });
});

describe("import and its undo", () => {
  const rooms = (...names: string[]): AppData => names.reduce(addRoom, emptyData());

  /** A tab as the page drives it: what is on the page changes only when the step says it worked. */
  class Page {
    readonly file: GardenFile;
    data: AppData;
    constructor(kv: KeyValue) {
      this.file = new GardenFile(kv);
      this.data = this.file.load();
    }
    import(next: AppData, on = "2026-05-01"): boolean {
      const ok = this.file.importOver(this.data, next, on);
      if (ok) this.data = next;
      return ok;
    }
    step(kind: "undo" | "redo"): string {
      const r = this.file.stepImport(kind, this.data);
      if (!r.ok) return r.reason;
      this.data = r.data;
      return roomNames(r.data).join();
    }
  }
  const start = (...names: string[]): { kv: Box; page: Page } => {
    const kv = new Box({ [KEY]: exportData(rooms("G0")) });
    const page = new Page(kv);
    for (const n of names) assert.equal(page.import(rooms(n), `2026-05-0${n.slice(1)}`), true);
    return { kv, page };
  };
  const now = (kv: Box): string => roomNames(inBox(kv)).join();
  const snapshot = (kv: Box): [string, string][] => [...kv.m];

  it("three imports, then three undos across reloads, bring the first garden back", () => {
    const { kv, page } = start("G1", "G2", "G3");
    assert.deepEqual(page.file.importCopies(), { undo: { on: "2026-05-03", count: 3 } });
    for (const g of ["G2", "G1", "G0"]) {
      const reloaded = new Page(kv);
      assert.equal(reloaded.step("undo"), g);
      assert.equal(now(kv), g);
    }
    assert.deepEqual(new Page(kv).file.importCopies(), { redo: { on: "2026-05-01", count: 3 } });
    assert.equal(new Page(kv).step("undo"), "unusable", "nothing further back");
    assert.equal(now(kv), "G0");
  });

  it("undone imports come back in order, with what was changed since, until the next import", () => {
    const { kv, page } = start("G1", "G2");
    page.data = page.file.save(addRoom(page.data, "Later"));
    assert.equal(page.step("undo"), "G1");
    assert.deepEqual(page.file.importCopies(), {
      undo: { on: "2026-05-01", count: 1 },
      redo: { on: "2026-05-02", count: 1 },
    });
    assert.equal(page.step("undo"), "G0");
    assert.equal(page.step("redo"), "G1");
    assert.equal(page.step("redo"), "G2,Later");
    assert.equal(now(kv), "G2,Later");
    page.step("undo");
    page.import(rooms("G9"), "2026-05-09");
    assert.deepEqual(page.file.importCopies(), { undo: { on: "2026-05-09", count: 2 } });
    assert.equal(page.step("undo"), "G1");
    assert.equal(page.step("undo"), "G0");
  });

  it("a fourth import drops only the oldest copy", () => {
    const { page } = start("G1", "G2", "G3", "G4");
    assert.equal(page.file.importCopies().undo?.count, 3);
    assert.deepEqual(
      [page.step("undo"), page.step("undo"), page.step("undo"), page.step("undo")],
      ["G3", "G2", "G1", "unusable"],
    );
  });

  it("without room for the new copy nothing is imported and every older copy stays", () => {
    const { kv, page } = start();
    kv.full();
    assert.equal(page.import(rooms("G1")), false);
    assert.equal(kv.m.has(COPY), false);
    kv.limit = Infinity;
    for (const n of ["G1", "G2", "G3"]) page.import(rooms(n));
    kv.full();
    const before = snapshot(kv);
    assert.equal(page.import(rooms("G4")), false);
    assert.deepEqual(snapshot(kv), before);
    assert.equal(page.file.failed, false, "nothing is waiting to be saved");
  });

  it("an import that cannot be saved leaves the earlier copies as they were", () => {
    const { kv, page } = start("G1", "G2", "G3");
    const before = snapshot(kv);
    kv.full();
    kv.limit += 2000;
    assert.equal(page.import(rooms("x".repeat(5000))), false);
    assert.deepEqual(snapshot(kv), before);
    kv.limit = Infinity;
    assert.equal(page.import(rooms("G4")), true);
    assert.deepEqual([page.step("undo"), page.step("undo")], ["G3", "G2"]);
  });

  it("whichever write fails, and all after it, no garden is lost", () => {
    const act: Record<string, (p: Page) => unknown> = {
      import: (p) => p.import(rooms("G9")),
      undo: (p) => p.step("undo"),
      redo: (p) => p.step("redo"),
    };
    for (const [name, run] of Object.entries(act)) {
      for (let good = 0; good < 3; good++) {
        const { kv, page } = start("G1", "G2", "G3");
        if (name === "redo") page.step("undo");
        const set = kv.setItem.bind(kv);
        let left = good;
        kv.setItem = (k, v) => {
          if (left-- <= 0) throw new Error("QuotaExceededError");
          set(k, v);
        };
        run(page);
        const all = [...kv.m.values()].join();
        for (const g of name === "import" && good >= 2
          ? ["G1", "G2", "G3"]
          : ["G0", "G1", "G2", "G3"])
          assert.ok(all.includes(g), `${name}, ${String(good)} good writes: ${g} is lost`);
        assert.equal(
          roomNames(page.data).join(),
          now(kv),
          `${name}: the page shows what is stored`,
        );
      }
    }
  });

  it("after an import that could not be saved, undoing the next one gives the first garden", () => {
    const { kv, page } = start();
    kv.full();
    assert.equal(page.import(rooms("G1")), false);
    kv.limit = Infinity;
    page.import(rooms("G2"));
    assert.equal(page.step("undo"), "G0");
  });

  it("a stored garden the page no longer shows is copied too", () => {
    for (const kind of ["import", "undo", "redo"] as const) {
      const { kv, page } = start("G1", "G2");
      page.step("undo");
      page.data = page.file.save(addRoom(page.data, "Stored"));
      // The server's garden is on the page, and could not be saved over the stored one.
      kv.limit = 0;
      page.data = rooms("Server");
      page.file.replace(page.data);
      assert.equal(page.file.failed, true);
      page.data = page.file.save(addRoom(page.data, "Edit"));
      kv.limit = Infinity;
      if (kind === "import") page.import(rooms("G3"));
      else page.step(kind);
      const back = kind === "undo" ? "redo" : "undo";
      assert.equal(page.step(back), "Edit,Server", kind);
      assert.equal(page.step(back), "G1,Stored", kind);
    }
  });

  it("what another tab saved meanwhile is in the copy", () => {
    const { kv, page } = start("G1");
    const other = new Page(kv);
    other.data = other.file.save(addRoom(other.data, "Other"));
    page.import(rooms("G2"));
    assert.equal(page.step("undo"), "G1,Other");
    other.data = other.file.catchUp(other.data);
    other.file.save(addRoom(other.data, "Again"));
    assert.equal(page.step("undo"), "G0");
    assert.equal(page.step("redo"), "Again,G1,Other");
  });

  it("undo without room for its own copy changes nothing", () => {
    const { kv, page } = start("G1", "G2");
    kv.full();
    kv.limit += 250; // enough for the garden, not for one more copy
    const before = snapshot(kv);
    assert.equal(page.step("undo"), "noRoom");
    assert.deepEqual(snapshot(kv), before);
    assert.equal(roomNames(page.data).join(), "G2");
  });

  it("an undo that could not be saved keeps the imported garden for the next try", () => {
    const { kv, page } = start("G1");
    page.data = page.file.save(addRoom(rooms("Small"), "Edit"));
    const set = kv.setItem.bind(kv);
    kv.setItem = (k, v) => {
      if (k === KEY) throw new Error("QuotaExceededError");
      set(k, v);
    };
    const before = snapshot(kv);
    assert.equal(page.step("undo"), "noRoom");
    assert.deepEqual(snapshot(kv), before);
    kv.setItem = set;
    assert.equal(page.step("undo"), "G0");
    assert.equal(page.step("redo"), "Edit,Small");
  });

  it("copies keep plants this page cannot read", () => {
    const raw = JSON.parse(exportData(rooms("G0"))) as { plants: unknown[] };
    raw.plants.push({ id: "mist-1", name: "Misty", style: "mist", intervalDays: 3 });
    const kv = new Box({ [KEY]: JSON.stringify(raw) });
    const page = new Page(kv);
    page.import(rooms("G1"));
    page.import(rooms("G2"));
    for (const k of ["undo", "undo", "redo", "undo"] as const) page.step(k);
    const back = JSON.parse(kv.m.get(KEY) ?? "") as { plants: { id: string; style: string }[] };
    assert.deepEqual(
      back.plants.map((p) => [p.id, p.style]),
      [["mist-1", "mist"]],
    );
  });

  it("a copy stored by the version that kept one still works, both ways", () => {
    const old = (before: string): Box =>
      new Box({
        [KEY]: exportData(rooms("Now")),
        [COPY]: JSON.stringify({ on: "2026-04-01", before, text: exportData(rooms("Kept")) }),
      });
    let page = new Page(old("import"));
    assert.deepEqual(page.file.importCopies(), { undo: { on: "2026-04-01", count: 1 } });
    page.import(rooms("G2"));
    assert.deepEqual([page.step("undo"), page.step("undo")], ["Now", "Kept"]);
    page = new Page(old("undo"));
    assert.deepEqual(page.file.importCopies(), { redo: { on: "2026-04-01", count: 1 } });
    assert.equal(page.step("redo"), "Kept");
    assert.equal(page.step("undo"), "Now");
  });

  it("a damaged copy is not offered, and never replaces the garden", () => {
    for (const bad of ["{nope", "3", "[]", `{"undo":3}`, `{"undo":[{"on":1}]}`]) {
      assert.deepEqual(new Page(new Box({ [COPY]: bad })).file.importCopies(), {}, bad);
    }
    const kv = new Box({ [COPY]: JSON.stringify({ undo: [{ on: "2026-05-01", text: "{nope" }] }) });
    assert.equal(new Page(kv).step("undo"), "unusable");
    assert.equal(kv.m.has(KEY), false);
  });

  it("the block names what each button does, in every language", () => {
    assert.equal(importStepsHtml({}), "");
    for (const l of ["en-GB", "es", "it"] as const) {
      setLocale(l);
      const undo = importStepsHtml({ undo: { on: "2026-05-01", count: 3 } });
      const both = importStepsHtml({
        undo: { on: "2026-05-01", count: 1 },
        redo: { on: "2026-05-02", count: 2 },
      });
      assert.match(undo, /data-action="import-undo"/);
      assert.ok(!undo.includes("import-redo"));
      assert.ok(undo.includes("3") && undo.includes("2026-05-01"));
      assert.ok(undo.includes(t("importCopy.undo").replaceAll("'", "&#39;")));
      assert.match(both, /data-action="import-undo"[\s\S]*data-action="import-redo"/);
      assert.ok(both.includes("2026-05-02"));
    }
  });
});
