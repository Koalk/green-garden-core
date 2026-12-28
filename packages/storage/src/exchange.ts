// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Export/import format X5: versioned JSON, same shape in core and app. Import never loses data
 *: keys this build does not know are carried through and written back on export, and the
 * store load keeps a plant it cannot read, marked `invalid`. A known field with a value this build does not
 * know is set aside and written back too (`unread.ts`). The version rule is in docs/data-format.md.
 */
import {
  parseDate,
  type Calibration,
  type LogEntry,
  type PinnedWatering,
  type LogOutcome,
  type PlacementEntry,
  type SunRange,
  type WateringStyle,
} from "@green-garden/engine";
import { migrate } from "./migrate.ts";
import {
  CLIMATES,
  COUNTRIES,
  DEFAULT_REMINDER_TIME,
  DORMANCIES,
  DROUGHT_TOLERANCES,
  ESTABLISHMENT_SEASONS,
  ROOT_DEPTHS,
  WINTER_MINS,
  emptyData,
  type AppData,
  type Household,
  type FieldSource,
  PLACEMENTS,
  PLANT_SIZES,
  SUNS,
  GROUND_SOILS,
  DRAUGHTS,
  POT_MATERIALS,
  SOIL_TYPES,
  SOURCED_FIELDS,
  type Plant,
  type PlantBatch,
  type PlantDraft,
  type PlantQuestionState,
  type SeasonalCardState,
  type ReminderSettings,
  type WeatherSettings,
  type Room,
  type Settings,
  type Space,
  type PlantCheckpoint,
  type Stamps,
  type SyncBlock,
  type SyncMember,
} from "./model.ts";
import { isStamp } from "./sync/clock.ts";
import { fileDocument, fileRecord, notRead, readList, rejectItem } from "./unread.ts";
import { weatherSettings } from "./weather-settings.ts";

export const FORMAT = "green-garden-export";
export const VERSION = 11;

const STYLES: readonly WateringStyle[] = ["keep_moist", "let_top_dry", "let_fully_dry"];
const DRAINAGES = ["hole", "cachepot", "no_hole", "self_watering"] as const;
const GROWTH_CLASSES = ["fast", "medium", "slow"] as const;
const LIGHTS = ["low", "medium", "bright_indirect", "direct"] as const;
const MEASURES = ["mug", "glass", "jug", "cup", "none"] as const;
const AMOUNT_MODES = ["qualitative", "precise"] as const;
const WORDINGS = ["uk", "us"] as const;
const PETS = ["cat", "dog", "small_pet"] as const;
const FIELD_SOURCES: readonly FieldSource[] = ["catalogue", "default", "user", "learned"];
const OUTCOMES: readonly LogOutcome[] = [
  "done",
  "skipped",
  "still_wet",
  "dry_early",
  "rain",
  "looks_fine",
];

/** A problem found on import as a message code plus parameters; the UI words it per locale. */
export interface ImportIssue {
  readonly code: string;
  readonly params: Readonly<Record<string, string | number>>;
}

export interface ImportResult {
  readonly data: AppData;
  /** Entries that were skipped or repaired, in plain English (for logs and developers). */
  readonly warnings: readonly string[];
  /** The same problems, one per warning, as codes for translated display. */
  readonly issues: readonly ImportIssue[];
  /** The file's `version`, when it had a usable one. */
  readonly version?: number;
}

export interface ImportOptions {
  /**
   * A store load (not a file import): a plant that fails validation is kept and marked `invalid`
   * instead of being skipped, so a load followed by a save never loses it.
   */
  readonly keepInvalid?: boolean;
}

type Warn = (code: string, text: string, params?: ImportIssue["params"]) => void;

export function exportData(data: AppData): string {
  return JSON.stringify({ format: FORMAT, version: VERSION, ...fileDocument(data) }, null, 2);
}

type Obj = Record<string, unknown>;

const TOP_KEYS = [
  "format",
  "version",
  "spaces",
  "plants",
  "rooms",
  "drafts",
  "pins",
  "questionState",
  "seasonal",
  "settings",
  "sync",
];
const PLANT_KEYS = [
  "id",
  "name",
  "style",
  "intervalDays",
  "logs",
  "lastWatered",
  "anchor",
  "notBefore",
  "adjustmentDays",
  "doneStreak",
  "restFactor",
  "dryTolDays",
  "wetTolDays",
  "potDiameterCm",
  "potHeightCm",
  "species",
  "roomId",
  "source",
  "reminderOnly",
  "spaceId",
  "calibration",
  "drainage",
  "growthClass",
  "lastRepotted",
  "placement",
  "potMaterial",
  "soilType",
  "plantSize",
  "sun",
  "groundSoil",
  "light",
  "directSun",
  "placementHistory",
  "draught",
  "mulched",
  "sheltered",
  "plantedOn",
  "establishmentSeasons",
  "rootDepth",
  "droughtTolerance",
  "dormancy",
  "establishingIntervalDays",
  "unmatched",
  "addedOn",
  "addedOnEstimated",
  "batch",
  "fieldSources",
  "invalid",
  "stamps",
  "deleted",
  "checkpoint",
];
const LOG_KEYS = ["date", "outcome", "mm", "id", "by", "at"];
const ROOM_KEYS = [
  "id",
  "name",
  "light",
  "spaceId",
  "calibration",
  "haAreaId",
  "directSun",
  "stamps",
  "deleted",
];
const SETTINGS_KEYS = [
  "hemisphere",
  "horizonDays",
  "latitude",
  "country",
  "climate",
  "winterMin",
  "locale",
  "measure",
  "amountMode",
  "wording",
  "household",
  "calibration",
  "reminders",
  "weather",
  "questions",
  "weekStart",
  "prefs",
];

/** The keys of `raw` this build does not know, as they came (carried through, never dropped). */
function unknownKeys(raw: Obj, known: readonly string[]): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(raw)) if (!known.includes(k)) out[k] = v;
  return out;
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function date(v: unknown): string | undefined {
  return typeof v === "string" && parseDate(v) !== undefined ? v : undefined;
}

function dateList(v: unknown, warn: Warn, what: string): string[] {
  if (!Array.isArray(v)) {
    if (v !== undefined) warn("import.invalidAwayDate", `${what}: ignored invalid date`);
    return [];
  }
  const out: string[] = [];
  for (const d of v as unknown[]) {
    const ok = date(d);
    if (ok === undefined) warn("import.invalidAwayDate", `${what}: ignored invalid date`);
    else out.push(ok);
  }
  return out;
}

