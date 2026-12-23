// SPDX-License-Identifier: AGPL-3.0-only

/** The page with a garden whose known fields hold values this build does not know. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detailRows, draftFromSettings, improveRows, plantFromFields } from "@green-garden/bulk";
import { exportData, makePlan } from "@green-garden/storage";
import { setLocale } from "@green-garden/i18n";
import { fixtureData } from "../src/fixture.ts";
import { detailHtml, improveHtml } from "../src/improve-view.ts";
import { plantRows, readImportFile, warnings, windowsFor } from "../src/index.ts";
import { remindersHtml } from "../src/reminders-form.ts";
import { planningHtml, saveSettings, settingsHtml } from "../src/settings-view.ts";

type Loose = Record<string, unknown>;

const TODAY = "2026-11-10";
const NEW = "from_a_newer_build";
const PLANT_FIELDS = [
  ...["light", "drainage", "growthClass", "placement", "potMaterial", "soilType", "plantSize"],
  ...["sun", "groundSoil", "draught", "establishmentSeasons", "rootDepth", "droughtTolerance"],
  "dormancy",
];
const SETTINGS_FIELDS = [
  ...["hemisphere", "country", "climate", "winterMin", "measure", "amountMode", "wording"],
  "questions",
];

/** The sample garden with every one of those fields unknown, on every plant and room. */
function unknownEverywhere(): string {
  const raw = JSON.parse(exportData(fixtureData(TODAY))) as {
    plants: Loose[];
    rooms: Loose[];
    settings: Loose;
  };
  for (const p of raw.plants) {
    for (const k of PLANT_FIELDS) p[k] = NEW;
    p["fieldSources"] = { intervalDays: NEW, light: NEW };
    p["logs"] = [...(p["logs"] as unknown[]), { date: TODAY, outcome: NEW }];
  }
  for (const r of raw.rooms) r["light"] = NEW;
  for (const k of SETTINGS_FIELDS) raw.settings[k] = NEW;
  raw.settings["household"] = { pets: ["cat", NEW] };
  return JSON.stringify(raw);
}

/** Rows as text, without the values set aside on the plants they carry (no view reads those). */
const shown = (rows: unknown): string =>
  JSON.stringify(rows, (k, v: unknown) => (k === "valuesNotRead" ? undefined : v));

describe("the page with values this build does not know", () => {
  setLocale("en-GB");
  const { data } = readImportFile(unknownEverywhere());

  it("every view renders, without the raw value, a missing text or a bad number", () => {
    const plan = makePlan(data, TODAY);
    const html = [
      settingsHtml(data, draftFromSettings(data.settings)),
      planningHtml(data, TODAY),
      remindersHtml(data),
      improveHtml(data, TODAY, new Set()),
      ...data.plants.map((p) => detailHtml(data, p.id)),
      shown(plantRows(plan, windowsFor(data, TODAY), data)),
      shown(warnings(plan, data, TODAY)),
      shown(improveRows(data, TODAY)),
      shown(data.plants.map((p) => detailRows(data, p.id))),
    ];
    assert.equal(plan.plants.length, data.plants.length);
    for (const text of html) assert.doesNotMatch(text, /from_a_newer_build|undefined|NaN/);
  });

  it("saving the settings form and a plant's form untouched keeps the unknown values", () => {
    const form = new Map([
      ["hemisphere", "north"],
      ["country", "auto"],
      ["measure", "mug"],
      ["amountMode", "qualitative"],
      ["wording", "uk"],
    ]);
    const fields = {
      get: (k: string) => form.get(k) ?? null,
      getAll: (k: string) => (k === "pets" ? ["cat"] : []),
    };
    const saved = saveSettings(data, fields);
    const plants = saved.plants.map((p) => ({
      ...plantFromFields(
        { plantName: p.name, style: p.style, intervalDays: String(p.intervalDays) },
        p,
      ),
      id: p.id,
      spaceId: p.spaceId,
    }));
    const out = JSON.parse(exportData({ ...saved, plants })) as {
      plants: Loose[];
      settings: Loose;
    };
    for (const p of out.plants) for (const k of PLANT_FIELDS) assert.equal(p[k], NEW, k);
    for (const k of SETTINGS_FIELDS) assert.equal(out.settings[k], NEW, k);
    assert.deepEqual(out.settings["household"], { pets: ["cat", NEW] });
  });
});
