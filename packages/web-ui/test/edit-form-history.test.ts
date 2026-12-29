// SPDX-License-Identifier: AGPL-3.0-only

/** An edit of the cover or the place in the form reaches the plan of a plant that has moved before. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { plantToFields } from "@green-garden/bulk";
import { emptyData, makePlan, type Plant } from "@green-garden/storage";
import { plantFromFields } from "../src/drafts.ts";
import { applyMove, editedPlant } from "../src/moves.ts";

const TODAY = "2026-10-18";
/** A full watering for a pot in the open, on a day the plant below is outside. */
const RAIN = [{ date: "2026-10-17", rainMm: 12 }];

const pot: Plant = {
  id: "p1",
  spaceId: "space1",
  name: "Calamondin",
  style: "let_top_dry",
  intervalDays: 7,
  logs: [],
  placement: "outdoor_pot",
  sheltered: false,
  sun: "part_shade",
  lastWatered: "2026-10-10",
  placementHistory: [
    { on: "2026-01-01", placement: "indoor" },
    { on: "2026-10-15", placement: "outdoor_pot" },
  ],
};
const without = (p: Plant, ...keys: string[]): Plant =>
  Object.fromEntries(Object.entries(p).filter(([k]) => !keys.includes(k))) as unknown as Plant;

/** Opens the form on a plant, changes these fields and saves. */
const save = (p: Plant, change: Record<string, string>, today = TODAY): Plant => {
  const opened = { placement: "indoor", sheltered: "", ...plantToFields(p) };
  return editedPlant(p, plantFromFields({ ...opened, ...change }, p, opened), today);
};
const planOf = (p: Plant, today = TODAY) =>
  makePlan({ ...emptyData(), plants: [p] }, today, undefined, RAIN).plants[0]?.waterings[0];

describe("the cover in the edit form, for a plant that has moved", () => {
  it("under cover, the rain does not count; open again, it does", () => {
    const open = planOf(pot);
    const covered = save(pot, { sheltered: "1" });
    // Open: the rain of 17 October is the last watering. Under cover it is still the 10th: due now.
    assert.equal(open?.windowEarliest, "2026-10-21");
    assert.equal(planOf(covered)?.windowEarliest, TODAY);
    const again = save(covered, { sheltered: "0" });
    assert.deepEqual(planOf(again), open);
    assert.deepEqual(again.placementHistory, pot.placementHistory);
  });

  it("corrects the current stay: no move is added and earlier stays are untouched", () => {
    assert.deepEqual(save(pot, { sheltered: "1" }).placementHistory, [
      { on: "2026-01-01", placement: "indoor" },
      { on: "2026-10-15", placement: "outdoor_pot", sheltered: true },
    ]);
  });
});

describe("leaving the ground through the edit form", () => {
  const ground: Plant = {
    ...pot,
    placement: "ground",
    placementHistory: [{ on: "2026-01-01", placement: "outdoor_pot" }],
  };

  it("is planned at its new place, from today", () => {
    const inside = save(ground, { placement: "indoor" });
    assert.deepEqual(inside.placementHistory, [
      { on: "2026-01-01", placement: "outdoor_pot" },
      { on: TODAY, placement: "indoor" },
    ]);
    const later = "2026-10-30";
    const rain = [{ date: "2026-10-20", rainMm: 30 }];
    const plan = (p: Plant) =>
      makePlan({ ...emptyData(), plants: [p] }, later, undefined, rain).plants[0]?.waterings[0];
    // Rain after it came inside does nothing, as for the same plant with no rain at all.
    assert.deepEqual(
      plan(inside),
      makePlan({ ...emptyData(), plants: [inside] }, later).plants[0]?.waterings[0],
    );
  });

  it("into a pot under cover, the cover counts too", () => {
    const covered = save(ground, { placement: "outdoor_pot", sheltered: "1" });
    assert.deepEqual(covered.placementHistory?.at(-1), {
      on: TODAY,
      placement: "outdoor_pot",
      sheltered: true,
    });
  });

  it("back to what the last entry says adds nothing", () => {
    const back = save(ground, { placement: "outdoor_pot" });
    assert.deepEqual(back.placementHistory, ground.placementHistory);
  });
});

describe("edits that leave the history alone", () => {
  it("an untouched save returns the same plant", () => {
    const ground: Plant = { ...pot, placement: "ground" };
    // Its fields and its last entry differ: only an edit brings them together.
    const differs: Plant = { ...pot, sheltered: true };
    for (const p of [pot, ground, differs, without(pot, "placementHistory", "sheltered")])
      assert.deepEqual(save(p, {}), p);
  });

  it("going to the ground, and the cover while there, keep it as it was", () => {
    const planted = save(pot, { placement: "ground" });
    assert.deepEqual(planted, { ...pot, placement: "ground" });
    assert.deepEqual(save(planted, { sheltered: "1" }).placementHistory, pot.placementHistory);
  });

  it("a plant without a history gets none", () => {
    const plain = without(pot, "placementHistory");
    for (const p of [
      save(plain, { sheltered: "1" }),
      save(plain, { placement: "ground" }),
      save({ ...plain, placement: "ground" }, { placement: "indoor" }),
    ])
      assert.equal("placementHistory" in p, false);
  });

  it("a flip between indoors and a pot waits for the move sheet, which then dates it", () => {
    const flipped = save(pot, { placement: "indoor" });
    assert.deepEqual(flipped, pot);
    const moved = applyMove({ ...emptyData(), plants: [flipped] }, "p1", { on: TODAY }, TODAY);
    assert.deepEqual(moved?.plants[0]?.placementHistory?.at(-1), {
      on: TODAY,
      placement: "indoor",
    });
  });
});
