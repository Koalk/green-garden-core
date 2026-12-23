// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A known field can hold a value this build does not know (two builds of one format version). Such a
 * value is either still in the next export or named in a warning, and nothing that reads the garden
 * ever meets it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SOURCED_FIELDS,
  VERSION,
  exportData,
  importData,
  logOutcome,
  makePlan,
  merge,
  plantText,
  resolve,
  type AppData,
  type SourcedField,
} from "../src/index.ts";

type Loose = Record<string, unknown>;
type Path = readonly (string | number)[];

const TODAY = "2026-11-10";
const NEW = "from_a_newer_build";
const S1 = "0190000000a0-0000-00000000000000aa";
const S2 = "0190000000b0-0000-00000000000000bb";
const D1 = "00000000000000aa";
const D2 = "00000000000000bb";

/** A file in which every field with a fixed set of values holds a value this build knows. */
function known(): Loose {
  return {
    format: "green-garden-export",
    version: VERSION,
    spaces: [{ id: "space1", name: "Home", awayDates: ["2026-11-20"] }],
    plants: [
      {
        id: "p1",
        name: "Fern",
        style: "keep_moist",
        intervalDays: 4,
        logs: [
          { date: "2026-11-01", outcome: "done", id: "0000000000000001", at: "0" },
          { date: "2026-11-05", outcome: "done", id: "0000000000000002", at: "0" },
        ],
        lastWatered: "2026-11-01",
        roomId: "r1",
        spaceId: "space1",
        drainage: "hole",
        growthClass: "slow",
        placement: "outdoor_pot",
        potMaterial: "plastic",
        soilType: "standard",
        plantSize: "small",
        sun: "shade",
        groundSoil: "loam",
        placementHistory: [
          { on: "2026-10-01", placement: "indoor" },
          { on: "2026-10-20", placement: "outdoor_pot" },
        ],
        draught: "no",
        establishmentSeasons: 2,
        rootDepth: "medium",
        droughtTolerance: "high",
        dormancy: "winter",
        addedOn: "2026-09-01",
        batch: {
          id: "b1",
          split: ["Q-MAT"],
          filled: {
            "Q-SUN": { from: "p2", before: { fields: { sun: null }, sources: { light: "user" } } },
          },
        },
        fieldSources: { intervalDays: "catalogue", light: "default" },
      },
    ],
    rooms: [{ id: "r1", name: "Kitchen", spaceId: "space1", light: "medium" }],
    pins: [{ plantId: "p1", date: "2026-11-19" }],
    settings: {
      hemisphere: "north",
      horizonDays: 14,
      country: "GB",
      climate: "oceanic_wet",
      winterMin: "H4",
      measure: "glass",
      amountMode: "precise",
      wording: "us",
      household: { pets: ["cat"], children: true },
      reminders: {
        enabled: true,
        time: "07:30",
        email: "me@example.org",
        smtp: { host: "smtp.example.org", port: 587, secure: "tls" },
      },
      questions: "on",
      prefs: { preferredWeekdays: [1], unavailableWeekdays: [], preLeaveWatering: true },
    },
    sync: { device: D1, stamp: "0" },
  };
}

function at(v: unknown, path: Path): unknown {
  return path.reduce<unknown>(
    (acc, k) => (acc as Record<string | number, unknown> | undefined)?.[k],
    v,
  );
}

/** The known file with one value set. */
function withValue(path: Path, value: unknown): Loose {
  const file = structuredClone(known());
  const parent = at(file, path.slice(0, -1)) as Record<string | number, unknown>;
  parent[path[path.length - 1] as string] = value;
  return file;
}

const without = (s: AppData["settings"], key: string): AppData["settings"] =>
  Object.fromEntries(
    Object.entries(s).filter(([k]) => k !== key),
  ) as unknown as AppData["settings"];
const load = (file: unknown) => importData(JSON.stringify(file), { keepInvalid: true });
const file = (data: AppData): Loose => JSON.parse(exportData(data)) as Loose;

// ---------- every field with a fixed set of values, worked out from the types ----------

type IsChoice<T> = [T] extends [string]
  ? string extends T
    ? false
    : true
  : [T] extends [number]
    ? number extends T
      ? false
      : true
    : false;
