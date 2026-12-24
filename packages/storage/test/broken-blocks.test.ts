// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A damaged block of a stored garden (rooms without an ID; settings, drafts, pins or a plant's logs of
 * the wrong shape) does not stop the load, and the save that follows writes it back as it was.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BrowserStore,
  VERSION,
  exportData,
  importData,
  merge,
  resolve,
  type AppData,
  type KeyValue,
} from "../src/index.ts";

type Loose = Record<string, unknown>;

const PLANT = { id: "p1", name: "Fern", style: "keep_moist", intervalDays: 4, spaceId: "space1" };
const KITCHEN = { id: "r1", name: "Kitchen", spaceId: "space1" };
const DAMAGED_ROOMS = ["Kitchen", { name: "no id" }, null];

function garden(change: Loose = {}): string {
  return JSON.stringify({
    format: "green-garden-export",
    version: VERSION,
    spaces: [{ id: "space1", name: "Home", awayDates: [] }],
    plants: [PLANT],
    rooms: [KITCHEN],
    settings: { hemisphere: "south" },
    ...change,
  });
}

const withLogs = (logs: unknown): string => garden({ plants: [{ ...PLANT, logs }] });

/** One start of an app: load, let the person do something, save. Returns the stored text. */
function visit(text: string, act: (d: AppData) => AppData = (d) => d): string {
  let stored = text;
  const kv: KeyValue = {
    getItem: () => stored,
    setItem: (_k, v) => {
      stored = v;
    },
  };
  const store = new BrowserStore(kv);
  store.save(act(store.load()));
  return stored;
}

const parsed = (text: string): Loose => JSON.parse(text) as Loose;
const load = (text: string): AppData => importData(text, { keepInvalid: true }).data;
const logsOf = (text: string): unknown => (parsed(text)["plants"] as Loose[])[0]?.["logs"];

const DAMAGED: readonly (readonly [string, unknown])[] = [
  ["text", "all of it"],
  ["a number", 3],
];
const AS_OBJECT = ["an object", { a: { b: 1 } }] as const;
const AS_LIST = ["a list", [{ hemisphere: "south" }, 2]] as const;

describe("a damaged block is still there after a load and a save", () => {
  for (const key of ["settings", "drafts", "pins"] as const) {
    for (const [what, value] of [...DAMAGED, key === "settings" ? AS_LIST : AS_OBJECT]) {
      it(`${key} as ${what}`, () => {
        const text = garden({ [key]: value });
        const once = visit(text);
        assert.deepEqual(parsed(once)[key], value);
        assert.equal(visit(once), once, "a second load and save changes nothing more");
        assert.equal(load(text).plants.length, 1);
        assert.deepEqual(
          importData(text).issues.map((i) => i.params["field"]),
          [key],
        );
      });
    }
  }

  for (const [what, value] of [...DAMAGED, AS_OBJECT]) {
    it(`a plant's logs as ${what}`, () => {
      const once = visit(withLogs(value));
      assert.deepEqual(logsOf(once), value);
      assert.equal(visit(once), once);
      assert.deepEqual(load(once).plants[0]?.logs, [], "nothing that reads the garden meets it");
    });
  }

  it("rooms that are not objects or have no ID", () => {
    const once = visit(garden({ rooms: DAMAGED_ROOMS }));
    assert.deepEqual(parsed(once)["rooms"], DAMAGED_ROOMS);
    assert.equal(visit(once), once);
    assert.deepEqual(load(once).rooms, []);
  });

  it("damaged rooms between good ones: all stay in place and the good ones work", () => {
    const [text, noId, none] = DAMAGED_ROOMS;
    const bath = { ...KITCHEN, id: "r2", name: "Bath" };
    const file = garden({ rooms: [text, KITCHEN, noId, bath, none] });
    assert.deepEqual(
      load(file).rooms.map((r) => r.name),
      ["Kitchen", "Bath"],
    );
    const once = visit(file, (d) => ({
      ...d,
      rooms: [...d.rooms.map((r) => (r.id === "r2" ? { ...r, name: "Bathroom" } : r)), KITCHEN],
    }));
    const rooms = parsed(once)["rooms"] as (Loose | string | null)[];
    assert.deepEqual([rooms[0], rooms[2], rooms[4]], DAMAGED_ROOMS);
    assert.deepEqual(
      [1, 3, 5].map((i) => (rooms[i] as Loose)["name"]),
      ["Kitchen", "Bathroom", "Kitchen"],
    );
    const emptied = visit(file, (d) => ({ ...d, rooms: [] }));
    assert.deepEqual(parsed(emptied)["rooms"], DAMAGED_ROOMS);
  });

  it("all of them at once, in a file import too", () => {
    const text = garden({
      rooms: DAMAGED_ROOMS,
      settings: "s",
      drafts: "d",
      pins: { p: 1 },
      plants: [{ ...PLANT, logs: "l" }],
    });
    const { data } = importData(text);
    const out = parsed(exportData(data));
    assert.deepEqual(
      [out["rooms"], out["settings"], out["drafts"], out["pins"]],
      [DAMAGED_ROOMS, "s", "d", { p: 1 }],
    );
    assert.equal(logsOf(JSON.stringify(out)), "l");
    const inMemory = JSON.stringify({ format: "green-garden-export", version: VERSION, ...data });
    assert.deepEqual(parsed(exportData(importData(inMemory).data)), out);
  });

  it("a file from before spaces, whose settings held the away days", () => {
    const text = garden({ version: 5, spaces: undefined, settings: "s" });
    assert.equal(parsed(visit(text))["settings"], "s");
  });
});

