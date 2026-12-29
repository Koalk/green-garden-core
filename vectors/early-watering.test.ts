// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeWindows,
  formatDate,
  parseDate,
  planDays,
  type LogEntry,
  type PlanInput,
  type PlantInput,
} from "@green-garden/engine";

// The days a person waters on say how often this plant wants water in their home. These tests state on
// which day after the last watering the next reminder comes (the planned day), as that habit goes on.

const day = (s: string): number => {
  const d = parseDate(s);
  assert.ok(d !== undefined, s);
  return d;
};
const plus = (s: string, n: number): string => formatDate(day(s) + n);

const WINTER = "2026-11-20";
const SUMMER = "2026-06-01";

/** A plant with nothing filled in: every open question stretches its window (3 days at most). */
const plant = (start: string, extra: Partial<PlantInput> = {}): PlantInput => ({
  id: "p",
  style: "let_top_dry",
  intervalDays: 12,
  restFactor: 1.5,
  dryTolDays: 10,
  wetTolDays: 3,
  uncertaintyDays: 3,
  lastWatered: start,
  ...extra,
});
const succulent = (start: string, extra: Partial<PlantInput> = {}): PlantInput =>
  plant(start, {
    style: "let_fully_dry",
    intervalDays: 14,
    restFactor: 1.6,
    dryTolDays: 14,
    ...extra,
  });

const done = (date: string): LogEntry => ({ date, outcome: "done" });

/** The dates reached from `start` by these gaps. */
const datesOf = (start: string, gaps: readonly number[]): string[] => {
  let at = start;
  return gaps.map((g) => (at = plus(at, g)));
};
const rep = (gap: number, n: number): number[] => Array.from({ length: n }, () => gap);

/** Days from the last watering to the reminder, for a plant alone in the plan. */
function reminder(p: PlantInput, last: string, extra: Partial<PlanInput> = {}): number {
  const next = planDays({ today: last, latitude: 55, horizonDays: 90, plants: [p], ...extra })
    .plants[0]?.waterings[0];
  assert.ok(next !== undefined);
  return day(next.date) - day(last);
}

/** The reminder after each watering of the story, the start included. */
function story(p: PlantInput, gaps: readonly number[], extra: Partial<PlanInput> = {}): number[] {
  const start = p.lastWatered ?? "";
  const dates = datesOf(start, gaps);
  return [0, ...gaps].map((_, n) =>
    reminder({ ...p, logs: dates.slice(0, n).map(done) }, dates[n - 1] ?? start, extra),
  );
}

const near = (got: number | undefined, want: number, within = 1): void => {
  assert.ok(
    got !== undefined && Math.abs(got - want) <= within,
    `${String(got)} for ${String(want)}`,
  );
};

describe("the reminder moves to the day a person waters on", () => {
  it("every 7 days in winter: there after four waterings, and it stays", () => {
    const s = story(plant(WINTER), rep(7, 8));
    assert.equal(s[0], 26);
    for (let i = 1; i <= 4; i += 1) assert.ok((s[i] ?? 0) < (s[i - 1] ?? 0), String(s));
    for (const r of s.slice(4)) near(r, 7);
  });

  it("every 7 days in summer: there after four waterings", () => {
    const s = story(plant(SUMMER), rep(7, 8));
    assert.equal(s[0], 18);
    for (const r of s.slice(4)) near(r, 7);
  });

  it("each watering is one small step, never a jump", () => {
    for (const start of [WINTER, SUMMER]) {
      const s = story(plant(start), rep(7, 6));
      s.slice(1).forEach((r, i) => {
        assert.ok((s[i] ?? 0) - r <= 5, String(s));
      });
    }
  });

  it("a rhythm inside the window is followed too: every 14 days in winter, every 10 in summer", () => {
    near(story(plant(WINTER), rep(14, 6)).at(-1), 14, 2);
    near(story(plant(SUMMER), rep(10, 6)).at(-1), 10);
  });

  it("a long-interval plant follows the same way", () => {
    near(story(succulent(WINTER), rep(7, 6)).at(-1), 7);
    near(story(succulent(SUMMER), rep(7, 6)).at(-1), 7);
  });

  it("an interval the person typed learns too, in winter as well", () => {
    const typed = { intervalDays: 10, uncertaintyDays: 0 };
    near(story(plant(WINTER, typed), rep(6, 6)).at(-1), 6);
    near(story(plant(SUMMER, typed), rep(6, 6)).at(-1), 6);
  });

  it("belongs to the plant: another one watered less often keeps its own schedule", () => {
    const logs = datesOf(WINTER, rep(7, 4)).map(done);
    const other = plant(WINTER, { id: "q" });
    const today = plus(WINTER, 14);
    const windowOf = (plants: PlantInput[]) =>
      computeWindows({ today, latitude: 55, plants }).windows.find((w) => w.plantId === "q");
    assert.deepEqual(windowOf([plant(WINTER, { logs }), other]), windowOf([other]));
  });
});

