// SPDX-License-Identifier: AGPL-3.0-only

import type { Day } from "./dates.ts";
import { startMultipliers } from "./multipliers.ts";
import { seasonFactor, type Climate } from "./season.ts";
import type { Band, LogEntry, PlantInput, WateringStyle } from "./types.ts";

// PROVISIONAL: placeholder band percentages, kept.
const PERCENT: Record<WateringStyle, { early: number; late: number }> = {
  keep_moist: { early: 25, late: 10 },
  let_top_dry: { early: 25, late: 25 },
  let_fully_dry: { early: 10, late: 35 },
};

/** Round half up of `percent` % of `days`, integer maths only. */
export function percentOf(percent: number, days: number): number {
  return Math.floor((percent * days + 50) / 100);
}

export function band(style: WateringStyle, intervalDays: number): Band {
  const p = PERCENT[style];
  const earlyDays = percentOf(p.early, intervalDays);
  const lateDays = percentOf(p.late, intervalDays);
  return {
    style,
    intervalDays,
    earlyDays,
    lateDays,
    low: intervalDays - earlyDays,
    high: intervalDays + lateDays,
  };
}

/** Plant settings that do not change when logs are applied. */
export interface Config {
  readonly id: string;
  readonly style: WateringStyle;
  readonly base: number;
  readonly restFactor: number;
  readonly dryTolDays: number;
  readonly wetTolDays: number;
  /** Days the end of the window is stretched for assumed care facts (0 to MAX_MARGIN_DAYS). */
  readonly marginDays: number;
  /** Rain in mm that counts as a full watering for an outdoor plant; 0 = rain is ignored. */
  readonly creditMm: number;
}

/** Cap on the uncertainty margin. */
export const MAX_MARGIN_DAYS = 3;

/** Plant state that logs and waterings change. Days are day numbers. */
export interface State {
  readonly last: Day | undefined;
  readonly anchor: Day | undefined;
  readonly adj: number;
  readonly streak: number;
  readonly notBefore: Day | undefined;
  /** The rhythm learned from the days this person waters on; missing while the catalogue's schedule holds. */
  readonly rhythm?: Rhythm | undefined;
}

/**
 * The gap in days this person waters the plant at: the reminder comes on that day after the last watering.
 * `season` is the season factor when it was learned, so a rhythm learned in growth still rests in winter.
 */
export interface Rhythm {
  readonly days: number;
  readonly season: number;
}

/** What the caller knows about a `done` entry a person logged: how its day came about. */
export interface OwnDay {
  /** Last day the plan could still have asked for the plant (away days left out). */
  readonly asked: Day;
  /** The person chose the day for this plant alone: no other plant was watered, no preferred weekday. */
  readonly alone: boolean;
  /** Days away lie between the day the plant was asked for and this watering. */
  readonly away: boolean;
}

export interface Computed {
  readonly last: Day;
  readonly interval: number;
  readonly band: Band;
  readonly bandLow: Day;
  readonly bandHigh: Day;
  readonly anchor: Day;
  readonly missedCycles: number;
  readonly earliest: Day;
  readonly latest: Day;
}

export function makeConfig(p: PlantInput, creditMm = 0): Config {
  // the start multipliers turn the catalogue interval into this plant's working interval.
  const base = Math.max(1, Math.round(p.intervalDays * startMultipliers(p).factor));
  return {
    id: p.id,
    style: p.style,
    base,
    restFactor: p.restFactor !== undefined && p.restFactor > 0 ? p.restFactor : 1,
    // PROVISIONAL: tolerance defaults until supplies per-plant values.
    dryTolDays: p.dryTolDays ?? Math.ceil(base / 2),
    wetTolDays: p.wetTolDays ?? Math.max(1, percentOf(25, base)),
    marginDays:
      p.uncertaintyDays !== undefined && Number.isFinite(p.uncertaintyDays)
        ? Math.min(MAX_MARGIN_DAYS, Math.max(0, Math.floor(p.uncertaintyDays)))
        : 0,
    creditMm,
  };
}

