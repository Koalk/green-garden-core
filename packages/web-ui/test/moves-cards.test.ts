// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { setLocale } from "@green-garden/i18n";
import { parseOpenMeteo, toWeatherDays } from "@green-garden/providers";
import { emptyData, exportData, importData, type AppData, type Plant } from "@green-garden/storage";
import { logOutcome, updatePlant } from "../src/actions.ts";
import { plantFromFields, plantToFields } from "../src/drafts.ts";
import { modalHtml } from "../src/modal.ts";
import {
  applyMove,
  flipsPlace,
  moveEffectText,
  moveRange,
  moveSheetHtml,
  moveTarget,
  undoMove,
  type MoveChoice,
} from "../src/moves.ts";
import { plantRows } from "../src/view.ts";
import {
  adoptLegacyCardState,
  applyCardChoice,
  cardPrompts,
  cardStateOf,
  cardsHtml,
  chooseCard,
  emptyCardState,
} from "../src/seasonal-cards.ts";
import {
  formatRanges,
  parseRanges,
  sunTodayText,
  presetRanges,
  sunRowHtml,
  SUN_PRESETS,
} from "../src/sun-hours.ts";

afterEach(() => {
  setLocale("en-GB");
});

const TODAY = "2026-11-09";
const plant = (extra: Partial<Plant> = {}): Plant => ({
  id: "p1",
  spaceId: "space1",
  name: "Calamondin",
  species: "Citrus x microcarpa",
  style: "let_top_dry",
  intervalDays: 7,
  logs: [],
  placement: "outdoor_pot",
  lastWatered: "2026-11-01",
  ...extra,
});
const noPlacement = (p: Plant): Plant =>
  Object.fromEntries(Object.entries(p).filter(([k]) => k !== "placement")) as unknown as Plant;
const dataWith = (p: Plant): AppData => ({ ...emptyData(), plants: [p] });

describe("move sheet", () => {
  it("offers the opposite place, and nothing for a ground plant", () => {
    assert.equal(moveTarget(plant()), "indoor");
    const indoor = noPlacement(plant());
    assert.equal(moveTarget(indoor), "outdoor_pot");
    assert.equal(moveTarget(plant({ placement: "ground" })), undefined);
  });

  it("the date is bounded by the previous entry and today", () => {
    const hist = [{ on: "2026-10-01", placement: "indoor" as const }];
    assert.deepEqual(moveRange(plant({ placementHistory: hist }), TODAY), {
      min: "2026-10-01",
      max: TODAY,
    });
  });

  it("Put outside under cover writes the history, the placement and the flag", () => {
    const indoor = noPlacement(plant());
    const next = applyMove(dataWith(indoor), "p1", { on: "2026-11-05", sheltered: true }, TODAY);
    assert.ok(next);
    const p = next.plants[0] as Plant;
    assert.equal(p.placement, "outdoor_pot");
    assert.equal(p.sheltered, true);
    assert.equal(p.placementHistory?.at(-1)?.on, "2026-11-05");
  });

  it("Bring inside keeps or sets the room", () => {
    const next = applyMove(dataWith(plant()), "p1", { on: TODAY, roomId: "r1" }, TODAY);
    assert.equal(next?.plants[0]?.placement, undefined);
    assert.equal(next?.plants[0]?.roomId, "r1");
  });

  it("refuses a future date and a ground plant", () => {
    assert.equal(applyMove(dataWith(plant()), "p1", { on: "2026-11-10" }, TODAY), undefined);
    assert.equal(
      applyMove(dataWith(plant({ placement: "ground" })), "p1", { on: TODAY }, TODAY),
      undefined,
    );
  });

  it("undo puts the earlier plant back", () => {
    const d = dataWith(plant());
    const next = applyMove(d, "p1", { on: TODAY }, TODAY);
    assert.ok(next);
    assert.deepEqual(undoMove(next, { plantId: "p1", before: d, after: next }), d);
  });

  it("the sheet shows date, cover row only when going outside, and one Move it button", () => {
    const indoor = noPlacement(plant());
    const out = moveSheetHtml(indoor, TODAY, []);
    assert.match(out, /type="date"[^>]*value="2026-11-09"[^>]*max="2026-11-09"/);
    assert.match(out, /name="sheltered"/);
    assert.equal((out.match(/Move it/g) ?? []).length, 1);
    assert.match(out, /learned timing starts again/i);
    const inn = moveSheetHtml(plant(), TODAY, [{ id: "r1", name: "Hall" }]);
    assert.doesNotMatch(inn, /name="sheltered"/);
    assert.match(inn, /name="roomId"/);
    assert.doesNotMatch(moveSheetHtml(plant({ roomId: "r1" }), TODAY, []), /name="roomId"/);
  });
});

