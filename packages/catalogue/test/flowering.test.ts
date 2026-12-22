// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- tests poke into untyped JSON */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { isFloweringMonth, validateCatalogue } from "../src/index.ts";

const dir = new URL("../../../catalogue-draft/", import.meta.url);
const read = (f: string): any => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe("flowering months and the pollination flag", () => {
  const base = read("aglaonema.json");
  const mutate = (fn: (care: Record<string, any>) => void): string[] => {
    const f = clone(base);
    fn(f.entries[0].care);
    return validateCatalogue(f);
  };
  const v = (value: unknown): Record<string, unknown> => ({
    value,
    source: "author",
    confidence: "guess",
  });
  const unknown = { value: null, source: null, confidence: "unknown" };

  it("accepts months 1 to 12 in ascending order, a window across the new year, and a boolean flag", () => {
    assert.deepEqual(
      mutate((c) => {
        c["floweringMonths"] = v([4, 5, 6]);
        c["needsPollination"] = v(true);
      }),
      [],
    );
    assert.deepEqual(
      mutate((c) => {
        c["floweringMonths"] = v([1, 2, 11, 12]);
        c["needsPollination"] = v(false);
      }),
      [],
    );
  });

  it("both fields are optional and may be unknown", () => {
    assert.deepEqual(
      mutate((c) => {
        delete c["floweringMonths"];
        delete c["needsPollination"];
      }),
      [],
    );
    assert.deepEqual(
      mutate((c) => {
        c["floweringMonths"] = unknown;
        c["needsPollination"] = unknown;
      }),
      [],
    );
  });

  it("rejects bad month lists", () => {
    for (const bad of [[], [0], [13], [4.5], ["4"], [5, 4], [4, 4], 4, "April"]) {
      const errs = mutate((c) => {
        c["floweringMonths"] = v(bad);
      });
      assert.ok(
        errs.some((x) => x.includes(".floweringMonths:")),
        `${JSON.stringify(bad)}: ${errs.join("|")}`,
      );
    }
  });

  it("rejects a pollination flag that is not a boolean", () => {
    for (const bad of ["yes", 1, "true", [true]]) {
      const errs = mutate((c) => {
        c["needsPollination"] = v(bad);
      });
      assert.ok(
        errs.some((x) => x.includes(".needsPollination:")),
        `${JSON.stringify(bad)}: ${errs.join("|")}`,
      );
    }
  });

  it("needs a source like every other value", () => {
    const errs = mutate((c) => {
      c["floweringMonths"] = { value: [6], source: "nowhere", confidence: "guess" };
    });
    assert.ok(
      errs.some((x) => x.includes(".floweringMonths:")),
      errs.join("|"),
    );
  });
});

describe("isFloweringMonth", () => {
  it("reads the months as northern-hemisphere months", () => {
    assert.equal(isFloweringMonth([3, 4, 5], 4, "north"), true);
    assert.equal(isFloweringMonth([3, 4, 5], 6, "north"), false);
  });

  it("shifts by six months in the southern hemisphere", () => {
    assert.equal(isFloweringMonth([3, 4, 5], 10, "south"), true);
    assert.equal(isFloweringMonth([3, 4, 5], 4, "south"), false);
    assert.equal(isFloweringMonth([11, 12], 5, "south"), true);
    assert.equal(isFloweringMonth([11, 12], 6, "south"), true);
    assert.equal(isFloweringMonth([1], 7, "south"), true);
  });

  it("is false when the months are unknown or the month is out of range", () => {
    assert.equal(isFloweringMonth(undefined, 4, "north"), false);
    assert.equal(isFloweringMonth(null, 4, "north"), false);
    assert.equal(isFloweringMonth([4], 0, "north"), false);
    assert.equal(isFloweringMonth([4], 16, "south"), false);
  });
});

describe("shipped flowering data", () => {
  const entries = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => read(f).entries[0]);
  const months = (id: string): unknown =>
    entries.find((e) => e.id === id)?.care.floweringMonths?.value;
  const pollination = (id: string): unknown =>
    entries.find((e) => e.id === id)?.care.needsPollination?.value;

  it("the fruiting species carry their flowering months", () => {
    assert.deepEqual(months("fragaria-x-ananassa"), [3, 4, 5]);
    assert.deepEqual(months("citrus-x-microcarpa"), [3, 4, 5, 6, 7, 8]);
    assert.deepEqual(months("olea-europaea"), [6, 7, 8]);
  });

  it("strawberry needs pollination to set fruit; the others stay unknown", () => {
    assert.equal(pollination("fragaria-x-ananassa"), true);
    assert.equal(pollination("citrus-x-microcarpa"), undefined);
    assert.equal(pollination("olea-europaea"), undefined);
  });

  it("tomato, pepper and courgette carry their flowering months and need pollination", () => {
    assert.deepEqual(months("solanum-lycopersicum"), [6, 7, 8, 9, 10, 11]);
    assert.deepEqual(months("capsicum-annuum"), [6, 7, 8]);
    assert.deepEqual(months("cucurbita-pepo"), [6, 7, 8]);
    for (const id of ["solanum-lycopersicum", "capsicum-annuum", "cucurbita-pepo"])
      assert.equal(pollination(id), true, id);
  });

  it("a pollination flag no page we read supports is not marked checked", () => {
    const flag = (id: string): any => entries.find((e) => e.id === id)?.care.needsPollination;
    assert.equal(flag("solanum-lycopersicum")?.confidence, "checked");
    assert.equal(flag("cucurbita-pepo")?.confidence, "checked");
    assert.equal(flag("capsicum-annuum")?.source, "author");
    assert.equal(flag("capsicum-annuum")?.confidence, "from_knowledge_verify");
  });
});

describe("toxicity of the fruiting crops", () => {
  const tox = (id: string): any => read(`${id}.json`).entries[0].toxicity;
  const grades = (id: string): string[] =>
    tox(id).exposures.map((x: any) => `${x.who}:${x.route}:${x.severity}`);

  it("tomato leaves and stems are graded for pets and people, never as harmless", () => {
    assert.deepEqual(grades("solanum-lycopersicum"), [
      "cat:ingest:3",
      "dog:ingest:3",
      "child:ingest:2",
      "adult:ingest:2",
    ]);
  });

  it("pepper stays not assessed: no page we read grades the plant", () => {
    assert.equal(tox("capsicum-annuum").status, "unknown");
    assert.deepEqual(grades("capsicum-annuum"), []);
  });

  it("courgette is level 0 for cats and dogs only; people stay ungraded", () => {
    assert.deepEqual(grades("cucurbita-pepo"), ["cat:ingest:0", "dog:ingest:0"]);
  });
});
