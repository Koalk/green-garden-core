// SPDX-License-Identifier: AGPL-3.0-only

/** The edit form as rendered, saved without a change: the garden file stays the same. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { plantToFields } from "@green-garden/bulk";
import { exportData, spaceView, type Plant } from "@green-garden/storage";
import { plantFromFields } from "../src/drafts.ts";
import { fixtureData } from "../src/fixture.ts";
import { readImportFile } from "../src/index.ts";
import { careDetailsHtml, modalHtml } from "../src/modal.ts";
import { withCatalogueOutdoor } from "../src/outdoor.ts";
import { SPECIES } from "../src/pilot-data.ts";

const NEW = "from_a_newer_build";

/** The form's named values as the browser would send them. */
function formValues(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [tag] of html.matchAll(/<input[^>]*>/g)) {
    const name = /\sname="([^"]*)"/.exec(tag)?.[1];
    if (name !== undefined && name !== "speciesSearch")
      out[name] = /\svalue="([^"]*)"/.exec(tag)?.[1] ?? "";
  }
  for (const [, name = "", options = ""] of html.matchAll(
    /<select name="([^"]*)"[^>]*>(.*?)<\/select>/gs,
  ))
    out[name] =
      /value="([^"]*)" selected/.exec(options)?.[1] ?? /value="([^"]*)"/.exec(options)?.[1] ?? "";
  return out;
}

describe("the rendered edit form, saved untouched", () => {
  it("leaves every plant of the sample garden as it was, unknown keys and values included", () => {
    const raw = JSON.parse(exportData(fixtureData("2026-11-10"))) as {
      plants: Record<string, unknown>[];
    };
    for (const p of raw.plants)
      Object.assign(p, { [NEW]: { a: 1 }, potMaterial: NEW, dormancy: NEW, soilType: "standard" });
    const { data } = readImportFile(JSON.stringify(raw));
    assert.ok(data.plants.length > 0);
    const plants = data.plants.map((p): Plant => {
      const fields = plantToFields(p);
      const form = formValues(
        modalHtml({
          fields,
          rooms: spaceView(data).rooms,
          title: "Edit",
          plantId: p.id,
          care: careDetailsHtml(fields, { open: true }),
        }),
      );
      assert.ok("intervalDays" in form && "addedOn" in form && "roomId" in form);
      // Without `opened` as well, the way a resumed draft is saved.
      assert.deepEqual(plantFromFields(form, p), plantFromFields(form, p, form));
      return { ...plantFromFields(form, p, form), id: p.id, spaceId: p.spaceId };
    });
    assert.deepEqual(plants, data.plants);
    const file = (d: typeof data): unknown => JSON.parse(exportData(d));
    assert.deepEqual(file({ ...data, plants }), file(data));
  });
});

describe("catalogue facts for plants outside", () => {
  const row = SPECIES.find((s) => s.outdoor?.dormancy !== undefined);
  assert.ok(row?.outdoor);

  it("do not take the place of a value set aside on load", () => {
    const raw = JSON.parse(exportData(fixtureData("2026-11-10"))) as {
      plants: Record<string, unknown>[];
    };
    for (const p of raw.plants) p["dormancy"] = NEW;
    const { data } = readImportFile(JSON.stringify(raw));
    const plants = data.plants.map((p) => withCatalogueOutdoor(p, row));
    const out = JSON.parse(exportData({ ...data, plants })) as typeof raw;
    for (const p of out.plants) assert.equal(p["dormancy"], NEW);
  });

  it("follow a change of species, and leave a kept value alone without one", () => {
    const old = {
      ...{ id: "p1", spaceId: "s1", name: "A", style: "let_top_dry", intervalDays: 7 },
      ...{ species: "Old species", rootDepth: "deep", establishingIntervalDays: 99 },
    } as Plant;
    const form = plantToFields(old);
    const same = withCatalogueOutdoor(plantFromFields(form, old, form), row);
    assert.equal(same.establishingIntervalDays, 99);
    const changed = withCatalogueOutdoor(
      plantFromFields({ ...form, species: row.scientificName }, old, form),
      row,
    );
    for (const k of [
      "rootDepth",
      "droughtTolerance",
      "dormancy",
      "establishmentSeasons",
      "establishingIntervalDays",
    ] as const)
      assert.equal(changed[k], row.outdoor?.[k], k);
  });
});