/** Effective interval in days for a watering done on `day`: season factor, then learned adjustment. */
export function intervalAt(cfg: Config, st: State, day: Day, climate: Climate): number {
  // the rest factor ramps in over about 30 days and out again; the dates come from the latitude.
  const factor = seasonFactor(day, climate, cfg.restFactor);
  const seasonal = Math.floor(Math.round(cfg.base * factor * 1e6) / 1e6 + 0.5);
  const interval = Math.max(1, seasonal + st.adj);
  const own = rhythmDays(cfg, st, day, climate);
  return own === undefined ? interval : Math.min(interval, own);
}

/** The learned rhythm in days for a watering done on `day`: it stretches into the rest season, and never shortens. */
function rhythmDays(cfg: Config, st: State, day: Day, climate: Climate): number | undefined {
  if (st.rhythm === undefined) return undefined;
  const stretch = seasonFactor(day, climate, cfg.restFactor) / st.rhythm.season;
  return Math.max(1, Math.round(st.rhythm.days * Math.max(1, stretch)));
}

/** Days before the reminder that still count as watering when asked. */
function slack(days: number): number {
  return Math.max(1, percentOf(10, days));
}

/**
 * The acceptable gaps after a watering on `day`. With a learned rhythm the latest gap is the rhythm itself,
 * so the reminder of a plant that waits for the end of its window comes on the day this person waters.
 */
export function bandAt(cfg: Config, st: State, day: Day, climate: Climate): Band {
  const plain = band(cfg.style, intervalAt(cfg, { ...st, rhythm: undefined }, day, climate));
  const own = rhythmDays(cfg, st, day, climate);
  if (own === undefined) return { ...plain, high: plain.high + cfg.marginDays };
  const high = Math.min(own, plain.high + cfg.marginDays);
  const low = Math.max(1, Math.min(plain.low, high - slack(high)));
  const interval = Math.min(plain.intervalDays, high);
  return {
    style: cfg.style,
    intervalDays: interval,
    earlyDays: interval - low,
    lateDays: high - interval,
    low,
    high,
  };
}

/**
 * Window for the next watering: the band from the last watering,
 * intersected with the tolerance around the ideal schedule (anchor).
 * `ref` stands in for "today" when the plant has never been watered.
 */
export function compute(cfg: Config, st: State, ref: Day, climate: Climate): Computed {
  // PROVISIONAL: an unwatered plant is treated as due on `ref`.
  const last = st.last ?? ref - intervalAt(cfg, st, ref, climate);
  const interval = intervalAt(cfg, st, last, climate);
  if (st.rhythm !== undefined) return computeRhythm(cfg, st, last, climate);
  const b = band(cfg.style, interval);
  const bandLow = last + b.low;
  const bandHigh = last + b.high;
  let anchor = st.anchor ?? last + interval;
  // PROVISIONAL: a cycle the plant went through unwatered is skipped, not owed.
  let missedCycles = 0;
  while (anchor + b.lateDays < bandLow) {
    anchor += interval;
    missedCycles += 1;
  }
  // PROVISIONAL: the ideal schedule restarts at the last watering when no date on it fits the band: the
  // plant was watered earlier than its tolerance allows, or so late that skipping the missed cycle
  // lands past the band. This keeps `earliest` at or before `latest`. (A season change does not
  // restart it: the interval ramps, so nothing jumps.)
  if (anchor - b.earlyDays > bandHigh) anchor = last + interval;
  let earliest = Math.max(bandLow, anchor - b.earlyDays);
  // An assumed fact widens the window at its end only: a start that never moves cannot cause overwatering.
  let latest = Math.min(bandHigh, anchor + b.lateDays) + cfg.marginDays;
  if (st.notBefore !== undefined) {
    earliest = Math.max(earliest, st.notBefore);
    latest = Math.max(latest, earliest);
  }
  return {
    last,
    interval,
    band: b,
    bandLow,
    bandHigh,
    anchor,
    missedCycles,
    earliest,
    latest,
  };
}