type Join<P extends string, K extends string> = P extends "" ? K : `${P}.${K}`;
/** The dotted path of every choice field in `T`: `[]` for a list's items, `*` for a map's values. */
type ChoicePaths<T, P extends string = ""> = [NonNullable<T>] extends [never]
  ? never
  : unknown extends T
    ? never
    : IsChoice<NonNullable<T>> extends true
      ? P
      : NonNullable<T> extends readonly (infer E)[]
        ? ChoicePaths<E, `${P}[]`>
        : NonNullable<T> extends object
          ? {
              [K in keyof NonNullable<T> & string]-?: ChoicePaths<
                NonNullable<T>[K],
                Join<P, string extends K ? "*" : K>
              >;
            }[keyof NonNullable<T> & string]
          : never;

/**
 * Where each choice field sits in the sample file. `Record` over the types: a new choice field in the
 * format does not compile until it has a line here, and the line is then tested. (`sync` is left out: it
 * has no such field, and its open type would hide one.)
 */
const CHOICES: Record<ChoicePaths<Omit<AppData, "sync">>, Path> = {
  "plants[].style": ["plants", 0, "style"],
  "plants[].logs[].outcome": ["plants", 0, "logs", 0, "outcome"],
  "plants[].light": ["plants", 0, "light"],
  "plants[].drainage": ["plants", 0, "drainage"],
  "plants[].growthClass": ["plants", 0, "growthClass"],
  "plants[].placement": ["plants", 0, "placement"],
  "plants[].potMaterial": ["plants", 0, "potMaterial"],
  "plants[].soilType": ["plants", 0, "soilType"],
  "plants[].plantSize": ["plants", 0, "plantSize"],
  "plants[].sun": ["plants", 0, "sun"],
  "plants[].groundSoil": ["plants", 0, "groundSoil"],
  "plants[].placementHistory[].placement": ["plants", 0, "placementHistory", 0, "placement"],
  "plants[].draught": ["plants", 0, "draught"],
  "plants[].establishmentSeasons": ["plants", 0, "establishmentSeasons"],
  "plants[].rootDepth": ["plants", 0, "rootDepth"],
  "plants[].droughtTolerance": ["plants", 0, "droughtTolerance"],
  "plants[].dormancy": ["plants", 0, "dormancy"],
  "plants[].batch.filled.*.before.sources.*": [
    ...["plants", 0, "batch", "filled", "Q-SUN", "before", "sources", "light"],
  ],
  ...(Object.fromEntries(
    SOURCED_FIELDS.map((f) => [`plants[].fieldSources.${f}`, ["plants", 0, "fieldSources", f]]),
  ) as unknown as Record<`plants[].fieldSources.${SourcedField}`, Path>),
  "rooms[].light": ["rooms", 0, "light"],
  "settings.hemisphere": ["settings", "hemisphere"],
  "settings.country": ["settings", "country"],
  "settings.climate": ["settings", "climate"],
  "settings.winterMin": ["settings", "winterMin"],
  "settings.measure": ["settings", "measure"],
  "settings.amountMode": ["settings", "amountMode"],
  "settings.wording": ["settings", "wording"],
  "settings.household.pets[]": ["settings", "household", "pets", 0],
  "settings.reminders.smtp.secure": ["settings", "reminders", "smtp", "secure"],
  "settings.questions": ["settings", "questions"],
};

describe("every field with a fixed set of values", () => {
  for (const [name, path] of Object.entries(CHOICES)) {
    it(`${name}: an unknown value is in the next export and in the one after`, () => {
      const first = load(withValue(path, NEW));
      const out = file(first.data);
      assert.equal(at(out, path), NEW);
      assert.equal(at(file(load(out).data), path), NEW);
    });

    it(`${name}: an unknown value changes no other part of the file`, () => {
      // An unreadable plant is kept as it came, so it is compared with itself.
      const start = withValue(path, NEW);
      const out = file(load(start).data);
      if (name !== "plants[].style") assert.deepEqual(out, start);
    });

    it(`${name}: the plan and a new log work with the unknown value`, () => {
      const data = load(withValue(path, NEW)).data;
      const plan = makePlan(data, TODAY);
      assert.deepEqual(plan.issues, []);
      assert.doesNotMatch(JSON.stringify(plan), /NaN|null|from_a_newer_build/);
      const logged = logOutcome(data, "p1", "done", TODAY);
      assert.equal(at(file(logged), path), NEW);
    });
  }

  it("the plan is the one the field's absence gives", () => {
    for (const [name, path] of Object.entries(CHOICES)) {
      if (/style$|\[\]\.outcome|History|pets|batch/.test(name)) continue;
      const kept = makePlan(load(withValue(path, NEW)).data, TODAY);
      const absent = makePlan(load(withValue(path, undefined)).data, TODAY);
      assert.deepEqual(kept, absent, name);
    }
  });
});