describe("undoing a move takes back the move and nothing else", () => {
  /** Moves p1, lets `since` change the garden, then undoes the move. */
  const undone = (
    before: AppData,
    choice: Partial<MoveChoice> = {},
    since: (d: AppData) => AppData = (d) => d,
  ): AppData => {
    const after = applyMove(before, "p1", { on: TODAY, ...choice }, TODAY);
    assert.ok(after);
    assert.notDeepEqual(after, before);
    return undoMove(since(after), { plantId: "p1", before, after });
  };
  /** Saves p1 from the edit form with these fields changed. */
  const edit =
    (fields: Record<string, string>) =>
    (d: AppData): AppData => {
      const p = d.plants.find((x) => x.id === "p1");
      assert.ok(p);
      return updatePlant(d, {
        ...plantFromFields({ ...plantToFields(p), ...fields }, p),
        id: "p1",
      });
    };
  const indoor = (extra: Partial<Plant> = {}): Plant => noPlacement(plant(extra));

  it("a watering logged after the move stays, and the plant is back in its old place", () => {
    const d = dataWith(plant());
    const water = (x: AppData): AppData => logOutcome(x, "p1", "done", TODAY);
    const back = undone(d, {}, water);
    assert.equal(back.plants[0]?.logs?.length, 1);
    assert.equal(back.plants[0].placement, "outdoor_pot");
    assert.equal(back.plants[0].placementHistory, undefined);
    assert.deepEqual(back, water(d));
  });

  it("a new name given after the move stays", () => {
    const d = dataWith(indoor());
    const back = undone(d, { sheltered: true }, edit({ plantName: "Lemon" }));
    assert.deepEqual(back, dataWith(indoor({ name: "Lemon" })));
  });

  it("card choices the move cleared come back, and one made since is kept", () => {
    const d: AppData = {
      ...dataWith(plant()),
      seasonal: {
        snoozedUntil: { p1: "2026-11-12", other: "2026-11-16" },
        leftOutUntil: { p1: "2027-07-01" },
      },
    };
    assert.deepEqual(undone(d), d);
    assert.deepEqual(undone(d, {}, (x) => chooseCard(x, "p1", "snooze", TODAY)).seasonal, {
      snoozedUntil: { p1: "2026-11-16", other: "2026-11-16" },
      leftOutUntil: { p1: "2027-07-01" },
    });
  });

  it("with nothing in between the garden is exactly as before the move", () => {
    const history = [{ on: TODAY, placement: "outdoor_pot" as const }];
    assert.deepEqual(undone(dataWith(plant()), { roomId: "r1" }), dataWith(plant()));
    for (const [p, choice] of [
      [plant({ roomId: "r2", sheltered: true }), {}],
      [plant({ placementHistory: history }), {}],
      [indoor(), { sheltered: true }],
      [indoor({ sheltered: true, fieldSources: { sheltered: "user" } }), { sheltered: false }],
    ] as const) {
      assert.deepEqual(undone(dataWith(p), choice), dataWith(p));
    }
  });

  it("a cover or a room changed after the move stays", () => {
    const covered = undone(dataWith(indoor()), { sheltered: false }, edit({ sheltered: "1" }));
    assert.equal(covered.plants[0]?.sheltered, true);
    assert.equal(covered.plants[0].placement, undefined);
    const room = undone(dataWith(plant()), { roomId: "r1" }, edit({ roomId: "r2" }));
    assert.equal(room.plants[0]?.roomId, "r2");
    assert.equal(room.plants[0].placement, "outdoor_pot");
  });

  it("other plants keep their changes, and a plant deleted since stays deleted", () => {
    const d: AppData = {
      ...emptyData(),
      plants: [plant(), plant({ id: "p2" })],
      seasonal: { snoozedUntil: { p1: "2026-11-16" } },
    };
    const back = undone(d, {}, (x) => logOutcome(x, "p2", "done", TODAY));
    assert.equal(back.plants[1]?.logs?.length, 1);
    const gone = undone(d, {}, (x) => ({ ...x, plants: x.plants.slice(1) }));
    assert.deepEqual(gone, { ...emptyData(), plants: [plant({ id: "p2" })] });
  });
});

