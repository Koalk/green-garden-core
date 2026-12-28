// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Two tabs that save at the same moment. A browser gives each tab its own view of the storage and
 * brings the views together a little later, in one order for all, so neither tab sees the other's
 * save before its own: the later write replaces the earlier one.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BrowserStore, exportData, type AppData, type KeyValue } from "@green-garden/storage";
import { GardenFile, SEEN_KEY, addRoom, deleteRoom } from "../src/index.ts";

const KEY = "green-garden";

interface Write {
  readonly from: View;
  readonly key: string;
  readonly value: string | null;
}

/** What one tab sees of the shared storage. */
class View implements KeyValue {
  readonly m = new Map<string, string>();
  readonly out: Write[] = [];
  limit = Infinity;
  /** Own writes the others have not seen: until then, theirs to the same key came earlier. */
  readonly pending = new Map<string, number>();
  onStorage: (key: string, value: string | null) => void = () => undefined;
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    if (v.length > this.limit) throw new Error("QuotaExceededError");
    this.m.set(k, v);
    this.sent(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
    this.sent(k, null);
  }
  private sent(key: string, value: string | null): void {
    this.out.push({ from: this, key, value });
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
  }
}

class Tab {
  readonly kv = new View();
  readonly file = new GardenFile(this.kv);
  data: AppData;
  /** A form is half filled: the page does not take over anything now. */
  typing = false;
  constructor() {
    this.data = this.file.load();
    // As `app.ts` does it.
    this.kv.onStorage = (key, value) => {
      if (key === SEEN_KEY) this.file.learn(value);
      if (key !== KEY) return;
      this.file.mend();
      if (!this.typing) this.data = this.file.catchUp(this.data);
    };
  }
  add(name: string): void {
    this.data = this.file.save(addRoom(this.data, name));
  }
}

/** Brings the views together, in the order given or tab by tab, until nobody writes any more. */
function settle(tabs: readonly Tab[], first: readonly Write[] = []): void {
  const views = tabs.map((t) => t.kv);
  let round = first;
  for (let n = 0; ; n++) {
    assert.ok(n < 20, "the tabs keep answering each other");
    const rest = views.flatMap((v) => v.out.splice(0));
    const writes = [...round, ...rest.filter((w) => !round.includes(w))];
    if (writes.length === 0) return;
    round = [];
    for (const w of writes) deliver(w, views);
  }
}

function deliver(w: Write, views: readonly View[]): void {
  w.from.pending.set(w.key, (w.from.pending.get(w.key) ?? 0) - 1);
  for (const v of views) {
    if (v === w.from) continue;
    if ((v.pending.get(w.key) ?? 0) === 0) {
      if (w.value === null) v.m.delete(w.key);
      else v.m.set(w.key, w.value);
    }
    v.onStorage(w.key, w.value);
  }
}

/** The same numbers every run (mulberry32). */
function numbers(seed: number): (below: number) => number {
  let a = seed;
  return (below) => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % below;
  };
}

/** Each tab adds `edits` rooms, while the writes of all tabs arrive in any order between them. */
function shuffled(all: readonly Tab[], edits: number, seed: number): string[] {
  const below = numbers(seed);
  const views = all.map((t) => t.kv);
  const todo = all.flatMap((t, i) => Array.from({ length: edits }, () => ({ t, i })));
  const added: string[] = [];
  while (todo.length > 0 || views.some((v) => v.out.length > 0)) {
    assert.ok(added.length < 1000);
    const waiting = views.filter((v) => v.out.length > 0);
    if (todo.length > 0 && (waiting.length === 0 || below(2) === 0)) {
      const [next] = todo.splice(below(todo.length), 1);
      if (next === undefined) continue;
      const name = `T${String(next.i)}-${String(todo.length)}`;
      next.t.add(name);
      added.push(name);
    } else {
      const w = waiting[below(waiting.length)]?.out.shift();
      if (w !== undefined) deliver(w, views);
    }
  }
  return added;
}

const rooms = (d: AppData): string[] => d.rooms.map((r) => r.name).sort();
const inStorage = (t: Tab): AppData => new BrowserStore(t.kv).load();
function assertAll(tabs: readonly Tab[], want: readonly string[]): void {
  for (const t of tabs) {
    assert.deepEqual(rooms(inStorage(t)), want, "stored");
    assert.deepEqual(rooms(t.data), want, "on the page");
    const ids = t.data.rooms.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, "each room has its own ID");
  }
}
/** Tabs that have all seen a garden with one room. */
function tabs(n: number): Tab[] {
  const all = Array.from({ length: n }, () => new Tab());
  all[0]?.add("Start");
  settle(all);
  assertAll(all, ["Start"]);
  return all;
}

