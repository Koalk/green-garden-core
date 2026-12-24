// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BrowserStore,
  VERSION,
  brokenList,
  emptyData,
  exportData,
  importData,
  type KeyValue,
} from "../src/index.ts";

type Loose = Record<string, unknown>;

/** A garden with one plant in one room, with `change` on top. */
function garden(change: Loose = {}): string {
  return JSON.stringify({
    format: "green-garden-export",
    version: VERSION,
    plants: [{ id: "p1", name: "Fern", style: "keep_moist", intervalDays: 4, roomId: "r1" }],
    rooms: [{ id: "r1", name: "Kitchen" }],
    settings: { hemisphere: "south" },
    ...change,
  });
}

function without(key: string): string {
  return garden({ [key]: undefined });
}

function memory(initial: string): KeyValue & { items: Map<string, string> } {
  const items = new Map([["green-garden", initial]]);
  return {
    items,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
  };
}

const BROKEN: Readonly<Record<string, unknown>> = {
  text: "Fern, Monstera",
  null: null,
  "an object": { p1: { name: "Fern" } },
  "a number": 3,
};

describe("a garden whose plants, rooms or spaces are not a list", () => {
  for (const part of ["plants", "rooms", "spaces"] as const) {
    for (const [what, value] of Object.entries(BROKEN)) {
      const text = garden({ [part]: value });

      for (const keepInvalid of [true, false]) {
        it(`${part} as ${what}: not read as a garden (keepInvalid ${String(keepInvalid)})`, () => {
          const r = importData(text, { keepInvalid });
          assert.equal(r.issues.length, 1);
          assert.equal(r.issues[0]?.code, "import.notExport");
          assert.equal(r.issues[0].params["part"], part);
          assert.equal(r.warnings.length, 1);
          assert.match(r.warnings[0] ?? "", new RegExp(part));
          assert.deepEqual(r.data.plants, []);
          assert.deepEqual(r.data.rooms, []);
          assert.equal(r.data.settings.hemisphere, "north", "nothing of the file is used");
        });
      }

      it(`${part} as ${what}: the browser store copies the text and does not save over it`, () => {
        const kv = memory(text);
        const store = new BrowserStore(kv);
        const data = store.load();
        const report = store.lastLoad;
        assert.equal(report?.unreadable, true);
        assert.equal(kv.items.get(report.backupKey ?? ""), text);
        assert.throws(() => {
          store.save(data);
        }, /confirm/);
        assert.equal(kv.items.get("green-garden"), text);
        store.confirmOverwrite();
        store.save(data);
        assert.equal(kv.items.get(report.backupKey ?? ""), text, "the copy outlives the overwrite");
      });
    }

    it(`${part} missing or empty is a garden without them`, () => {
      for (const text of [without(part), garden({ [part]: [] })]) {
        const kv = memory(text);
        const store = new BrowserStore(kv);
        const data = store.load();
        assert.deepEqual(store.lastLoad, { issues: [] });
        if (part === "spaces") assert.equal(data.spaces[0]?.name, "Home");
        else assert.deepEqual(data[part], []);
        assert.equal(data.settings.hemisphere, "south");
        store.save(data);
        assert.equal(kv.items.size, 1);
      }
    });
  }

  it("a newer file with another shape of plants is refused too", () => {
    const store = new BrowserStore(memory(garden({ version: VERSION + 1, plants: {} })));
    store.load();
    assert.equal(store.lastLoad?.unreadable, true);
  });

  it("brokenList names the part, and nothing for a garden that reads", () => {
    assert.equal(brokenList({ plants: "x", rooms: null }), "plants");
    assert.equal(brokenList({ plants: [], rooms: null }), "rooms");
    assert.equal(brokenList({ plants: [], spaces: "Home" }), "spaces");
    assert.equal(brokenList({}), undefined);
    assert.equal(brokenList(JSON.parse(exportData(emptyData())) as object), undefined);
  });
});