describe("unknown values and keys, together", () => {
  it("a file of only known values comes back exactly as it was, with nothing set aside", () => {
    const res = load(known());
    assert.deepEqual(res.warnings, []);
    assert.deepEqual(file(res.data), known());
    assert.doesNotMatch(JSON.stringify(res.data), /valuesNotRead/);
  });

  it("unknown keys inside spaces, pins, batch, household, prefs and the rest come back", () => {
    const paths: Path[] = [
      ["spaces", 0, "colour"],
      ["pins", 0, "why"],
      ["plants", 0, "batch", "colour"],
      ["plants", 0, "batch", "filled", "Q-SUN", "when"],
      ["plants", 0, "fieldSources", "humidity"],
      ["plants", 0, "placementHistory", 1, "why"],
      ["settings", "household", "birds"],
      ["settings", "prefs", "quietHours"],
    ];
    const f = structuredClone(known());
    for (const p of paths) (at(f, p.slice(0, -1)) as Loose)[String(p[p.length - 1])] = { a: [1] };
    const res = load(f);
    assert.deepEqual(res.warnings, []);
    assert.deepEqual(file(res.data), f);
    assert.deepEqual(file(load(file(res.data)).data), f);
  });

  it("a badly typed value in a known field is kept or named too", () => {
    for (const [path, value] of [
      [["plants", 0, "adjustmentDays"], "two"],
      [["plants", 0, "plantedOn"], "last spring"],
      [["plants", 0, "mulched"], "a bit"],
      [["plants", 0, "calibration"], { factor: "big" }],
      [["rooms", 0, "calibration"], { factor: -1 }],
      [["settings", "horizonDays"], 0],
      [["settings", "latitude"], 95],
      [["settings", "weekStart"], 9],
      [["settings", "household"], "just me"],
      [["settings", "household", "children"], 3],
      [
        ["settings", "prefs", "preferredWeekdays"],
        [1, "payday"],
      ],
      [["settings", "prefs", "preLeaveWatering"], "ask"],
      [["settings", "reminders", "time"], "dawn"],
      [["questionState"], { p1: { never: { "Q-MAT": "this year" } } }],
      [["seasonal"], { leftOutUntil: { p1: "spring" } }],
    ] as [Path, unknown][]) {
      const out = file(load(withValue(path, value)).data);
      assert.deepEqual(at(out, path), value, path.join("."));
    }
    for (const [path, value] of [
      [["plants", 0, "lastWatered"], "yesterday"],
      [["plants", 0, "logs"], "none"],
      [["plants", 0, "logs", 0, "mm"], "lots"],
      [["plants", 0, "stamps"], "x"],
      [["plants", 0, "directSun"], [0, 4, 8, 12].map((h) => ({ from: h, to: h + 1 }))],
      [["spaces", 0, "awayDates"], "all of May"],
      [["rooms"], "one"],
      [["rooms"], null],
      [["plants"], "none"],
      [["plants"], null],
      [["plants", 0, "logs"], null],
      [["settings"], "default"],
      [["questionState"], 3],
      [["sync", "stamp"], "x"],
    ] as [Path, unknown][]) {
      const res = load(withValue(path, value));
      const said = res.issues.map((i) => JSON.stringify(i)).join();
      assert.match(said, /import\./, path.join("."));
    }
  });

  it("a password or an exact home point is never kept, and the warning names only the key", () => {
    const f = structuredClone(known());
    (at(f, ["settings", "reminders", "smtp"]) as Loose)["password"] = "hunter2";
    (at(f, ["settings"]) as Loose)["weather"] = { enabled: true, lat: 12.345678, place: "12.3456" };
    const res = load(f);
    const text = exportData(res.data);
    assert.doesNotMatch(text + JSON.stringify(res.issues), /hunter2|12\.345/);
    assert.deepEqual(
      res.issues.map((i) => i.params["field"]),
      ["reminders.smtp.password", "weather.place", "weather.lat"],
    );
  });
});