describe("and moves back", () => {
  it("when the person waters every 12 to 14 days again, within six waterings", () => {
    for (const start of [WINTER, SUMMER]) {
      const s = story(plant(start), [...rep(7, 6), 12, 14, 12, 14, 12, 14]);
      near(s[6], 7);
      near(s.at(-1), 13, 2);
      assert.ok((s[7] ?? 0) - (s[6] ?? 0) <= 5, String(s));
    }
  });

  it("one step for each still wet", () => {
    const dates = datesOf(WINTER, rep(7, 5));
    const last = dates.at(-1) ?? "";
    const latest = (n: number): number => {
      const wet = Array.from({ length: n }, (_, i): LogEntry => ({
        date: plus(last, 7 + i),
        outcome: "still_wet",
      }));
      const p = plant(WINTER, { logs: [...dates.map(done), ...wet] });
      const w = computeWindows({ today: plus(last, 6 + n), latitude: 55, plants: [p] }).windows[0];
      return day(w?.latest ?? "") - day(last);
    };
    const s = [0, 1, 2, 3, 4].map(latest);
    s.slice(1).forEach((r, i) => {
      assert.ok(r > (s[i] ?? 0), String(s));
    });
    assert.ok((s[2] ?? 0) >= 13, String(s));
  });

  it("no further than the catalogue's own day: forgetting a plant teaches nothing longer", () => {
    const s = story(plant(SUMMER), [7, ...rep(30, 4)]);
    for (const x of s.slice(3)) assert.ok(x >= 12 && x <= 18, String(s));
  });

  it("watering on the day after still wet is no early watering", () => {
    const wet: LogEntry = { date: plus(WINTER, 14), outcome: "still_wet" };
    const last = plus(WINTER, 15);
    const got = reminder(plant(WINTER, { logs: [wet, done(last)] }), last);
    assert.ok(got >= 26, String(got));
  });
});

describe("a rhythm across the seasons", () => {
  const until = (start: string, gap: number, end: string): number[] =>
    rep(gap, Math.floor((day(end) - day(start)) / gap));

  it("learned in winter, it is not shortened further in summer, and winter finds it again", () => {
    const winter = story(plant(WINTER), rep(7, 6)).at(-1) ?? 0;
    // no watering is logged between: the last one is simply later in the year.
    const s = story(plant("2026-12-20"), until("2026-12-20", 7, "2027-12-20"));
    near(winter, 7);
    for (const r of s.slice(5)) near(r, 7);
  });

  it("learned in summer and then followed as asked, it rests in winter and comes back in summer", () => {
    let p = plant(SUMMER);
    const logs = datesOf(SUMMER, rep(7, 6)).map(done);
    let last = logs.at(-1)?.date ?? "";
    const seen: [string, number][] = [];
    while (last < "2027-07-01") {
      p = plant(SUMMER, { logs: [...logs] });
      const r = reminder(p, last);
      seen.push([last, r]);
      last = plus(last, r);
      logs.push(done(last));
    }
    for (const [on, r] of seen) assert.ok(r >= 6 && r <= 12, `${on}: ${String(r)}`);
    assert.ok(seen.some(([on, r]) => on > "2026-12-01" && on < "2027-02-15" && r >= 10));
    near(seen.at(-1)?.[1], 7);
  });
});