/**
 * Placement history: oldest first; an equal date keeps the later entry. An entry this build cannot read
 * is left out and noted for the export.
 */
function parsePlacementHistory(
  v: unknown,
  warn: Warn,
  label: string,
): PlacementEntry[] | undefined {
  const entries = readList(v, (x) => {
    const on = isObj(x) ? date(x["on"]) : undefined;
    const day = on === undefined ? undefined : parseDate(on);
    if (!isObj(x) || on === undefined || day === undefined) return undefined;
    const placement = x["placement"];
    if (placement !== "indoor" && placement !== "outdoor_pot") return undefined;
    if (x["sheltered"] !== undefined && typeof x["sheltered"] !== "boolean")
      warn("import.invalidField", `${label}: ignored invalid sheltered on a move`, {
        label,
        field: "placementHistory.sheltered",
      });
    const sheltered = placement === "outdoor_pot" && x["sheltered"] === true;
    const entry: PlacementEntry = {
      ...unknownKeys(x, ["on", "placement", "sheltered"]),
      on,
      placement,
      ...(sheltered ? { sheltered: true } : {}),
    };
    return { entry, day };
  });
  entries.sort((a, b) => a.day - b.day);
  const out = entries.filter((e, i) => entries[i + 1]?.day !== e.day).map((e) => e.entry);
  return out.length === 0 ? undefined : out;
}

/**
 * Direct-sun ranges: whole hours, 0 <= from < to <= 24, sorted, merged, at most 3. [] is a real answer.
 * A range this build cannot read is left out and noted for the export.
 */
function parseDirectSun(v: unknown, warn: Warn, label: string): SunRange[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ranges = readList(v, (x): SunRange | undefined => {
    if (!isObj(x)) return undefined;
    const from = x["from"];
    const to = x["to"];
    if (typeof from !== "number" || typeof to !== "number") return undefined;
    if (!Number.isInteger(from) || !Number.isInteger(to)) return undefined;
    if (from < 0 || to > 24 || from >= to) return undefined;
    return { ...unknownKeys(x, ["from", "to"]), from, to };
  });
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: SunRange[] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && r.from <= last.to)
      merged[merged.length - 1] = { ...r, ...last, to: Math.max(last.to, r.to) };
    else merged.push(r);
  }
  if (merged.length > 3)
    warn("import.invalidField", `${label}: kept the first 3 sun ranges`, {
      label,
      field: "directSun",
    });
  return merged.slice(0, 3);
}

/** Parsed before migration: the space is whatever the file said, if anything. */
type RawPlant = Omit<Plant, "spaceId"> & { spaceId?: string };