describe("saving an edit keeps what the form does not show", () => {
  it("keeps placementHistory and fieldSources", () => {
    const old = plant({
      placementHistory: [{ on: "2026-10-01", placement: "indoor" }],
      fieldSources: { name: "user" },
    });
    const next = plantFromFields({ plantName: "C", style: "let_top_dry", intervalDays: "7" }, old);
    assert.deepEqual(next.placementHistory, old.placementHistory);
    assert.deepEqual(next.fieldSources, { name: "user" });
  });

  it("reads the cover and sun fields, marking them as the user's", () => {
    const f = {
      plantName: "C",
      style: "let_top_dry",
      intervalDays: "7",
      placement: "outdoor_pot",
      sheltered: "1",
      directSun: "7-11,15-18",
    };
    const p = plantFromFields(f, undefined);
    assert.equal(p.sheltered, true);
    assert.deepEqual(p.directSun, [
      { from: 7, to: 11 },
      { from: 15, to: 18 },
    ]);
    assert.equal(p.fieldSources?.directSun, "user");
    assert.equal(p.fieldSources.sheltered, "user");
    assert.deepEqual(plantFromFields({ ...f, directSun: "none" }, undefined).directSun, []);
    assert.equal(
      plantFromFields({ ...f, directSun: "", sheltered: "" }, undefined).directSun,
      undefined,
    );
    assert.equal(plantFromFields({ ...f, sheltered: "0" }, undefined).sheltered, false);
  });
});

describe("direct sun hours", () => {
  it("parses and formats", () => {
    assert.deepEqual(parseRanges("7-11"), [{ from: 7, to: 11 }]);
    assert.deepEqual(parseRanges("none"), []);
    assert.equal(parseRanges(""), undefined);
    assert.equal(parseRanges("11-7"), undefined);
    assert.equal(parseRanges("7-25"), undefined);
    assert.equal(parseRanges("1-2,3-4,5-6,7-8"), undefined);
    assert.equal(parseRanges("7-12,10-14"), undefined);
    assert.equal(formatRanges([{ from: 7, to: 11 }]), "7:00-11:00");
  });

  it("presets match the spec", () => {
    assert.deepEqual(presetRanges("morning"), [{ from: 6, to: 11 }]);
    assert.deepEqual(presetRanges("not_midday"), [
      { from: 7, to: 11 },
      { from: 15, to: 18 },
    ]);
    assert.deepEqual(presetRanges("none"), []);
    assert.equal(presetRanges("unsure"), undefined);
    assert.equal(SUN_PRESETS.length, 7);
  });

  it("the row shows chips, Add hours and Not sure", () => {
    const html = sunRowHtml("7-11");
    assert.match(html, /name="directSun" value="7-11"/);
    assert.match(html, />7:00-11:00</);
    assert.match(html, /\+ Add hours/);
    assert.match(html, /Not sure/);
  });

  it("add and edit carry the cover chips (outdoor only) and the sun row", () => {
    const html = modalHtml({ fields: { placement: "outdoor_pot" }, rooms: [], title: "Add" });
    assert.match(html, /data-action="cover-chip" data-value="open"/);
    assert.match(html, /data-action="cover-chip" data-value="covered"[^>]*>Under cover</);
    assert.match(html, /name="directSun"/);
    const ind = modalHtml({ fields: {}, rooms: [], title: "Add" });
    assert.match(ind, /class="cover[^"]*" hidden/);
  });

  it("es and it have their own words", () => {
    setLocale("es");
    assert.doesNotMatch(sunRowHtml(""), /Not sure/);
    setLocale("it");
    assert.doesNotMatch(sunRowHtml(""), /Add hours/);
  });
});