describe("a kept value and what the person does next", () => {
  it("a value the person chooses replaces the kept one", () => {
    const data = load(withValue(["plants", 0, "sun"], NEW)).data;
    const chosen = { ...data, plants: data.plants.map((p) => ({ ...p, sun: "shade" as const })) };
    assert.equal(at(file(chosen), ["plants", 0, "sun"]), "shade");
  });

  it("unknown pets stay when the known ones change, or when the household is cleared", () => {
    const data = load(withValue(["settings", "household", "pets"], ["cat", "parrot"])).data;
    assert.deepEqual(data.settings.household?.pets, ["cat"]);
    const dog = {
      ...data,
      settings: { ...data.settings, household: { pets: ["dog" as const] } },
    };
    assert.deepEqual(at(file(dog), ["settings", "household", "pets"]), ["dog", "parrot"]);
    const none = file({ ...data, settings: without(data.settings, "household") });
    assert.deepEqual(at(none, ["settings", "household", "pets"]), ["parrot"]);
  });

  it("cleared reminders do not come back", () => {
    const data = load(withValue(["settings", "reminders", "smtp", "secure"], NEW)).data;
    const cleared = file({ ...data, settings: without(data.settings, "reminders") });
    assert.equal(at(cleared, ["settings", "reminders"]), undefined);
  });

  it("the question state of a deleted plant does not come back", () => {
    const data = load(withValue(["questionState"], { p1: { lastAskedOn: "soon" } })).data;
    assert.equal(file({ ...data, plants: [] })["questionState"], undefined);
  });

  it("the plant's own text shows the kept value", () => {
    const data = load(withValue(["plants", 0, "sun"], NEW)).data;
    const text = plantText(data.plants[0] as AppData["plants"][number]);
    assert.equal((JSON.parse(text) as Loose)["sun"], NEW);
    assert.doesNotMatch(text, /valuesNotRead/);
  });
});

describe("merging copies with kept values", () => {
  const copy = (device: string, stamp: string, sun: string, extraLog?: Loose): AppData => {
    const f = withValue(["plants", 0, "sun"], sun);
    const plant = at(f, ["plants", 0]) as Loose;
    plant["stamps"] = { sun: stamp };
    if (extraLog !== undefined) (plant["logs"] as Loose[]).push(extraLog);
    f["sync"] = { device, stamp };
    return load(f).data;
  };
  const log = { date: "2026-11-06", outcome: NEW, id: "0000000000000003", at: S1 };

  it("the later change wins, known or not, and unknown log entries are united", () => {
    const old = copy(D1, S1, NEW, log);
    const newer = copy(D2, S2, "shade");
    for (const doc of [merge(old, newer).doc, merge(newer, old).doc]) {
      const p = at(file(doc), ["plants", 0]) as Loose;
      assert.equal(p["sun"], "shade");
      assert.equal((p["logs"] as Loose[]).filter((l) => l["outcome"] === NEW).length, 1);
      assert.equal(doc.plants[0]?.logs?.length, 2);
    }
    const kept = merge(copy(D1, S1, "shade"), copy(D2, S2, NEW)).doc;
    assert.equal(kept.plants[0]?.sun, undefined);
    assert.equal(at(file(kept), ["plants", 0, "sun"]), NEW);
  });

  it("choosing the unknown side of a conflict keeps it out of the plant's fields", () => {
    const res = merge(copy(D1, S1, NEW), copy(D2, S2, "shade"));
    const conflict = {
      ...{ kind: "plant" as const, id: "p1", field: "sun", mine: NEW, theirs: "shade" },
      ...{ mineStamp: S1, theirsStamp: S2 },
    };
    const doc = resolve(res.doc, conflict, "mine", 1_800_000_000_000);
    assert.equal(doc.plants[0]?.sun, undefined);
    assert.equal(at(file(doc), ["plants", 0, "sun"]), NEW);
  });

  it("unknown keys on a space merge the same way round either way", () => {
    const one = load(withValue(["spaces", 0, "colour"], "green")).data;
    const two = load(withValue(["spaces", 0, "colour"], "blue")).data;
    assert.deepEqual(file(merge(one, two).doc)["spaces"], file(merge(two, one).doc)["spaces"]);
    assert.equal(at(file(merge(one, two).doc), ["spaces", 0, "colour"]), "green");
  });
});
