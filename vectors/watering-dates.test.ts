// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bandTable,
  computeWindows,
  formatDate,
  parseDate,
  planDays,
  type LogEntry,
  type PlantInput,
  type WateringStyle,
  type Window,
} from "@green-garden/engine";

const STYLES: readonly WateringStyle[] = ["keep_moist", "let_top_dry", "let_fully_dry"];
const day = (s: string): number => {
  const d = parseDate(s);
  assert.ok(d !== undefined, `a real date: ${s}`);
  return d;
};
const log = (date: string, outcome: LogEntry["outcome"] = "done"): LogEntry => ({ date, outcome });
const windowOf = (plant: PlantInput, today: string): Window => {
  const w = computeWindows({ today, plants: [plant] }).windows[0];
  assert.ok(w, "a window");
  return w;
};

describe("a corrected last watering", () => {
  const TODAY = "2026-12-22";
  const base: PlantInput = { id: "p", style: "let_top_dry", intervalDays: 7 };
  const corrected: PlantInput = { ...base, lastWatered: "2026-12-22" };
  const withLogs = (...logs: LogEntry[]): PlantInput => ({ ...corrected, logs });

  it("is not moved back by an older done log: the next watering is a week after it", () => {
    const plant = withLogs(log("2026-12-05"));
    const next = planDays({ today: TODAY, plants: [plant] }).plants[0]?.waterings[0]?.date;
    assert.ok(next !== undefined && next >= "2026-12-29", `next watering ${String(next)}`);
    assert.deepEqual(windowOf(plant, TODAY), windowOf(corrected, TODAY));
  });

  it("holds for every style and for several older logs", () => {
    for (const style of STYLES) {
      const plant = { ...withLogs(log("2026-11-28"), log("2026-12-05"), log("2026-12-12")), style };
      assert.deepEqual(windowOf(plant, TODAY), windowOf({ ...corrected, style }, TODAY), style);
    }
  });

  it("a done log on the same day is the same watering", () => {
    for (const style of STYLES) {
      for (let intervalDays = 1; intervalDays <= 45; intervalDays += 1) {
        const plain = { ...corrected, style, intervalDays };
        assert.deepEqual(
          windowOf({ ...plain, logs: [log(TODAY)] }, TODAY),
          windowOf(plain, TODAY),
          `${style} ${String(intervalDays)}`,
        );
      }
    }
  });

  it("a later done log still moves the schedule on", () => {
    const w = windowOf(withLogs(log("2026-12-05"), log("2026-12-28")), "2026-12-28");
    // watered alone on day 6, before its last day (9): one step of 2 days brings the reminder to day 7,
    // the window opens on day 5, and both count from this watering.
    assert.deepEqual([w.earliest, w.latest], ["2027-01-02", "2027-01-04"]);
  });

  it("undoing the older log changes nothing, undoing the later one returns to the correction", () => {
    const later = "2026-12-28";
    const both = windowOf(withLogs(log("2026-12-05"), log(later)), later);
    assert.deepEqual(windowOf(withLogs(log(later)), later), both);
    assert.deepEqual(windowOf(withLogs(log("2026-12-05")), later), windowOf(corrected, later));
  });

  it("older logs still teach: a learned adjustment is kept and decays as before", () => {
    const wet = log("2026-11-20", "still_wet");
    const learned = windowOf(withLogs(wet), TODAY);
    assert.deepEqual(learned, windowOf({ ...corrected, adjustmentDays: 2 }, TODAY));
    const three = [log("2026-11-21"), log("2026-11-30"), log("2026-12-09")];
    assert.deepEqual(
      windowOf(withLogs(wet, ...three), TODAY),
      windowOf({ ...corrected, adjustmentDays: 1 }, TODAY),
    );
  });

  it("a last watering dated after today does not hide the logs", () => {
    const plant = { ...base, lastWatered: "2027-03-01", logs: [log("2026-12-20")] };
    assert.deepEqual(
      windowOf(plant, TODAY),
      windowOf({ ...base, lastWatered: "2026-12-20" }, TODAY),
    );
  });
});

describe("the window after a late watering", () => {
  // Growth season in the north and no rest factor, so the interval is the plain one.
  const START = day("2026-05-01");

  it("never ends before it starts and stays inside the band", () => {
    const inverted: string[] = [];
    const outside: string[] = [];
    let cases = 0;
    for (const style of STYLES) {
      for (let intervalDays = 3; intervalDays <= 45; intervalDays += 1) {
        const b = bandTable([{ style, intervalDays }])[0];
        assert.ok(b, "a band");
        for (let late = 1; late <= intervalDays; late += 1) {
          cases += 1;
          const watered = START + intervalDays + late;
          const today = formatDate(watered);
          const plant: PlantInput = {
            id: "p",
            style,
            intervalDays,
            lastWatered: formatDate(START),
            logs: [log(today)],
          };
          const label = `${style} ${String(intervalDays)} days, ${String(late)} late`;
          const w = windowOf(plant, today);
          const from = day(w.earliest) - watered;
          const to = day(w.latest) - watered;
          if (from > to) inverted.push(label);
          if (from < b.low || to > b.high) outside.push(label);
          const next = planDays({ today, horizonDays: 100, plants: [plant] }).plants[0]
            ?.waterings[0];
          assert.ok(next, `${label}: a next watering`);
          const gap = day(next.date) - watered;
          if (gap < b.low || gap > b.high) outside.push(`${label}: planned after ${String(gap)}`);
          if (next.reason === "pre_leave") outside.push(`${label}: pre-leave with no away days`);
        }
      }
    }
    assert.equal(cases, 3096);
    assert.equal(inverted.length, 0, `${String(inverted.length)} inverted: ${inverted[0] ?? ""}`);
    assert.equal(outside.length, 0, `${String(outside.length)} outside: ${outside[0] ?? ""}`);
  });

  it("never ends before it starts for random histories, seasons, margins and moves", () => {
    let seed = 1;
    const int = (lo: number, hi: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return lo + ((seed >>> 8) % (hi - lo + 1));
    };
    const OUTCOMES = ["done", "done", "done", "still_wet", "dry_early", "skipped"] as const;
    for (let i = 0; i < 3000; i += 1) {
      const start = START + int(0, 365);
      const today = start + int(0, 120);
      const plant: PlantInput = {
        id: "p",
        style: STYLES[int(0, 2)] ?? "keep_moist",
        intervalDays: int(1, 45),
        restFactor: 1 + int(0, 10) / 10,
        uncertaintyDays: int(0, 3),
        lastWatered: formatDate(start + int(0, 60)),
        logs: Array.from({ length: int(0, 6) }, () =>
          log(formatDate(start + int(0, 120)), OUTCOMES[int(0, 5)]),
        ),
        placementHistory: [
          { on: formatDate(start), placement: "indoor" },
          { on: formatDate(start + int(1, 120)), placement: "outdoor_pot" },
        ],
      };
      const w = windowOf(plant, formatDate(today));
      assert.ok(w.earliest <= w.latest, `case ${String(i)}: ${JSON.stringify(plant)}`);
    }
  });
});