function parsePlant(
  raw: unknown,
  index: number,
  warn: Warn,
  fromOlderFile: boolean,
  keepInvalid: boolean,
): RawPlant | undefined {
  if (!isObj(raw)) {
    warn("import.plantNotObject", `plant ${index + 1}: not an object, skipped`, { n: index + 1 });
    return keepInvalid ? invalidPlant(raw, index, "import.plantNotObject") : undefined;
  }
  const id = str(raw["id"]);
  const label = id ?? `plant ${index + 1}`;
  const style = STYLES.find((s) => s === raw["style"]);
  const interval = num(raw["intervalDays"]);
  if (id === undefined || style === undefined || interval === undefined || interval < 1) {
    warn("import.plantIncomplete", `${label}: needs id, style and intervalDays >= 1, skipped`, {
      label,
    });
    return keepInvalid ? invalidPlant(raw, index, "import.plantIncomplete") : undefined;
  }
  const logs: LogEntry[] = [];
  if (!Array.isArray(raw["logs"])) {
    if (raw["logs"] !== undefined)
      warn("import.invalidField", `${label}: ignored invalid logs`, { label, field: "logs" });
  } else {
    const rawLogs = raw["logs"] as unknown[];
    for (const [i, l] of rawLogs.entries()) {
      const d = isObj(l) ? date(l["date"]) : undefined;
      const o = isObj(l) ? OUTCOMES.find((x) => x === l["outcome"]) : undefined;
      if (d !== undefined && o === undefined && isObj(l) && str(l["outcome"]) !== undefined)
        rejectItem(rawLogs, i);
      else if (d === undefined || o === undefined)
        warn("import.invalidLog", `${label}: ignored an invalid log entry`, { label });
      else {
        const mm = isObj(l) ? num(l["mm"]) : undefined;
        const logId = isObj(l) ? parseHexId(l["id"]) : undefined;
        const by = isObj(l) ? parseMember(l["by"]) : undefined;
        const at = isObj(l) && isStamp(l["at"]) ? l["at"] : undefined;
        if (isObj(l)) {
          const read = { id: logId, by, at, mm: mm !== undefined && mm >= 0 ? mm : undefined };
          for (const k of ["id", "by", "at", "mm"] as const) {
            const good = read[k];
            if (l[k] !== undefined && good === undefined)
              warn("import.badLogField", `${label}: ignored invalid ${k} on a log entry`, {
                label,
                field: k,
              });
          }
        }
        logs.push({
          ...(isObj(l) ? unknownKeys(l, LOG_KEYS) : {}),
          date: d,
          outcome: o,
          ...(mm !== undefined && mm >= 0 ? { mm } : {}),
          ...(logId === undefined ? {} : { id: logId }),
          ...(by === undefined ? {} : { by }),
          ...(at === undefined ? {} : { at }),
        });
      }
    }
  }
  const p: { -readonly [K in keyof RawPlant]: RawPlant[K] } = {
    ...unknownKeys(raw, PLANT_KEYS),
    id,
    name: str(raw["name"]) ?? id,
    style,
    intervalDays: Math.round(interval),
    logs,
  };
  for (const k of ["lastWatered", "anchor", "notBefore"] as const) {
    const v = date(raw[k]);
    if (v !== undefined) p[k] = v;
    else if (raw[k] !== undefined)
      warn("import.invalidField", `${label}: ignored invalid ${k}`, { label, field: k });
  }
  for (const k of [
    "adjustmentDays",
    "doneStreak",
    "restFactor",
    "dryTolDays",
    "wetTolDays",
    "potDiameterCm",
    "potHeightCm",
  ] as const) {
    const v = num(raw[k]);
    if (v !== undefined) p[k] = v;
  }
  for (const k of ["species", "roomId", "source"] as const) {
    const v = str(raw[k]);
    if (v !== undefined) p[k] = v;
  }
  if (raw["reminderOnly"] === true) p.reminderOnly = true;
  const spaceId = str(raw["spaceId"]);
  if (spaceId !== undefined) p.spaceId = spaceId;
  const calibration = parseCalibration(raw["calibration"]);
  if (calibration !== undefined) p.calibration = calibration;
  const drainage = DRAINAGES.find((x) => x === raw["drainage"]);
  if (drainage !== undefined) p.drainage = drainage;
  const growthClass = GROWTH_CLASSES.find((x) => x === raw["growthClass"]);
  if (growthClass !== undefined) p.growthClass = growthClass;
  const repotted = date(raw["lastRepotted"]);
  if (repotted !== undefined) p.lastRepotted = repotted;
  const placement = PLACEMENTS.find((x) => x === raw["placement"]);
  if (placement !== undefined) p.placement = placement;
  const potMaterial = POT_MATERIALS.find((x) => x === raw["potMaterial"]);
  if (potMaterial !== undefined) p.potMaterial = potMaterial;
  const soilType = SOIL_TYPES.find((x) => x === raw["soilType"]);
  if (soilType !== undefined) p.soilType = soilType;
  const plantSize = PLANT_SIZES.find((x) => x === raw["plantSize"]);
  if (plantSize !== undefined) p.plantSize = plantSize;
  const sun = SUNS.find((x) => x === raw["sun"]);
  if (sun !== undefined) p.sun = sun;
  const groundSoil = GROUND_SOILS.find((x) => x === raw["groundSoil"]);
  if (groundSoil !== undefined) p.groundSoil = groundSoil;
  const light = LIGHTS.find((x) => x === raw["light"]);
  if (light !== undefined) p.light = light;
  const directSun = parseDirectSun(raw["directSun"], warn, label);
  if (directSun !== undefined) p.directSun = directSun;
  const history = parsePlacementHistory(raw["placementHistory"], warn, label);
  if (history !== undefined) p.placementHistory = history;
  const draught = DRAUGHTS.find((x) => x === raw["draught"]);
  if (draught !== undefined) p.draught = draught;
  // care facts for plants outdoors; every key is optional and junk is dropped.
  if (typeof raw["mulched"] === "boolean") p.mulched = raw["mulched"];
  if (typeof raw["sheltered"] === "boolean") p.sheltered = raw["sheltered"];
  const plantedOn = date(raw["plantedOn"]);
  if (plantedOn !== undefined) p.plantedOn = plantedOn;
  const seasons = ESTABLISHMENT_SEASONS.find((x) => x === raw["establishmentSeasons"]);
  if (seasons !== undefined) p.establishmentSeasons = seasons;
  const rootDepth = ROOT_DEPTHS.find((x) => x === raw["rootDepth"]);
  if (rootDepth !== undefined) p.rootDepth = rootDepth;
  const tolerance = DROUGHT_TOLERANCES.find((x) => x === raw["droughtTolerance"]);
  if (tolerance !== undefined) p.droughtTolerance = tolerance;
  const dormancy = DORMANCIES.find((x) => x === raw["dormancy"]);
  if (dormancy !== undefined) p.dormancy = dormancy;
  const establishing = num(raw["establishingIntervalDays"]);
  if (establishing !== undefined && establishing >= 1) {
    p.establishingIntervalDays = Math.round(establishing);
  }
  if (raw["unmatched"] === true) p.unmatched = true;
  const addedOn = date(raw["addedOn"]);
  if (addedOn !== undefined) {
    p.addedOn = addedOn;
    if (raw["addedOnEstimated"] === true) p.addedOnEstimated = true;
  }
  const batch = parseBatch(raw["batch"]);
  if (batch !== undefined) p.batch = batch;
  const stamps = parseStamps(raw["stamps"], warn, label);
  if (stamps !== undefined) p.stamps = stamps;
  if (raw["deleted"] === true) p.deleted = true;
  const checkpoint = parseCheckpoint(raw["checkpoint"], warn, label);
  if (checkpoint !== undefined) p.checkpoint = checkpoint;
  const fieldSources = parseFieldSources(raw["fieldSources"]);
  if (fieldSources !== undefined) p.fieldSources = fieldSources;
  else if (fromOlderFile && /^catalogue\b/i.test(p.source ?? "")) {
    // Version 6 and older: the free-text source tells where the care values came from.
    p.fieldSources = {
      intervalDays: "catalogue",
      style: "catalogue",
      ...(p.species === undefined ? {} : { species: "catalogue" as const }),
    };
  }
  const reported = ["stamps", "invalid"];
  for (const k of ["lastWatered", "anchor", "notBefore", "checkpoint"] as const)
    if (p[k] === undefined) reported.push(k);
  return { ...p, ...notRead(raw, p, reported) };
}

/**
 * A plant that failed validation, kept as it was with a mark saying why (store load only). Log entries
 * that are not objects are set aside: migration, the plan and the screens look into every entry.
 */
function invalidPlant(raw: unknown, index: number, code: string): RawPlant {
  const o: Obj = isObj(raw) ? raw : { raw };
  const id = str(o["id"]) ?? `invalid-${index + 1}`;
  const read = {
    ...o,
    id,
    name: str(o["name"]) ?? id,
    logs: readList(o["logs"], (l) => (isObj(l) ? (l as unknown as LogEntry) : undefined)),
  };
  return {
    ...read,
    ...notRead(o, read, ["id", "invalid"]),
    invalid: [code],
  } as unknown as RawPlant;
}

/** The seasonal cards' choices: only plant id to day entries survive; nothing left is no state at all. */
function parseSeasonal(v: unknown): SeasonalCardState | undefined {
  if (!isObj(v)) return undefined;
  const days = (r: unknown): Record<string, string> | undefined => {
    if (!isObj(r)) return undefined;
    const m: Record<string, string> = {};
    for (const [k, x] of Object.entries(r)) {
      const d = date(x);
      if (d !== undefined) m[k] = d;
    }
    return Object.keys(m).length === 0 ? undefined : m;
  };
  const snoozedUntil = days(v["snoozedUntil"]);
  const leftOutUntil = days(v["leftOutUntil"]);
  if (snoozedUntil === undefined && leftOutUntil === undefined) return undefined;
  return {
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
    ...(leftOutUntil === undefined ? {} : { leftOutUntil }),
  };
}