describe("a good value entered later stands", () => {
  const stays = (text: string, act: (d: AppData) => AppData, read: (t: string) => unknown) => {
    // The second visit fills in what the entered value lacks (an ID, default preferences).
    const once = visit(visit(text, act));
    const good = read(once);
    assert.doesNotMatch(once, /damaged/);
    assert.deepEqual(read(visit(once)), good);
    return good;
  };

  it("settings", () => {
    const good = stays(
      garden({ settings: "damaged" }),
      (d) => ({ ...d, settings: { ...d.settings, locale: "es" } }),
      (t) => parsed(t)["settings"],
    );
    assert.equal((good as Loose)["locale"], "es");
  });

  it("drafts", () => {
    const draft = { id: "d1", spaceId: "space1", savedOn: "2026-11-10", fields: { name: "Ivy" } };
    const good = stays(
      garden({ drafts: "damaged" }),
      (d) => ({ ...d, drafts: [draft] }),
      (t) => parsed(t)["drafts"],
    );
    assert.deepEqual(good, [draft]);
  });

  it("pins", () => {
    const pin = { plantId: "p1", date: "2026-11-10" };
    const good = stays(
      garden({ pins: { damaged: true } }),
      (d) => ({ ...d, pins: [pin] }),
      (t) => parsed(t)["pins"],
    );
    assert.deepEqual(good, [pin]);
  });

  it("a plant's logs", () => {
    const good = stays(
      withLogs({ damaged: true }),
      (d) => ({
        ...d,
        plants: d.plants.map((p) => ({ ...p, logs: [{ date: "2026-11-10", outcome: "done" }] })),
      }),
      logsOf,
    );
    assert.equal((good as Loose[])[0]?.["date"], "2026-11-10");
  });
});

describe("damaged settings never keep a password or a home point", () => {
  const reminders = { enabled: true, smtp: { host: "h", password: "hunter2" } };
  const weather = { enabled: true, lat: 12.345678, lon: 1.234567 };
  for (const [what, settings] of Object.entries({
    "a list with the blocks": [{ hemisphere: "south", reminders, weather }],
    "a list of what the blocks hold": [reminders, weather],
    "the settings as text": JSON.stringify({ hemisphere: "south", reminders, weather }),
    "the text in a list": [[JSON.stringify({ weather })], JSON.stringify(reminders)],
    "text cut short": '{"smtp":{"password":"hunter2',
  })) {
    it(what, () => {
      const res = importData(garden({ settings }), { keepInvalid: true });
      const seen = exportData(res.data) + JSON.stringify([res.data, res.issues, res.warnings]);
      assert.doesNotMatch(seen, /hunter2|12\.345|1\.234/);
      assert.equal(res.issues.length, 1, "the person is told");
    });
  }

  it("the rest of the list is kept", () => {
    const text = garden({ settings: [{ hemisphere: "south", reminders }, 2] });
    assert.deepEqual(parsed(visit(text))["settings"], [{ hemisphere: "south" }, 2]);
  });
});

describe("merging a garden with damaged blocks", () => {
  const good = withLogs([{ date: "2026-11-10", outcome: "done", id: "0000000000000001", at: "0" }]);

  it("logs that are not a list stay, and give way to good ones of the other copy", () => {
    const bad = load(withLogs({ a: 1 }));
    for (const doc of [merge(bad, load(garden())).doc, merge(load(garden()), bad).doc]) {
      assert.deepEqual(doc.plants[0]?.logs, []);
      assert.deepEqual(logsOf(exportData(doc)), { a: 1 });
    }
    for (const doc of [merge(bad, load(good)).doc, merge(load(good), bad).doc]) {
      assert.equal(doc.plants[0]?.logs?.length, 1);
      assert.equal((logsOf(exportData(doc)) as unknown[]).length, 1);
    }
  });

  it("this copy keeps its damaged rooms and settings", () => {
    const mine = load(garden({ rooms: [...DAMAGED_ROOMS, KITCHEN], settings: "s" }));
    const doc = merge(mine, load(good)).doc;
    const conflict = {
      ...{ kind: "room" as const, id: "r1", field: "name", mine: "Kitchen", theirs: "Den" },
      ...{ mineStamp: "0", theirsStamp: "0" },
    };
    for (const d of [doc, resolve(doc, conflict, "theirs", 1_800_000_000_000)]) {
      const out = parsed(exportData(d));
      assert.deepEqual((out["rooms"] as unknown[]).slice(0, 3), DAMAGED_ROOMS);
      assert.equal(out["settings"], "s");
    }
  });
});
