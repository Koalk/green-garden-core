// SPDX-License-Identifier: AGPL-3.0-only

/** Saving the edit form changes what the form edits, and nothing else. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Plant } from "@green-garden/storage";
import { plantFromFields } from "../src/drafts.ts";

/** Every plant field, a key from a newer build and a value set aside on load. */
const FULL = {
  id: "p1",
  spaceId: "s1",
  name: "Fern",
  style: "keep_moist",
  intervalDays: 4,
  logs: [{ date: "2026-05-01", outcome: "done" }],
  species: "Nephrolepis exaltata",
  roomId: "r1",
  lastWatered: "2026-05-01",
  source: "a book",
  potDiameterCm: 14,
  potHeightCm: 12,
  restFactor: 1.5,
  dryTolDays: 2,
  wetTolDays: 1,
  drainage: "hole",
  placement: "outdoor_pot",
  placementHistory: [{ on: "2026-04-01", placement: "outdoor_pot", sheltered: true }],
  sheltered: true,
  directSun: [{ from: 7, to: 11 }],
  fieldSources: { intervalDays: "catalogue", sheltered: "default", directSun: "default" },
  addedOn: "2026-03-01",
  addedOnEstimated: true,
  anchor: "2026-05-05",
  notBefore: "2026-05-03",
  adjustmentDays: 1,
  doneStreak: 2,
  lastRepotted: "2026-03-02",
  growthClass: "fast",
  light: "medium",
  potMaterial: "terracotta",
  soilType: "peat_free",
  plantSize: "large",
  sun: "part_shade",
  groundSoil: "clay",
  draught: "yes",
  mulched: true,
  plantedOn: "2026-03-03",
  establishmentSeasons: 2,
  rootDepth: "deep",
  droughtTolerance: "high",
  establishingIntervalDays: 5,
  reminderOnly: true,
  unmatched: true,
  calibration: { mlPerSecond: 40 },
  batch: { id: "b1", split: ["Q-POT"] },
  stamps: { name: "0001" },
  checkpoint: { cutoff: "2026-04-01", seed: {} },
  valuesNotRead: [
    { path: ["dormancy"], value: "from_a_newer_build" },
    { path: ["growthClass"], value: "from_a_newer_build", read: "fast" },
  ],
  fromANewerBuild: { kept: true },
} as unknown as Plant;

/** What the form holds when it opens on that plant. */
const FORM = {
  plantName: "Fern",
  style: "keep_moist",
  intervalDays: "4",
  species: "Nephrolepis exaltata",
  roomId: "r1",
  lastWatered: "2026-05-01",
  source: "a book",
  potDiameterCm: "14",
  potHeightCm: "12",
  restFactor: "1.5",
  dryTolDays: "2",
  wetTolDays: "1",
  drainage: "hole",
  placement: "outdoor_pot",
  sheltered: "1",
  directSun: "7-11",
  addedOn: "2026-03-01",
};

type Loose = Record<string, unknown>;

const without = (p: object, ...keys: string[]): Loose =>
  Object.fromEntries(Object.entries(p).filter(([k]) => !keys.includes(k)));

describe("saving the edit form", () => {
  it("untouched, returns the same plant", () => {
    assert.deepEqual(plantFromFields(FORM, FULL), without(FULL, "id", "spaceId"));
  });

  it("untouched, adds nothing to a plant with few fields", () => {
    const old = {
      id: "p",
      spaceId: "s",
      name: "A",
      style: "let_top_dry",
      intervalDays: 7,
    } as const;
    const form = {
      ...Object.fromEntries(Object.keys(FORM).map((k) => [k, ""])),
      ...{ plantName: "A", style: "let_top_dry", intervalDays: "7" },
      ...{ placement: "indoor", drainage: "hole", source: "manual entry" },
    };
    assert.deepEqual(plantFromFields(form, old), without(old, "id", "spaceId"));
  });

  it("keeps a stored value the form cannot show, as long as the form was not touched there", () => {
    // The room list does not offer the room, so the form opened with none.
    const opened = { ...FORM, roomId: "" };
    assert.equal(plantFromFields({ ...opened, plantName: "B" }, FULL, opened).roomId, "r1");
    assert.equal(plantFromFields({ ...opened, roomId: "r2" }, FULL, opened).roomId, "r2");
  });

  it("clearing a field removes it, and only it", () => {
    for (const k of [
      ...["roomId", "lastWatered", "source", "potDiameterCm", "potHeightCm"],
      ...["restFactor", "dryTolDays", "wetTolDays", "sheltered", "directSun"],
    ])
      assert.deepEqual(
        plantFromFields({ ...FORM, [k]: "" }, FULL, FORM),
        without(FULL, "id", "spaceId", k),
        k,
      );
    assert.deepEqual(
      plantFromFields({ ...FORM, addedOn: "" }, FULL),
      without(FULL, "id", "spaceId", "addedOn", "addedOnEstimated"),
    );
  });

  it("an edited field changes, and cover and sun become the user's own", () => {
    const next = plantFromFields(
      { ...FORM, potDiameterCm: "20", drainage: "cachepot", placement: "ground", sheltered: "0" },
      FULL,
    );
    assert.deepEqual(next, {
      ...without(FULL, "id", "spaceId"),
      potDiameterCm: 20,
      drainage: "cachepot",
      placement: "ground",
      sheltered: false,
      fieldSources: { ...FULL.fieldSources, sheltered: "user" },
    });
  });

  it("another species drops the facts of the old one, and no other field", () => {
    const facts = [
      ...["rootDepth", "droughtTolerance", "establishmentSeasons", "establishingIntervalDays"],
      ...["dormancy", "unmatched", "reminderOnly"],
    ];
    for (const species of ["Monstera deliciosa", ""]) {
      const next = plantFromFields({ ...FORM, species }, FULL) as Loose;
      assert.deepEqual(next, {
        ...without(FULL, "id", "spaceId", "species", ...facts),
        ...(species === "" ? {} : { species }),
        // The unknown dormancy was the old species' too; the other set-aside value stays.
        valuesNotRead: [{ path: ["growthClass"], value: "from_a_newer_build", read: "fast" }],
      });
    }
  });
});

describe("a new plant from the form", () => {
  it("holds what was filled in and nothing else", () => {
    const f = { ...FORM, addedOn: "", potHeightCm: "", directSun: "", restFactor: "" };
    assert.deepEqual(plantFromFields(f, undefined), {
      name: "Fern",
      style: "keep_moist",
      intervalDays: 4,
      logs: [],
      species: "Nephrolepis exaltata",
      roomId: "r1",
      lastWatered: "2026-05-01",
      source: "a book",
      potDiameterCm: 14,
      dryTolDays: 2,
      wetTolDays: 1,
      placement: "outdoor_pot",
      sheltered: true,
      fieldSources: { sheltered: "user" },
    });
  });

  it("gets the defaults for an empty form", () => {
    assert.deepEqual(plantFromFields({}, undefined), {
      name: "Unnamed",
      style: "let_top_dry",
      intervalDays: 7,
      logs: [],
    });
  });
});
