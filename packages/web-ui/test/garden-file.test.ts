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
  importSwapHtml,
  loadBannerHtml,
  loadBannerState,
  openBrowserStorage,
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

  it("keeps one copy; undo and redo swap the two gardens", () => {
    const kv = new Box({ [KEY]: exportData(rooms("Old")) });
    const a = tab(kv);
    assert.equal(a.file.importCopy(), undefined);
    assert.equal(a.file.importOver(a.data, rooms("New"), "2026-05-01"), true);
    a.data = rooms("New");
    assert.deepEqual(roomNames(inBox(kv)), ["New"]);
    assert.deepEqual(a.file.importCopy(), { on: "2026-05-01", before: "import" });
    a.data = a.file.save(addRoom(a.data, "Later"));
    a.data = a.file.swapImport(a.data, "2026-05-02") ?? a.data;
    assert.deepEqual(roomNames(a.data), ["Old"]);
    assert.deepEqual(roomNames(inBox(kv)), ["Old"]);
    assert.deepEqual(a.file.importCopy(), { on: "2026-05-02", before: "undo" });
    a.data = a.file.swapImport(a.data, "2026-05-02") ?? a.data;
    assert.deepEqual(roomNames(inBox(kv)), ["Later", "New"]);
    a.file.importOver(a.data, rooms("Third"), "2026-05-03");
    a.file.swapImport(rooms("Third"), "2026-05-03");
    assert.deepEqual(roomNames(inBox(kv)), ["Later", "New"], "a new import replaces the copy");
  });

  it("without room for the copy or for the import, nothing is imported and the old copy stays", () => {
    const kv = new Box({ [KEY]: exportData(rooms("Old")) });
    const a = tab(kv);
    kv.full();
    assert.equal(a.file.importOver(a.data, rooms("New"), "2026-05-01"), false);
    assert.deepEqual(roomNames(inBox(kv)), ["Old"]);
    assert.equal(kv.m.has(COPY), false);

    kv.limit = Infinity;
    a.file.importOver(a.data, rooms("New"), "2026-05-01");
    const copy = kv.m.get(COPY);
    kv.limit = [...kv.m].reduce((n, [k, v]) => n + k.length + v.length, 0) + 200;
    const big = rooms("x".repeat(5000));
    assert.equal(a.file.importOver(rooms("New"), big, "2026-05-02"), false);
    assert.deepEqual(roomNames(inBox(kv)), ["New"]);
    assert.equal(kv.m.get(COPY), copy);
    assert.equal(a.file.failed, false, "nothing is waiting to be saved");
  });

  it("a damaged copy is not offered", () => {
    const kv = new Box({ [COPY]: "{nope" });
    assert.equal(tab(kv).file.importCopy(), undefined);
    kv.m.set(COPY, JSON.stringify({ on: "2026-05-01", before: "import", text: "{nope" }));
    const a = tab(kv);
    assert.equal(a.file.swapImport(a.data, "2026-05-02"), undefined);
    assert.equal(kv.m.has(KEY), false, "and never replaces the garden");
  });

  it("the block names what the button does, in every language", () => {
    assert.equal(importSwapHtml(undefined), "");
    for (const l of ["en-GB", "es", "it"] as const) {
      setLocale(l);
      const undo = importSwapHtml({ on: "2026-05-01", before: "import" });
      const redo = importSwapHtml({ on: "2026-05-01", before: "undo" });
      assert.match(undo, /data-action="import-swap"/);
      assert.ok(undo.includes(t("importCopy.undo").replaceAll("'", "&#39;")));
      assert.notEqual(undo, redo);
    }
  });
});