/** The window of a plant with a learned rhythm: always counted from the last watering, with no grid to keep. */
function computeRhythm(cfg: Config, st: State, last: Day, climate: Climate): Computed {
  const b = bandAt(cfg, st, last, climate);
  const earliest = Math.max(last + b.low, st.notBefore ?? 0);
  return {
    last,
    interval: b.intervalDays,
    band: b,
    bandLow: last + b.low,
    bandHigh: last + b.high,
    anchor: last + b.intervalDays,
    missedCycles: 0,
    earliest,
    latest: Math.max(last + b.high, earliest),
  };
}

export function initialState(p: PlantInput, parse: (s: string) => Day | undefined): State {
  const opt = (s: string | undefined): Day | undefined => (s === undefined ? undefined : parse(s));
  return {
    last: opt(p.lastWatered),
    anchor: opt(p.anchor),
    adj: Math.round(p.adjustmentDays ?? 0),
    streak: Math.max(0, Math.round(p.doneStreak ?? 0)),
    notBefore: opt(p.notBefore),
  };
}

/** Snooze size: 25% of the base interval, at least 1 day. */
function snoozeStep(cfg: Config): number {
  return Math.max(1, percentOf(25, cfg.base));
}

/**
 * The state with the reminder on day `days` after the last watering, or back on the catalogue's schedule
 * once that is no sooner than the catalogue's own last day.
 * PROVISIONAL: never sooner than a quarter of the catalogue interval of the season.
 */
function withRhythm(cfg: Config, st: State, day: Day, days: number, climate: Climate): State {
  const season = seasonFactor(day, climate, cfg.restFactor);
  // a rhythm replaces a shorter interval learned from "dry early"; a longer one stays as the way back.
  const plain: State = { ...st, adj: Math.max(0, st.adj), streak: 0, rhythm: undefined };
  const least = Math.ceil((cfg.base * season) / 4);
  const next = Math.max(1, least, days);
  if (next >= bandAt(cfg, plain, day, climate).high) return { ...plain, anchor: undefined };
  return { ...plain, anchor: undefined, rhythm: { days: next, season } };
}

/** One step of the rhythm: a quarter of the interval of the season, at least 1 day. */
function rhythmStep(cfg: Config, day: Day, climate: Climate): number {
  return Math.max(1, Math.round(snoozeStep(cfg) * seasonFactor(day, climate, cfg.restFactor)));
}

/**
 * What a person's watering on `date` teaches: one step towards the gap they left, or undefined for nothing.
 * PROVISIONAL: a second watering within 2 days (and a quarter of the interval) is the same one done twice.
 */
function learnRhythm(
  cfg: Config,
  st: State,
  c: Computed,
  date: Day,
  own: OwnDay,
  climate: Climate,
): State | undefined {
  const gap = date - c.last;
  const season = seasonFactor(c.last, climate, cfg.restFactor);
  if (gap <= 2 && gap * 4 < cfg.base * season) return undefined;
  const asked = c.latest - c.last;
  const step = rhythmStep(cfg, c.last, climate);
  // "still wet" earlier in this cycle: the watering after it is late, however soon the window ends.
  const early = st.notBefore === undefined && date < own.asked - slack(asked);
  if (early && (date < c.earliest || own.alone))
    return withRhythm(cfg, st, c.last, Math.max(gap, asked - step), climate);
  if (st.rhythm !== undefined && !own.away && gap > asked + slack(asked))
    return withRhythm(cfg, st, c.last, Math.min(gap, asked + step), climate);
  return undefined;
}

/**
 * Applies one log entry and returns the new state. Pure: the input state is not changed.
 * `date` is the day number of the entry. `own` goes with a `done` a person logged, which can teach a
 * rhythm; the planner's own waterings pass none.
 */
