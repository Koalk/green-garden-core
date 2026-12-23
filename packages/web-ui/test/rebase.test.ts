// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyData, type AppData, type Plant } from "@green-garden/storage";
import { addAwayRange, addRoom, deletePlant, rebase } from "../src/index.ts";

const plant = (id: string, more: Partial<Plant> = {}): Plant => ({
  id,
  name: id,
  spaceId: "space1",
  style: "let_top_dry",
  intervalDays: 7,
  ...more,
});
const garden = (...plants: Plant[]): AppData => ({ ...emptyData(), plants });
const edit = (d: AppData, id: string, more: Partial<Plant>): AppData => ({
  ...d,
  plants: d.plants.map((p) => (p.id === id ? { ...p, ...more } : p)),
});

describe("putting this tab's change on top of what another tab saved", () => {
  const base = garden(plant("p1"), plant("p2"));

  it("takes the other copy when nothing changed here, and this one when nothing changed there", () => {
    const other = edit(base, "p1", { name: "Fern" });
    assert.equal(rebase(base, base, other), other);
    assert.equal(rebase(base, other, base), other);
  });

  it("two rooms added under the same ID are both kept, each with its own ID", () => {
    const theirs = addRoom(base, "Alpha");
    let mine = addRoom(base, "Beta");
    const id = mine.rooms[0]?.id ?? "";
    assert.equal(theirs.rooms[0]?.id, id, "both tabs hand out the same next ID");
    mine = {
      ...edit(mine, "p1", { roomId: id }),
      questionState: { [`room:${id}`]: { neverPlant: true } },
    };
    const out = rebase(base, mine, theirs);
    assert.deepEqual(
      out.rooms.map((r) => r.name),
      ["Alpha", "Beta"],
    );
    const beta = out.rooms[1]?.id ?? "";
    assert.notEqual(beta, id);
    assert.equal(out.plants[0]?.roomId, beta, "the plant follows its room to the new ID");
    assert.deepEqual(Object.keys(out.questionState ?? {}), [`room:${beta}`]);
  });

  it("the new ID is free in both copies", () => {
    const theirs = addRoom(base, "Alpha");
    const mine = addRoom(addRoom(base, "Beta"), "Gamma");
    const out = rebase(base, mine, theirs);
    assert.deepEqual(out.rooms.map((r) => r.name).sort(), ["Alpha", "Beta", "Gamma"]);
    assert.equal(new Set(out.rooms.map((r) => r.id)).size, 3);
  });

  it("changes to different fields of one plant are both kept; on the same field this tab wins", () => {
    const theirs = edit(base, "p1", { name: "Theirs", intervalDays: 9 });
    const mine = edit(base, "p1", { name: "Mine", potDiameterCm: 12 });
    const p = rebase(base, mine, theirs).plants[0];
    assert.equal(p?.name, "Mine");
    assert.equal(p.intervalDays, 9);
    assert.equal(p.potDiameterCm, 12);
  });

  it("log entries from both are kept, in date order", () => {
    const from = edit(base, "p1", { logs: [{ date: "2026-05-01", outcome: "done" }] });
    const log = (d: AppData, date: string): AppData =>
      edit(d, "p1", { logs: [...(d.plants[0]?.logs ?? []), { date, outcome: "done" }] });
    const out = rebase(from, log(from, "2026-05-03"), log(from, "2026-05-05"));
    assert.deepEqual(
      out.plants[0]?.logs?.map((l) => l.date),
      ["2026-05-01", "2026-05-03", "2026-05-05"],
    );
  });

  it("a removal goes through, unless the other side changed that plant", () => {
    const gone = deletePlant(base, "p2");
    assert.deepEqual(
      rebase(base, gone, edit(base, "p1", { name: "Fern" })).plants.map((p) => p.name),
      ["Fern"],
    );
    const changed = edit(base, "p2", { name: "Kept" });
    assert.equal(rebase(base, gone, changed).plants.length, 2);
    assert.equal(rebase(base, changed, gone).plants.length, 2);
  });

  it("away days are joined and settings are merged one by one", () => {
    const away = addAwayRange(base, "2026-06-01", "2026-06-02") ?? base;
    const other = addAwayRange(base, "2026-05-01", "2026-05-01") ?? base;
    const mine = { ...away, settings: { ...away.settings, horizonDays: 14 } };
    const theirs = { ...other, settings: { ...other.settings, country: "ES" as const } };
    const out = rebase(base, mine, theirs);
    assert.deepEqual(out.spaces[0]?.awayDates, ["2026-05-01", "2026-06-01", "2026-06-02"]);
    assert.equal(out.settings.horizonDays, 14);
    assert.equal(out.settings.country, "ES");
  });

  it("keys this build does not know come through", () => {
    const theirs = { ...base, stories: { xp: 5 } } as AppData;
    const out = rebase(base, addRoom(base, "Alpha"), theirs) as AppData & { stories?: unknown };
    assert.deepEqual(out.stories, { xp: 5 });
  });
});