describe("tabs that save at the same moment", () => {
  it("two edits are both kept, in storage and on both pages", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    a.add("Alpha");
    b.add("Beta");
    settle([a, b]);
    assertAll([a, b], ["Alpha", "Beta", "Start"]);
  });

  it("also when nothing was stored before", () => {
    const [a, b] = [new Tab(), new Tab()];
    a.add("Alpha");
    b.add("Beta");
    settle([a, b]);
    assertAll([a, b], ["Alpha", "Beta"]);
  });

  it("several edits in a row on both sides", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    for (const n of [1, 2, 3]) {
      a.add(`A${String(n)}`);
      b.add(`B${String(n)}`);
    }
    settle([a, b]);
    assertAll([a, b], ["A1", "A2", "A3", "B1", "B2", "B3", "Start"]);
  });

  it("three tabs", () => {
    const all = tabs(3);
    for (const [i, t] of all.entries()) t.add(`T${String(i)}`);
    settle(all);
    assertAll(all, ["Start", "T0", "T1", "T2"]);
  });

  it("two tabs, several edits, 300 other orders", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const all = tabs(2);
      const added = shuffled(all, 4, seed);
      assertAll(all, ["Start", ...added].sort());
    }
  });

  it("three tabs, several edits, 300 other orders", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const all = tabs(3);
      const added = shuffled(all, 3, seed);
      assertAll(all, ["Start", ...added].sort());
    }
  });

  it("round after round", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    const want = ["Start"];
    for (let n = 10; n < 60; n++) {
      a.add(`A${String(n)}`);
      b.add(`B${String(n)}`);
      want.push(`A${String(n)}`, `B${String(n)}`);
      settle(n % 2 === 0 ? [a, b] : [b, a]);
    }
    assertAll([a, b], want.sort());
  });

  it("whatever the order in which the writes of both tabs arrive", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    a.add("Alpha");
    b.add("Beta");
    const of = (t: Tab, key: string): Write => {
      const w = t.kv.out.find((x) => x.key === key);
      assert.ok(w !== undefined);
      return w;
    };
    settle([a, b], [of(a, SEEN_KEY), of(b, SEEN_KEY), of(b, KEY), of(a, KEY)]);
    assertAll([a, b], ["Alpha", "Beta", "Start"]);
  });

  it("with a form half filled the edit is stored again, and the page follows later", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    a.add("Alpha");
    b.add("Beta");
    a.typing = true;
    settle([a, b]);
    assert.deepEqual(rooms(inStorage(a)), ["Alpha", "Beta", "Start"]);
    assert.deepEqual(rooms(a.data), ["Alpha", "Start"], "the page is as it was");
    a.typing = false;
    a.add("Gamma");
    settle([a, b]);
    assertAll([a, b], ["Alpha", "Beta", "Gamma", "Start"]);
  });

  it("no room to store the edit again: it stays on the page, which says so", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    a.add("Alpha");
    b.add("Beta");
    a.kv.limit = 0;
    settle([a, b]);
    assert.deepEqual(rooms(a.data), ["Alpha", "Beta", "Start"]);
    assert.equal(a.file.failed, true);
    a.kv.limit = Infinity;
    a.data = a.file.save(a.data);
    settle([a, b]);
    assertAll([a, b], ["Alpha", "Beta", "Start"]);
    assert.equal(a.file.failed, false);
  });
});

describe("tabs that save one after the other", () => {
  it("what the other tab removes on purpose does not come back, however soon", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    a.add("Alpha");
    settle([a, b]);
    const id = b.data.rooms.find((r) => r.name === "Alpha")?.id ?? "";
    b.data = b.file.save(deleteRoom(b.data, id));
    settle([a, b]);
    assertAll([a, b], ["Start"]);
  });

  it("a save by a page that keeps no record of what it has seen is taken as it is", () => {
    const [a, b] = tabs(2) as [Tab, Tab];
    a.add("Alpha");
    settle([a, b]);
    const start = { ...a.data, rooms: a.data.rooms.filter((r) => r.name === "Start") };
    b.kv.setItem(KEY, exportData(start));
    settle([a, b]);
    assert.deepEqual(rooms(a.data), ["Start"]);
  });

  it("a save that fails leaves the record of what was seen as it was", () => {
    const [a] = tabs(1) as [Tab];
    const before = a.kv.getItem(SEEN_KEY);
    const real = a.kv.setItem.bind(a.kv);
    a.kv.setItem = (k, v) => {
      if (k === KEY) throw new Error("QuotaExceededError");
      real(k, v);
    };
    a.add("Alpha");
    assert.equal(a.file.failed, true);
    assert.equal(a.kv.getItem(SEEN_KEY), before);
  });
});