describe("seasonal cards on Today", () => {
  const prompts = [{ plantId: "p1", kind: "bring_in" as const, basis: "forecast" as const }];
  it("a bring-in card has the three buttons and names the plant", () => {
    const html = cardsHtml(prompts, [plant()]);
    assert.match(html, /Frost is coming; bring the Calamondin in\?/);
    assert.match(html, /data-action="season-move"[^>]*>Bring inside</);
    assert.match(html, /data-action="season-snooze"[^>]*>Not yet</);
    assert.match(html, /data-action="season-leave"[^>]*>Leave it out</);
  });

  it("a put-out card is worded for spring", () => {
    const html = cardsHtml([{ plantId: "p1", kind: "put_out", basis: "calendar" }], [plant()]);
    assert.match(html, /Warm enough to put the Calamondin outside again\?/);
    assert.match(html, />Put outside</);
  });

  it("no prompts, no markup", () => {
    assert.equal(cardsHtml([], [plant()]), "");
  });

  it("Not yet and Leave it out write the state", () => {
    const s = applyCardChoice(emptyCardState(), "p1", "snooze", TODAY, "north");
    assert.equal(s.snoozedUntil?.["p1"], "2026-11-16");
    const l = applyCardChoice(s, "p1", "leave", TODAY, "north");
    assert.equal(l.leftOutUntil?.["p1"], "2027-07-01");
  });
});

describe("move sheet numbers, sun hours today, edit flip", () => {
  it("the move sheet quotes the interval before and after, from the engine", () => {
    // let_top_dry, interval 7, in a pot outside (part_shade x0.7 = 5): bringing it in gives 7.
    const p = plant({ sun: "part_shade" });
    assert.equal(
      moveEffectText(dataWith(p), p, TODAY),
      "What changes: water every 7 days instead of every 5; learned timing starts again.",
    );
  });

  it("with no interval to quote it keeps the general line", () => {
    const g = plant({ placement: "ground" });
    assert.match(moveEffectText(dataWith(g), g, TODAY), /rain counts only/);
  });

  it("the sheet shows the line it is given", () => {
    const html = moveSheetHtml(plant(), TODAY, [], "Custom line");
    assert.match(html, /Custom line/);
  });

  it("an edit flips the place only between indoors and a pot outside", () => {
    const inPot = plant();
    const indoor = noPlacement(plant());
    assert.equal(flipsPlace(inPot, indoor), true);
    assert.equal(flipsPlace(indoor, inPot), true);
    assert.equal(flipsPlace(inPot, plant({ name: "Other" })), false);
    assert.equal(flipsPlace(inPot, plant({ placement: "ground" })), false);
  });

  it("details say about how many hours of sun today", () => {
    const text = sunTodayText([{ from: 7, to: 11 }], TODAY, {
      hemisphere: "north",
      latitude: 55,
      country: "GB",
    });
    assert.equal(text, "7:00-11:00 (about 3 hours today)");
    assert.equal(sunTodayText([], TODAY, {}), "Hardly any");
  });

  it("a card knows it was just moved", () => {
    const rows = plantRows(
      { plants: [], days: [] } as never,
      [{ plantId: "p1", earliest: TODAY, latest: TODAY, overdueDays: 0, justMoved: true }],
      dataWith(plant()),
    );
    assert.equal(rows[0]?.justMoved, true);
  });
});