/** Question pacing per plant: only well-formed entries survive; an empty result is no state at all. */
function parseQuestionState(v: unknown): AppData["questionState"] {
  if (!isObj(v)) return undefined;
  const out: Record<string, PlantQuestionState> = {};
  const record = <T>(
    r: unknown,
    keep: (x: unknown) => T | undefined,
  ): Record<string, T> | undefined => {
    if (!isObj(r)) return undefined;
    const m: Record<string, T> = {};
    for (const [k, x] of Object.entries(r)) {
      const kept = keep(x);
      if (kept !== undefined) m[k] = kept;
    }
    return Object.keys(m).length === 0 ? undefined : m;
  };
  for (const [id, e] of Object.entries(v)) {
    if (!isObj(e)) continue;
    const lastAskedOn = date(e["lastAskedOn"]);
    const snoozedUntil = record(e["snoozedUntil"], date);
    const snoozes = record(e["snoozes"], (x) =>
      typeof x === "number" && Number.isInteger(x) && x > 0 ? x : undefined,
    );
    const never = record(e["never"], (x) => (x === true ? (true as const) : undefined));
    const entry: PlantQuestionState = {
      ...(lastAskedOn === undefined ? {} : { lastAskedOn }),
      ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
      ...(snoozes === undefined ? {} : { snoozes }),
      ...(never === undefined ? {} : { never }),
      ...(e["neverPlant"] === true ? { neverPlant: true } : {}),
    };
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The "added together" group of a plant; anything malformed is dropped. */
function parseBatch(v: unknown): PlantBatch | undefined {
  if (!isObj(v)) return undefined;
  const id = str(v["id"]);
  if (id === undefined) return undefined;
  const split = readList(v["split"], (x) => (typeof x === "string" ? x : undefined));
  const filled: Record<string, NonNullable<PlantBatch["filled"]>[string]> = {};
  if (isObj(v["filled"])) {
    for (const [q, e] of Object.entries(v["filled"])) {
      if (!isObj(e) || str(e["from"]) === undefined || !isObj(e["before"])) continue;
      const before = e["before"];
      const fields: Record<string, string | number | null> = {};
      if (isObj(before["fields"])) {
        for (const [k, x] of Object.entries(before["fields"])) {
          if (x === null || typeof x === "string" || typeof x === "number") fields[k] = x;
        }
      }
      const sources: Record<string, FieldSource | null> = {};
      if (isObj(before["sources"])) {
        for (const [k, x] of Object.entries(before["sources"])) {
          const src = FIELD_SOURCES.find((y) => y === x);
          if (x === null) sources[k] = null;
          else if (src !== undefined) sources[k] = src;
        }
      }
      filled[q] = { from: e["from"] as string, before: { fields, sources } };
    }
  }
  return {
    id,
    ...(split.length === 0 ? {} : { split }),
    ...(Object.keys(filled).length === 0 ? {} : { filled }),
  };
}

/** Known fields with a known source; anything else is dropped (a missing entry already reads as `user`). */
function parseFieldSources(v: unknown): Plant["fieldSources"] {
  if (!isObj(v)) return undefined;
  const out: { -readonly [F in (typeof SOURCED_FIELDS)[number]]?: FieldSource } = {};
  for (const f of SOURCED_FIELDS) {
    const src = FIELD_SOURCES.find((x) => x === v[f]);
    if (src !== undefined) out[f] = src;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** An 8-byte ID as 16 lowercase hex digits. */
function parseHexId(v: unknown): string | undefined {
  return typeof v === "string" && /^[0-9a-f]{16}$/.test(v) ? v : undefined;
}

/** A member index, 0 to 31. */
function parseMember(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 31 ? v : undefined;
}

/** A map of names to stamps; an entry that is not a stamp is dropped with a warning. */
function parseStampMap(
  v: unknown,
  warn: Warn,
  what: string,
): { readonly [key: string]: string } | undefined {
  if (!isObj(v)) {
    if (v !== undefined)
      warn("import.badStamp", `${what}: ignored invalid stamps`, { label: what, field: "stamps" });
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (isStamp(x)) out[k] = x;
    else
      warn("import.badStamp", `${what}: ignored an invalid stamp for ${k}`, {
        label: what,
        field: k,
      });
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseStamps(v: unknown, warn: Warn, label: string): Stamps | undefined {
  return parseStampMap(v, warn, label);
}

function parseCheckpoint(v: unknown, warn: Warn, label: string): PlantCheckpoint | undefined {
  if (v === undefined) return undefined;
  const cutoff = isObj(v) ? date(v["cutoff"]) : undefined;
  if (!isObj(v) || cutoff === undefined || !isObj(v["seed"])) {
    warn("import.badCheckpoint", `${label}: ignored an invalid checkpoint`, { label });
    return undefined;
  }
  return { cutoff, seed: v["seed"] };
}

/** The `sync` block, or undefined when it is missing or has no usable device ID (migration mints one). */
function parseSync(raw: unknown, warn: Warn): SyncBlock | undefined {
  if (!isObj(raw)) {
    if (raw !== undefined) warn("import.badSync", "ignored a sync block that is not an object");
    return undefined;
  }
  const device = parseHexId(raw["device"]);
  if (device === undefined) {
    warn("import.badSync", "ignored a sync block without a valid device ID");
    return undefined;
  }
  const stamp = isStamp(raw["stamp"]) ? raw["stamp"] : "0";
  if (raw["stamp"] !== undefined && !isStamp(raw["stamp"]))
    warn("import.badStamp", "sync: ignored an invalid stamp", { label: "sync", field: "stamp" });
  if (raw["members"] !== undefined && !Array.isArray(raw["members"]))
    warn("import.badMember", "ignored a member list that is not a list");
  const hh = raw["household"];
  const hhId = isObj(hh) ? parseHexId(hh["id"]) : undefined;
  const hhKey = isObj(hh) ? str(hh["key"]) : undefined;
  const members: SyncMember[] = [];
  for (const m of Array.isArray(raw["members"]) ? (raw["members"] as unknown[]) : []) {
    const index = isObj(m) ? parseMember(m["index"]) : undefined;
    if (!isObj(m) || index === undefined || members.some((x) => x.index === index)) {
      warn("import.badMember", "ignored a malformed or duplicate household member");
      continue;
    }
    if (m["personal"] !== undefined && !isObj(m["personal"]))
      warn("import.badMember", "ignored a household member's malformed settings");
    members.push({
      ...unknownKeys(m, ["index", "name", "personal"]),
      index,
      name: str(m["name"]) ?? `Member ${index + 1}`,
      personal: isObj(m["personal"]) ? m["personal"] : {},
    });
  }
  const me = parseMember(raw["me"]);
  const seen = parseStampMap(raw["seen"], warn, "sync");
  const tombstones = parseStampMap(raw["tombstones"], warn, "sync");
  const sync: SyncBlock = {
    ...unknownKeys(raw, ["device", "stamp", "household", "members", "me", "seen", "tombstones"]),
    device,
    stamp,
    ...(hhId === undefined || hhKey === undefined ? {} : { household: { id: hhId, key: hhKey } }),
    ...(members.length === 0 ? {} : { members }),
    ...(me === undefined ? {} : { me }),
    ...(seen === undefined ? {} : { seen }),
    ...(tombstones === undefined ? {} : { tombstones }),
  };
  return { ...sync, ...notRead(raw, sync, ["stamp", "members", "seen", "tombstones"]) };
}

function parseDrafts(
  raw: unknown,
  warn: Warn,
): (Omit<PlantDraft, "spaceId"> & { spaceId?: string })[] {
  const out: (Omit<PlantDraft, "spaceId"> & { spaceId?: string })[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(raw) ? (raw as unknown[]) : []) {
    const id = isObj(r) ? str(r["id"]) : undefined;
    const savedOn = isObj(r) ? str(r["savedOn"]) : undefined;
    const f = isObj(r) ? r["fields"] : undefined;
    const fields: Record<string, string> = {};
    let ok = id !== undefined && savedOn !== undefined && isObj(f) && !seen.has(id);
    if (ok && isObj(f)) {
      for (const [k, v] of Object.entries(f)) {
        if (typeof v === "string") fields[k] = v;
        else ok = false;
      }
    }
    if (!ok || id === undefined || savedOn === undefined) {
      warn("import.badDraft", "ignored a malformed draft");
      continue;
    }
    seen.add(id);
    const plantId = isObj(r) ? str(r["plantId"]) : undefined;
    const spaceId = isObj(r) ? str(r["spaceId"]) : undefined;
    const draft = {
      id,
      savedOn,
      fields,
      ...(plantId === undefined ? {} : { plantId }),
      ...(spaceId === undefined ? {} : { spaceId }),
    };
    out.push({ ...draft, ...(isObj(r) ? notRead(r, draft) : {}) });
  }
  return out;
}

/** A positive factor, or a positive measured amount in ml (the amount wins when both are there). */
function parseCalibration(v: unknown): Calibration | undefined {
  if (!isObj(v)) return undefined;
  const ml = num(v["measuredMl"]);
  if (ml !== undefined && ml > 0) return { measuredMl: ml };
  const factor = num(v["factor"]);
  return factor !== undefined && factor > 0 ? { factor } : undefined;
}

function parseSpaces(raw: unknown, warn: Warn): Space[] {
  if (!Array.isArray(raw)) return [];
  const out: Space[] = [];
  const seen = new Set<string>();
  for (const r of raw as unknown[]) {
    const id = isObj(r) ? str(r["id"]) : undefined;
    if (id === undefined || seen.has(id)) {
      warn("import.badSpace", "ignored a malformed or duplicate space");
      continue;
    }
    seen.add(id);
    const awayStamps = parseStampMap(isObj(r) ? r["awayStamps"] : undefined, warn, id);
    const awayTombstones = parseStampMap(isObj(r) ? r["awayTombstones"] : undefined, warn, id);
    const space: Space = {
      id,
      name: (isObj(r) ? str(r["name"]) : undefined) ?? id,
      awayDates: dateList(isObj(r) ? r["awayDates"] : undefined, warn, "away days"),
      ...(awayStamps === undefined ? {} : { awayStamps }),
      ...(awayTombstones === undefined ? {} : { awayTombstones }),
    };
    const reported = ["awayDates", "awayStamps", "awayTombstones"];
    out.push({ ...space, ...(isObj(r) ? notRead(r, space, reported) : {}) });
  }
  return out;
}

function parsePins(raw: unknown, warn: Warn): PinnedWatering[] {
  if (!Array.isArray(raw)) return [];
  const out: PinnedWatering[] = [];
  for (const p of raw as unknown[]) {
    const plantId = isObj(p) ? str(p["plantId"]) : undefined;
    const when = isObj(p) ? date(p["date"]) : undefined;
    if (plantId === undefined || when === undefined) {
      warn("import.badPin", "ignored a malformed pinned watering");
    } else
      out.push({
        ...(isObj(p) ? unknownKeys(p, ["plantId", "date"]) : {}),
        plantId,
        date: when,
      });
  }
  return out;
}

const SECURES = ["tls", "starttls", "none"] as const;

/** Reminder settings, or undefined without a usable address and SMTP host. No password is ever read. */
function parseReminders(raw: unknown): ReminderSettings | undefined {
  if (!isObj(raw)) return undefined;
  const email = str(raw["email"]);
  const smtp = raw["smtp"];
  const host = isObj(smtp) ? str(smtp["host"]) : undefined;
  if (email === undefined || !isObj(smtp) || host === undefined) return undefined;
  const t = raw["time"];
  const time =
    typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : DEFAULT_REMINDER_TIME;
  const port = num(smtp["port"]);
  const user = str(smtp["user"]);
  const from = str(smtp["from"]);
  const secure = SECURES.find((x) => x === smtp["secure"]);
  return {
    enabled: raw["enabled"] === true,
    time,
    email,
    smtp: {
      host,
      ...(port !== undefined && Number.isInteger(port) && port > 0 && port < 65536 ? { port } : {}),
      ...(user === undefined ? {} : { user }),
      ...(secure === undefined ? {} : { secure }),
      ...(from === undefined ? {} : { from }),
    },
  };
}

/** The weather block: the switch must be a boolean; a point needs both numbers in range and is rounded to 2 decimals. */
function parseWeather(raw: unknown): WeatherSettings | undefined {
  if (!isObj(raw) || typeof raw["enabled"] !== "boolean") return undefined;
  return weatherSettings(raw["enabled"], num(raw["lat"]), num(raw["lon"]));
}

/** `raw` cut down to the keys given; the names (never the values) of the others go in a warning. */
function onlyKeys(raw: Obj, keys: readonly string[], warn: Warn, what: string): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(raw)) {
    if (keys.includes(k)) out[k] = v;
    else warnSetting(warn, `${what}.${k}`);
  }
  return out;
}

function warnSetting(warn: Warn, field: string): void {
  warn("import.invalidField", `settings: ignored invalid ${field}`, { label: "settings", field });
}

/**
 * The reminders and weather blocks as far as they may be kept. An unknown key there could hold a
 * password or an exact home point, so it is named in a warning and left out; so is a block that cannot be
 * read at all and a point that is not usable.
 */
function keepable(raw: Obj, read: Pick<Settings, "reminders" | "weather">, warn: Warn): Obj {
  const out: Obj = { ...raw };
  const reminders = raw["reminders"];
  delete out["reminders"];
  if (isObj(reminders) && read.reminders !== undefined) {
    const smtp = reminders["smtp"] as Obj;
    out["reminders"] = {
      ...onlyKeys(reminders, ["enabled", "time", "email", "smtp"], warn, "reminders"),
      smtp: onlyKeys(smtp, ["host", "port", "user", "secure", "from"], warn, "reminders.smtp"),
    };
  } else if (reminders !== undefined) warnSetting(warn, "reminders");
  const weather = raw["weather"];
  delete out["weather"];
  if (isObj(weather) && read.weather !== undefined) {
    onlyKeys(weather, ["enabled", "lat", "lon"], warn, "weather");
    for (const k of ["lat", "lon"] as const)
      if (weather[k] !== undefined && read.weather[k] === undefined)
        warnSetting(warn, `weather.${k}`);
  } else if (weather !== undefined) warnSetting(warn, "weather");
  return out;
}

function parseSettings(raw: unknown, warn: Warn): Settings {
  const base = emptyData().settings;
  if (!isObj(raw)) return base;
  const prefsRaw = isObj(raw["prefs"]) ? raw["prefs"] : {};
  const weekdays = (v: unknown): number[] =>
    readList(v, (x) =>
      typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 6 ? x : undefined,
    );
  const horizon = num(raw["horizonDays"]);
  const locale = str(raw["locale"]);
  const weekStart = num(raw["weekStart"]);
  const measure = MEASURES.find((x) => x === raw["measure"]);
  const amountMode = AMOUNT_MODES.find((x) => x === raw["amountMode"]);
  const wording = WORDINGS.find((x) => x === raw["wording"]);
  const questions =
    raw["questions"] === "off" ? "off" : raw["questions"] === "on" ? "on" : undefined;
  const globalCalibration = parseCalibration(raw["calibration"]);
  const reminders = parseReminders(raw["reminders"]);
  const weather = parseWeather(raw["weather"]);
  const rawLatitude = num(raw["latitude"]);
  const latitude =
    rawLatitude !== undefined && Math.abs(rawLatitude) <= 90 ? Math.abs(rawLatitude) : undefined;
  const country = COUNTRIES.find((c) => c === raw["country"]);
  const climate = CLIMATES.find((c) => c === raw["climate"]);
  const winterMin = WINTER_MINS.find((c) => c === raw["winterMin"]);
  const hh = raw["household"];
  const listed = readList(isObj(hh) ? hh["pets"] : undefined, (x) => PETS.find((p) => p === x));
  const pets = PETS.filter((p) => listed.includes(p));
  const household: Household | undefined = isObj(hh)
    ? { pets, ...(hh["children"] === true ? { children: true } : {}) }
    : undefined;
  const settings: Settings = {
    ...unknownKeys(raw, SETTINGS_KEYS),
    hemisphere: raw["hemisphere"] === "south" ? "south" : "north",
    horizonDays: horizon !== undefined && horizon >= 1 ? Math.round(horizon) : base.horizonDays,
    ...(latitude === undefined ? {} : { latitude }),
    ...(country === undefined ? {} : { country }),
    ...(climate === undefined ? {} : { climate }),
    ...(winterMin === undefined ? {} : { winterMin }),
    ...(locale === undefined ? {} : { locale }),
    ...(measure === undefined ? {} : { measure }),
    ...(amountMode === undefined ? {} : { amountMode }),
    ...(wording === undefined ? {} : { wording }),
    ...(household === undefined ? {} : { household }),
    ...(globalCalibration === undefined ? {} : { calibration: globalCalibration }),
    ...(reminders === undefined ? {} : { reminders }),
    ...(weather === undefined ? {} : { weather }),
    ...(questions === undefined ? {} : { questions }),
    ...(weekStart !== undefined && Number.isInteger(weekStart) && weekStart >= 0 && weekStart <= 6
      ? { weekStart }
      : {}),
    prefs: {
      preferredWeekdays: weekdays(prefsRaw["preferredWeekdays"]),
      unavailableWeekdays: weekdays(prefsRaw["unavailableWeekdays"]),
      unavailableDates: dateList(prefsRaw["unavailableDates"], warn, "away days"),
      preLeaveWatering: prefsRaw["preLeaveWatering"] !== false,
    },
  };
  return { ...settings, ...notRead(keepable(raw, settings, warn), settings) };
}

function warnShape(warn: Warn, field: string): void {
  warn("import.invalidField", `file: ignored invalid ${field}`, { label: "file", field });
}

/** What damaged settings may hold inside a list or a text: a password or an exact home point. */
const PRIVATE = /reminders|weather|smtp|passw|\b(lat|lon)\b/i;

/** `v` without what is private; undefined when that is all of it. A text is kept whole or not at all. */
function withoutPrivate(v: unknown): unknown {
  if (typeof v === "string") return PRIVATE.test(v) ? undefined : v;
  if (Array.isArray(v)) return v.map(withoutPrivate).filter((x) => x !== undefined);
  if (!isObj(v)) return v;
  return Object.fromEntries(
    Object.entries(v).flatMap(([k, x]) => {
      const kept = PRIVATE.test(k) ? undefined : withoutPrivate(x);
      return kept === undefined ? [] : [[k, kept]];
    }),
  );
}

/** The blocks of the wrong shape that do not stop a load: they are set aside and written back. */
function brokenBlocks(raw: Obj): Obj {
  const out: Obj = {};
  for (const k of ["drafts", "pins"]) if (!Array.isArray(raw[k])) out[k] = raw[k];
  if (!isObj(raw["settings"])) out["settings"] = withoutPrivate(raw["settings"]);
  return out;
}

/**
 * The list of plants, rooms or spaces that is there but is not a list, if any. Such a document is
 * damaged, not an empty garden: reading on would show none, and the next save would replace what is
 * still in the file.
 */
export function brokenList(doc: object): "plants" | "rooms" | "spaces" | undefined {
  return (["plants", "rooms", "spaces"] as const).find((k) => {
    const v = (doc as Obj)[k];
    return v !== undefined && !Array.isArray(v);
  });
}

/**
 * Where a parser message puts the error in `text`, when it can be worked out. Engines word their
 * messages differently and may quote the text, so only what stands at the end of a message is read.
 */
export function jsonErrorPosition(
  message: string,
  text: string,
): { line: number; column: number } | undefined {
  const given = /at line (\d+) column (\d+)(?: of the JSON data)?$/.exec(message);
  if (given !== null) return { line: Number(given[1]), column: Number(given[2]) };
  const at = /at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  const offset =
    at !== null
      ? Number(at[1])
      : /unexpected end of (?:json )?input$/i.test(message)
        ? text.length
        : undefined;
  if (offset === undefined || offset > text.length) return undefined;
  const lines = text.slice(0, offset).split("\n");
  return { line: lines.length, column: (lines.at(-1) ?? "").length + 1 };
}

function notJsonParams(error: unknown, text: string): ImportIssue["params"] {
  if (text.trim() === "") return { problem: "empty" };
  const message = error instanceof Error ? error.message : String(error);
  const at = jsonErrorPosition(message, text);
  return at === undefined ? { problem: "plain", message } : { problem: "at", message, ...at };
}

type JsonKind = "object" | "list" | "text" | "number" | "boolean" | "null";

function kindOf(v: unknown): JsonKind {
  if (v === null) return "null";
  if (Array.isArray(v)) return "list";
  if (typeof v === "string") return "text";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "boolean";
  return "object";
}

/** How much of a wrong `format` value an issue repeats. */
const FOUND_MAX = 80;

/** What a JSON value that is not an export holds instead. */
function notExportParams(raw: unknown): ImportIssue["params"] {
  if (!isObj(raw)) return { format: FORMAT, problem: "notObject", kind: kindOf(raw) };
  if (raw["format"] === undefined) return { format: FORMAT, problem: "noFormat" };
  const found = JSON.stringify(raw["format"]);
  return {
    format: FORMAT,
    problem: "otherFormat",
    found: found.length > FOUND_MAX ? `${found.slice(0, FOUND_MAX)}…` : found,
  };
}

/**
 * Parses an export. Never throws: a broken file gives empty data and a warning. The issue of a refused
 * file says why, and may quote a piece of it: show it to the person, never send or log it.
 */
export function importData(text: string, options: ImportOptions = {}): ImportResult {
  const warnings: string[] = [];
  const issues: ImportIssue[] = [];
  const warn: Warn = (code, text, params = {}) => {
    warnings.push(text);
    issues.push({ code, params });
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    warn("import.notJson", "not valid JSON, nothing imported", notJsonParams(error, text));
    return { data: emptyData(), warnings, issues };
  }
  if (!isObj(raw) || raw["format"] !== FORMAT) {
    warn("import.notExport", `not a ${FORMAT} file, nothing imported`, notExportParams(raw));
    return { data: emptyData(), warnings, issues };
  }
  const part = brokenList(raw);
  if (part !== undefined) {
    warn("import.notExport", `${part} is not a list, nothing imported`, {
      format: FORMAT,
      problem: "part",
      part,
      kind: kindOf(raw[part]),
    });
    return { data: emptyData(), warnings, issues };
  }
  // In-memory data turned into text without `exportData` still has its values set aside.
  raw = fileDocument(raw);
  if (!isObj(raw)) return { data: emptyData(), warnings, issues };
  for (const k of ["drafts", "pins"])
    if (raw[k] !== undefined && !Array.isArray(raw[k])) warnShape(warn, k);
  for (const k of ["settings", "questionState", "seasonal"])
    if (raw[k] !== undefined && !isObj(raw[k])) warnShape(warn, k);
  const version = num(raw["version"]);
  if (version === undefined || version > VERSION) {
    warn(
      "import.newerVersion",
      `file version ${String(raw["version"])} is newer than ${VERSION}; reading what is known`,
      { version: String(raw["version"]), supported: VERSION },
    );
  }
  const plants: RawPlant[] = [];
  const seen = new Set<string>();
  const list: unknown[] = Array.isArray(raw["plants"]) ? raw["plants"] : [];
  const keepInvalid = options.keepInvalid === true;
  list.forEach((r, i) => {
    const p = parsePlant(r, i, warn, version !== undefined && version < 7, keepInvalid);
    if (p === undefined) return;
    if (seen.has(p.id)) {
      warn("import.duplicateId", `${p.id}: duplicate id, skipped`, { id: p.id });
      if (keepInvalid) {
        let n = 2;
        while (seen.has(`${p.id}~${n}`)) n++;
        const id = `${p.id}~${n}`;
        seen.add(id);
        plants.push({ ...p, id, invalid: ["import.duplicateId"] });
      }
    } else {
      seen.add(p.id);
      plants.push(p);
    }
  });
  const rooms: (Omit<Room, "spaceId"> & { spaceId?: string })[] = [];
  const roomList: unknown[] = Array.isArray(raw["rooms"]) ? raw["rooms"] : [];
  for (const [i, r] of roomList.entries()) {
    const id = isObj(r) ? str(r["id"]) : undefined;
    if (isObj(r) && id !== undefined) {
      const light = LIGHTS.find((x) => x === r["light"]);
      const spaceId = str(r["spaceId"]);
      const calibration = parseCalibration(r["calibration"]);
      const haAreaId = str(r["haAreaId"]);
      const directSun = parseDirectSun(r["directSun"], warn, id);
      const roomStamps = parseStamps(r["stamps"], warn, id);
      const room = {
        ...unknownKeys(r, ROOM_KEYS),
        id,
        name: str(r["name"]) ?? id,
        ...(light === undefined ? {} : { light }),
        ...(spaceId === undefined ? {} : { spaceId }),
        ...(calibration === undefined ? {} : { calibration }),
        ...(haAreaId === undefined ? {} : { haAreaId }),
        ...(directSun === undefined ? {} : { directSun }),
        ...(roomStamps === undefined ? {} : { stamps: roomStamps }),
        ...(r["deleted"] === true ? { deleted: true as const } : {}),
      };
      rooms.push({ ...room, ...notRead(r, room, ["stamps"]) });
    } else {
      warn("import.roomNoId", "ignored a room without id");
      rejectItem(roomList, i);
    }
  }
  const drafts = parseDrafts(raw["drafts"], warn);
  const pins = parsePins(raw["pins"], warn);
  const questionState = parseQuestionState(raw["questionState"]);
  const seasonal = parseSeasonal(raw["seasonal"]);
  const asked = Object.fromEntries(
    ["questionState", "seasonal"].flatMap((k) => {
      const v = raw[k];
      return isObj(v) ? [[k, v]] : [];
    }),
  );
  const spaces = parseSpaces(raw["spaces"], warn);
  const sync = parseSync(raw["sync"], warn);
  const known = new Set(spaces.map((x) => x.id));
  for (const item of [...plants, ...rooms, ...drafts]) {
    if (item.spaceId !== undefined && !known.has(item.spaceId)) {
      warn(
        "import.unknownSpace",
        `${item.id}: unknown space ${item.spaceId}, moved to the first space`,
        {
          id: item.id,
          space: item.spaceId,
        },
      );
    }
  }
  const data = migrate(
    {
      ...unknownKeys(raw, TOP_KEYS),
      ...(spaces.length === 0 ? {} : { spaces }),
      plants,
      rooms,
      ...(drafts.length === 0 ? {} : { drafts }),
      ...(pins.length === 0 ? {} : { pins }),
      ...(questionState === undefined ? {} : { questionState }),
      ...(seasonal === undefined ? {} : { seasonal }),
      settings: parseSettings(raw["settings"], warn),
      ...(sync === undefined ? {} : { sync }),
    },
    version,
  );
  // Compared with the migrated settings: those are what an export is held against.
  const setAside = notRead(
    { ...asked, ...brokenBlocks(raw), rooms: roomList },
    { questionState: questionState ?? {}, seasonal, rooms, settings: data.settings },
  );
  return {
    ...(version === undefined ? {} : { version }),
    data: { ...data, ...setAside },
    warnings,
    issues,
  };
}

/** Why a plant could not be read: the field and the value it had, for a translated, plain-words line. */
export type PlantProblem =
  | { readonly kind: "notObject" }
  | { readonly kind: "notJson" }
  | { readonly kind: "unknown" }
  | { readonly kind: "duplicateId"; readonly value: string }
  | {
      readonly kind: "badValue";
      readonly field: "id" | "style" | "intervalDays";
      readonly value?: string;
    };

function badValue(field: "id" | "style" | "intervalDays", v: unknown): PlantProblem {
  return v === undefined
    ? { kind: "badValue", field }
    : {
        kind: "badValue",
        field,
        value: typeof v === "string" ? v : JSON.stringify(v),
      };
}

/** The first thing wrong with a plant object, the same rules `parsePlant` applies. */
function problemOf(o: Obj): PlantProblem | undefined {
  if (str(o["id"]) === undefined) return badValue("id", undefined);
  if (STYLES.find((s) => s === o["style"]) === undefined) return badValue("style", o["style"]);
  const interval = num(o["intervalDays"]);
  if (interval === undefined || interval < 1) return badValue("intervalDays", o["intervalDays"]);
  return undefined;
}

/** Why a plant a store load kept as unreadable could not be read (derived from the data it still carries). */
export function plantProblem(plant: Pick<Plant, "invalid">): PlantProblem {
  const code = plant.invalid?.[0];
  const o = plant as unknown as Obj;
  if (code === "import.plantNotObject") return { kind: "notObject" };
  if (code === "import.duplicateId") {
    return { kind: "duplicateId", value: (str(o["id"]) ?? "").replace(/~\d+$/, "") };
  }
  const id = str(o["id"]);
  const found = problemOf(
    id !== undefined && /^invalid-\d+$/.test(id) ? { ...o, id: undefined } : o,
  );
  return found ?? { kind: "unknown" };
}

/** The plant as editable JSON: every key it came with, without the unreadable mark. */
export function plantText(plant: Plant): string {
  const rest = Object.fromEntries(
    Object.entries(fileRecord(plant)).filter(([k]) => k !== "invalid"),
  );
  return JSON.stringify(rest, null, 2);
}

/**
 * Check and save: reads `text` as one plant with the same rules as an import. If it reads, it replaces the
 * kept plant `id` and the plant is normal again; if not, the reason comes back and nothing changes.
 */
export function repairPlant(
  data: AppData,
  id: string,
  text: string,
):
  | { readonly ok: true; readonly data: AppData }
  | { readonly ok: false; readonly problem: PlantProblem } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, problem: { kind: "notJson" } };
  }
  if (!isObj(parsed)) return { ok: false, problem: { kind: "notObject" } };
  const problem = problemOf(parsed);
  if (problem !== undefined) return { ok: false, problem };
  const newId = str(parsed["id"]) ?? id;
  if (data.plants.some((p) => p.id === newId && p.id !== id)) {
    return { ok: false, problem: { kind: "duplicateId", value: newId } };
  }
  const old = data.plants.find((p) => p.id === id);
  if (old === undefined) return { ok: false, problem: { kind: "unknown" } };
  // Version 10 so the stamp and "had it since" steps run for the plant coming back.
  const res = importData(
    JSON.stringify({ format: FORMAT, version: 10, plants: [{ ...parsed, invalid: undefined }] }),
  );
  const fixed = res.data.plants[0];
  if (fixed === undefined) return { ok: false, problem: { kind: "unknown" } };
  const space =
    typeof parsed["spaceId"] === "string" && data.spaces.some((s) => s.id === parsed["spaceId"])
      ? fixed.spaceId
      : old.spaceId;
  const next: Plant = { ...fixed, spaceId: space };
  return { ok: true, data: { ...data, plants: data.plants.map((p) => (p.id === id ? next : p)) } };
}

/**
 * Spaces, plants and rooms in their file form, read again: whatever this build cannot read is set aside.
 * For code that works on the file form (merging).
 */
export function readRecords(doc: AppData): AppData {
  const { spaces, plants, rooms } = doc;
  const { data } = importData(
    JSON.stringify({ format: FORMAT, version: VERSION, spaces, plants, rooms }),
    { keepInvalid: true },
  );
  return { ...doc, spaces: data.spaces, plants: data.plants, rooms: data.rooms };
}