describe("waterings that are not a habit teach nothing", () => {
  it("watering when asked, for a year: the reminders are the catalogue's own", () => {
    const got: number[] = [];
    const logs: LogEntry[] = [];
    let last = SUMMER;
    while (last < "2027-06-01") {
      const r = reminder(plant(SUMMER, { logs: [...logs] }), last);
      got.push(r);
      last = plus(last, r);
      logs.push(done(last));
    }
    // what the schedule gave before it learned any rhythm
    const want = [18, ...rep(12, 9), 13, 16, 19, ...rep(18, 6), 15, 19, 18, 12, 12, 12];
    assert.deepEqual(got, want);
  });

  it("one inside the window on a day other plants are watered (grouping)", () => {
    const on = plus(WINTER, 15);
    const p = plant(WINTER, { logs: [done(on)] });
    const other = plant(on, { id: "q", logs: [done(on)] });
    const latest = (plants: PlantInput[]): string | undefined =>
      computeWindows({ today: on, latitude: 55, plants }).windows[0]?.latest;
    assert.equal(latest([p, other]), plus(on, 26));
    assert.equal(latest([p]), plus(on, 21), "alone it is the person's own day");
  });

  it("one inside the window on a preferred weekday", () => {
    const on = plus(WINTER, 15);
    const weekday = new Date(`${on}T00:00:00Z`).getUTCDay();
    const p = plant(WINTER, { logs: [done(on)] });
    const w = (preferredWeekdays: number[]): string | undefined =>
      computeWindows({ today: on, latitude: 55, plants: [p], prefs: { preferredWeekdays } })
        .windows[0]?.latest;
    assert.equal(w([weekday]), plus(on, 26));
    assert.equal(w([(weekday + 1) % 7]), plus(on, 21));
  });

  it("one brought forward because the rest of the window is away", () => {
    const last = plus(WINTER, 11);
    const p = plant(WINTER, { logs: [done(last)] });
    const away = (from: number): string[] =>
      Array.from({ length: 27 - from }, (_, i) => plus(WINTER, from + i));
    const w = (unavailableDates: string[]): string | undefined =>
      computeWindows({ today: last, latitude: 55, plants: [p], prefs: { unavailableDates } })
        .windows[0]?.latest;
    assert.equal(w(away(13)), plus(last, 26));
    assert.equal(w([]), plus(last, 21), "the same day with no away days");
  });

  it("a late one after days away does not lengthen a learned rhythm", () => {
    const gaps = [...rep(7, 5), 16];
    const dates = datesOf(SUMMER, gaps);
    const from = dates[4] ?? "";
    const away = Array.from({ length: 12 }, (_, i) => plus(from, 3 + i));
    const p = plant(SUMMER, { logs: dates.map(done) });
    near(reminder(p, dates[5] ?? "", { prefs: { unavailableDates: away } }), 7);
  });

  it("the first one after a move, whose gap belongs to two places", () => {
    const last = plus(WINTER, 7);
    const moved = plant(WINTER, {
      logs: [done(last)],
      placementHistory: [
        { on: SUMMER, placement: "indoor" },
        { on: plus(WINTER, 3), placement: "indoor" },
      ],
    });
    assert.equal(reminder(moved, last), 26);
  });

  it("a plant that rain reaches: a hot week is weather, not a habit", () => {
    const early = plus(SUMMER, 4);
    const pot = (start: string, logs: LogEntry[]): PlantInput =>
      plant(start, { placement: "outdoor_pot", logs });
    assert.equal(reminder(pot(SUMMER, [done(early)]), early), reminder(pot(early, []), early));
  });
});

describe("it cannot run to an extreme", () => {
  it("two people watering a day or two apart count as one watering", () => {
    const pairs = [14, 1, 13, 2, 12, 1, 13, 2, 12];
    const one = story(plant(WINTER), pairs);
    for (const r of one) assert.ok(r >= 11, String(one));
  });

  it("watering every day or every third day stops at a quarter of the catalogue interval", () => {
    for (const gap of [1, 2, 3])
      for (const [start, floor] of [
        [WINTER, 5],
        [SUMMER, 3],
      ] as const) {
        const s = story(plant(start), rep(gap, 12));
        for (const r of s) assert.ok(r >= floor, `${start} every ${String(gap)}: ${String(s)}`);
      }
  });

  it("a learned rhythm is no health warning", () => {
    const dates = datesOf(WINTER, rep(7, 6));
    const today = dates.at(-1) ?? "";
    const plan = planDays({
      today,
      latitude: 55,
      plants: [plant(WINTER, { logs: dates.map(done) })],
    });
    assert.equal(plan.plants[0]?.outlook.level, "thrive", JSON.stringify(plan.plants[0]?.outlook));
  });
});