export function applyLog(
  cfg: Config,
  st: State,
  outcome: LogEntry["outcome"],
  date: Day,
  climate: Climate,
  mm?: number,
  own?: OwnDay,
): State {
  const c = compute(cfg, st, date, climate);
  switch (outcome) {
    case "done": {
      if (st.last !== undefined && date > st.last) {
        const learned = own === undefined ? undefined : learnRhythm(cfg, st, c, date, own, climate);
        const next = learned ?? st;
        if (next.rhythm !== undefined || st.rhythm !== undefined)
          return { ...next, last: date, anchor: undefined, streak: 0, notBefore: undefined };
      }
      let adj = st.adj;
      let streak = st.streak + 1;
      // PROVISIONAL: after 3 waterings in a row the learned adjustment decays by 1.
      if (streak >= 3 && adj !== 0) {
        adj -= Math.sign(adj);
        streak = 0;
      }
      // An entry on or before the last watering on record (the user corrected that date) still counts
      // for the learning, but it is not a newer watering: the last watering and the snooze stay, and the
      // ideal date only follows the learned interval.
      if (st.last !== undefined && date <= st.last) {
        const kept = st.anchor === undefined ? undefined : st.anchor + (adj - st.adj);
        return { ...st, anchor: kept, adj, streak };
      }
      // The ideal schedule steps by one interval and never moves otherwise.
      const anchor = c.anchor + intervalAt(cfg, st, date, climate);
      return { last: date, anchor, adj, streak, notBefore: undefined };
    }
    case "still_wet": {
      if (st.rhythm !== undefined) {
        const longer = c.latest - c.last + rhythmStep(cfg, c.last, climate);
        return { ...withRhythm(cfg, st, c.last, longer, climate), notBefore: date + 1 };
      }
      // PROVISIONAL: snooze later and learn a longer interval, capped by half the interval
      // and by the dry tolerance.
      const cap = Math.min(Math.ceil(cfg.base / 2), cfg.dryTolDays);
      const adj = Math.max(st.adj, Math.min(st.adj + snoozeStep(cfg), cap));
      return {
        last: c.last,
        anchor: c.anchor + (adj - st.adj),
        adj,
        streak: 0,
        notBefore: date + 1,
      };
    }
    case "dry_early": {
      if (st.rhythm !== undefined) {
        const shorter = Math.max(date - c.last, c.band.high - rhythmStep(cfg, c.last, climate));
        if (shorter >= c.band.high) return { ...st, notBefore: undefined };
        return { ...withRhythm(cfg, st, c.last, shorter, climate), notBefore: undefined };
      }
      // PROVISIONAL: bring forward and learn a shorter interval, capped by a quarter of the
      // interval (at least 1 day) and by the wet tolerance.
      const cap = Math.min(Math.max(1, Math.floor(cfg.base / 4)), cfg.wetTolDays);
      const adj = Math.min(st.adj, Math.max(st.adj - snoozeStep(cfg), -cap));
      return {
        last: c.last,
        anchor: c.anchor + (adj - st.adj),
        adj,
        streak: 0,
        notBefore: undefined,
      };
    }
    case "rain": {
      // rain is weather, not a person's decision, so it moves the schedule but teaches
      // nothing (adjustment and streak stay). Under cover, indoors, on the day of a watering or before it: ignored.
      if (cfg.creditMm <= 0 || mm === undefined || !(mm > 0)) return st;
      if (st.last !== undefined && date <= st.last) return st;
      if (mm >= cfg.creditMm) {
        const anchor = c.anchor + intervalAt(cfg, st, date, climate);
        return { last: date, anchor, adj: st.adj, streak: st.streak, notBefore: undefined };
      }
      if (mm >= cfg.creditMm / 2)
        return { ...st, notBefore: Math.max(st.notBefore ?? 0, date + 1) };
      return st;
    }
    case "skipped":
    case "looks_fine":
      return st;
  }
}