describe("seasonal state lives in the data", () => {
  const prompts = (d: AppData) =>
    cardPrompts(
      d,
      [{ date: "2026-11-10", tMinC: -3, rainMm: 0, forecast: true }],
      TODAY,
      cardStateOf(d),
    );
  const calamondin = (): Plant => plant({ id: "p1", placement: "outdoor_pot" });

  const recorded = (name: string) =>
    JSON.parse(
      readFileSync(
        new URL(`../../providers/test/fixtures/weather/${name}`, import.meta.url),
        "utf8",
      ),
    ) as unknown;

  it("a recorded forecast with frost gives a bring-in card with basis forecast", () => {
    const days = toWeatherDays(
      parseOpenMeteo(recorded("open-meteo-temps.json"), "2026-11-25", "2026-11-25T08:00:00Z"),
    );
    const d = dataWith(calamondin());
    const cards = cardPrompts(d, days, "2026-11-25", cardStateOf(d));
    assert.deepEqual(
      cards.map((c) => [c.plantId, c.kind, c.basis]),
      [["p1", "bring_in", "forecast"]],
    );
  });

  it("an answer without temperatures gives the calendar fallback", () => {
    const days = toWeatherDays(
      parseOpenMeteo(recorded("open-meteo.json"), "2026-11-04", "2026-11-04T08:00:00Z"),
    );
    const d = dataWith(calamondin());
    const cards = cardPrompts(d, days, "2026-11-04", cardStateOf(d));
    assert.deepEqual(
      cards.map((c) => [c.plantId, c.kind, c.basis]),
      [["p1", "bring_in", "calendar"]],
    );
  });

  it("Not yet and Leave it out are stored on the data and reach the export", () => {
    const d0 = dataWith(calamondin());
    assert.equal(prompts(d0).length, 1);
    const d1 = chooseCard(d0, "p1", "snooze", TODAY);
    assert.equal(d1.seasonal?.snoozedUntil?.["p1"], "2026-11-16");
    assert.equal(prompts(d1).length, 0);
    const back = importData(exportData(d1)).data;
    assert.equal(prompts(back).length, 0);
    const d2 = chooseCard(dataWith(calamondin()), "p1", "leave", TODAY);
    assert.equal(d2.seasonal?.leftOutUntil?.["p1"], "2027-07-01");
    assert.equal(prompts(importData(exportData(d2)).data).length, 0);
  });

  it("writing a choice drops entries whose day has passed", () => {
    const d = {
      ...dataWith(calamondin()),
      seasonal: { snoozedUntil: { old: "2026-10-01", p1: "2026-11-12" } },
    };
    const next = chooseCard(d, "p1", "leave", TODAY);
    assert.deepEqual(next.seasonal?.snoozedUntil, { p1: "2026-11-12" });
  });

  it("moving the plant clears its card choices", () => {
    const d: AppData = {
      ...dataWith(calamondin()),
      seasonal: {
        snoozedUntil: { p1: "2026-11-16", other: "2026-11-16" },
        leftOutUntil: { p1: "2027-07-01" },
      },
    };
    const next = applyMove(d, "p1", { on: TODAY, roomId: "r1" }, TODAY);
    assert.deepEqual(next?.seasonal, { snoozedUntil: { other: "2026-11-16" } });
  });

  it("the old per-browser copy is adopted once, never over what the data holds", () => {
    const d0 = dataWith(calamondin());
    const legacy = { snoozedUntil: { p1: "2026-11-16" } };
    assert.deepEqual(adoptLegacyCardState(d0, legacy)?.seasonal, legacy);
    assert.equal(
      adoptLegacyCardState({ ...d0, seasonal: { leftOutUntil: {} } }, legacy),
      undefined,
    );
    assert.equal(adoptLegacyCardState(d0, undefined), undefined);
  });
});
