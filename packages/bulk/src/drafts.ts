// SPDX-License-Identifier: AGPL-3.0-only

/** Pure helpers for the add-plant modal: drafts ("Save for later"), validation, form values to a plant. */
import type { AppData, Plant, PlantDraft } from "@green-garden/storage";
import { activeSpaceId } from "@green-garden/storage";
import type { Translate } from "@green-garden/i18n";
import { nextId } from "./ids.ts";

const DRAINAGE_VALUES = ["hole", "cachepot", "no_hole", "self_watering"] as const;

type Fields = Readonly<Record<string, string>>;

/**
 * The direct-sun hours field: "" unknown, "none" no sun, else "7-11,15-18". Whole hours, sorted,
 * not overlapping, at most 3 ranges; anything else is undefined (left unset).
 */
export function parseSunRanges(
  text: string,
): readonly { readonly from: number; readonly to: number }[] | undefined {
  const s = text.trim();
  if (s === "none") return [];
  if (s === "") return undefined;
  const out: { from: number; to: number }[] = [];
  for (const part of s.split(",")) {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(part.trim());
    if (m === null) return undefined;
    const from = Number(m[1]);
    const to = Number(m[2]);
    if (from >= to || to > 24) return undefined;
    const prev = out[out.length - 1];
    if (prev !== undefined && from < prev.to) return undefined;
    out.push({ from, to });
  }
  return out.length > 3 ? undefined : out;
}

/** Ranges to the field's text ([] is "none"). */
export function serialiseSunRanges(
  ranges: readonly { readonly from: number; readonly to: number }[],
): string {
  return ranges.length === 0
    ? "none"
    : ranges.map((r) => `${String(r.from)}-${String(r.to)}`).join(",");
}

/** Saves the form as a draft; with `id` it replaces that draft. Never touches plants, so it is never scheduled. */
export function saveDraft(
  data: AppData,
  fields: Fields,
  savedOn: string,
  id?: string,
  plantId?: string,
): AppData {
  const old = data.drafts ?? [];
  const draftId =
    id ??
    nextId(
      old.map((d) => d.id),
      "d",
    );
  const draft: PlantDraft = {
    id: draftId,
    spaceId: activeSpaceId(data),
    savedOn,
    fields,
    ...(plantId === undefined ? {} : { plantId }),
  };
  const drafts = old.some((d) => d.id === draftId)
    ? old.map((d) => (d.id === draftId ? draft : d))
    : [...old, draft];
  return { ...data, drafts };
}

/** Removes a draft; the `drafts` key goes away with the last one. */
export function deleteDraft(data: AppData, id: string): AppData {
  const rest = (data.drafts ?? []).filter((d) => d.id !== id);
  const others = Object.fromEntries(Object.entries(data).filter(([k]) => k !== "drafts"));
  return (rest.length === 0 ? others : { ...others, drafts: rest }) as unknown as AppData;
}

export function draftFields(data: AppData, id: string): Fields {
  return (data.drafts ?? []).find((d) => d.id === id)?.fields ?? {};
}

/** True when the form differs from how it was opened (whitespace and empty-versus-missing do not count). */
export function hasUnsavedChanges(initial: Fields, current: Fields): boolean {
  const keys = new Set([...Object.keys(initial), ...Object.keys(current)]);
  for (const k of keys) if ((initial[k] ?? "").trim() !== (current[k] ?? "").trim()) return true;
  return false;
}

const STYLES = ["keep_moist", "let_top_dry", "let_fully_dry"];

export type FieldIssue = "error.name" | "error.style" | "error.interval";

/** What stops the modal from saving a plant, as message keys. Empty when it can be saved. */
export function plantFieldIssues(f: Fields): FieldIssue[] {
  const issues: FieldIssue[] = [];
  if ((f["plantName"] ?? "").trim() === "") issues.push("error.name");
  if (!STYLES.includes(f["style"] ?? "")) issues.push("error.style");
  const interval = Number(f["intervalDays"]);
  if ((f["intervalDays"] ?? "").trim() === "" || !Number.isFinite(interval) || interval < 1)
    issues.push("error.interval");
  return issues;
}

/** The same, worded with `tr` (web-ui passes its `t`, the app its own). */
export function validatePlantFields(f: Fields, tr: Translate): string[] {
  return plantFieldIssues(f).map((k) => tr(k));
}

function fieldNum(f: Fields, k: string): number | undefined {
  const v = (f[k] ?? "").trim();
  return v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;
}

/** Shown in the source field of a plant that has none; it is not saved unless it was typed. */
export const NO_SOURCE_TEXT = "manual entry";

/** The form's text for each field of a plant; what the plant does not have is left out. */
export function plantToFields(plant: Plant): Record<string, string> {
  const f: Record<string, string> = {
    plantName: plant.name,
    style: plant.style,
    intervalDays: String(plant.intervalDays),
  };
  const opt: Record<string, string | number | undefined> = {
    species: plant.species,
    roomId: plant.roomId,
    lastWatered: plant.lastWatered,
    addedOn: plant.addedOn,
    addedOnEstimated: plant.addedOnEstimated === true ? "1" : undefined,
    potDiameterCm: plant.potDiameterCm,
    potHeightCm: plant.potHeightCm,
    drainage: plant.drainage,
    restFactor: plant.restFactor,
    dryTolDays: plant.dryTolDays,
    wetTolDays: plant.wetTolDays,
    source: plant.source,
    placement: plant.placement,
    sheltered: plant.sheltered === undefined ? undefined : plant.sheltered ? "1" : "0",
    directSun: plant.directSun === undefined ? undefined : serialiseSunRanges(plant.directSun),
  };
  for (const [k, v] of Object.entries(opt)) if (v !== undefined) f[k] = String(v);
  return f;
}

/** What the form shows for a field the plant does not have, where that is not an empty box. */
const SHOWN_WHEN_ABSENT: Fields = {
  drainage: "hole",
  placement: "indoor",
  source: NO_SOURCE_TEXT,
};

/** Facts about the species, which the form does not show: another species does not inherit them. */
const SPECIES_FACTS: readonly string[] = [
  "rootDepth",
  "droughtTolerance",
  "dormancy",
  "establishmentSeasons",
  "establishingIntervalDays",
  "reminderOnly",
  "unmatched",
] satisfies (keyof Plant)[];

type Editable = { -readonly [K in keyof Plant]: Plant[K] };

function dropSpeciesFacts(plant: Editable): void {
  for (const k of SPECIES_FACTS) Reflect.deleteProperty(plant, k);
  // A value of theirs this build could not read goes too, or it would come back on export.
  const kept = plant.valuesNotRead?.filter((e) => !SPECIES_FACTS.includes(e.path[0] ?? ""));
  if (kept === undefined) return;
  if (kept.length === 0) delete plant.valuesNotRead;
  else plant.valuesNotRead = kept;
}

/**
 * A plant from the modal's field values. An edit starts from `old` and changes only the fields whose
 * text differs from what the form shows for it, so everything else is kept, keys this build does not
 * know included. `opened` is the form as it was when it opened on `old`: a field that still reads the same
 * was not edited, even when the form could not show the stored value.
 */
export function plantFromFields(
  f: Fields,
  old: Plant | undefined,
  opened?: Fields,
): Omit<Plant, "id" | "spaceId"> {
  const shown = old === undefined ? undefined : plantToFields(old);
  const text = (k: string): string => (f[k] ?? "").trim();
  const edited = (k: string): boolean => {
    if (shown === undefined) return true;
    if (f[k] === undefined || f[k] === opened?.[k]) return false;
    return text(k) !== (shown[k] ?? SHOWN_WHEN_ABSENT[k] ?? "").trim();
  };
  const base: Editable =
    old === undefined
      ? { id: "", spaceId: "", name: "", style: "let_top_dry", intervalDays: 7, logs: [] }
      : { ...old };
  if (edited("species")) dropSpeciesFacts(base);
  if (edited("plantName")) base.name = text("plantName") || "Unnamed";
  if (edited("style")) {
    const style = text("style");
    base.style = style === "keep_moist" || style === "let_fully_dry" ? style : "let_top_dry";
  }
  if (edited("intervalDays"))
    base.intervalDays = Math.max(1, Math.round(fieldNum(f, "intervalDays") ?? 7));
  for (const k of ["species", "roomId", "lastWatered", "source"] as const) {
    if (!edited(k)) continue;
    Reflect.deleteProperty(base, k);
    if (text(k) !== "") base[k] = text(k);
  }
  for (const k of [
    "potDiameterCm",
    "potHeightCm",
    "restFactor",
    "dryTolDays",
    "wetTolDays",
  ] as const) {
    if (!edited(k)) continue;
    Reflect.deleteProperty(base, k);
    const v = fieldNum(f, k);
    if (v !== undefined) base[k] = v;
  }
  if (edited("placement")) {
    // Indoors is the default and stays unset; only the outdoor chips are saved.
    delete base.placement;
    if (f["placement"] === "outdoor_pot" || f["placement"] === "ground")
      base.placement = f["placement"];
  }
  if (edited("drainage")) {
    delete base.drainage;
    const drainage = DRAINAGE_VALUES.find((d) => d === f["drainage"]);
    if (drainage !== undefined && drainage !== "hole") base.drainage = drainage;
  }
  // Under cover and sun hours come from the outdoor rows; an empty value means unknown again.
  const sources: { [k: string]: "user" } = {};
  if (edited("sheltered")) {
    delete base.sheltered;
    if (f["sheltered"] === "1" || f["sheltered"] === "0") {
      base.sheltered = f["sheltered"] === "1";
      sources["sheltered"] = "user";
    }
  }
  if (edited("directSun")) {
    delete base.directSun;
    const ranges = parseSunRanges(text("directSun"));
    if (ranges !== undefined) {
      base.directSun = ranges;
      sources["directSun"] = "user";
    }
  }
  if (Object.keys(sources).length > 0) base.fieldSources = { ...base.fieldSources, ...sources };
  if (edited("addedOn")) {
    // An estimated date the user left alone stays an estimate; typing a new one makes it real.
    delete base.addedOn;
    delete base.addedOnEstimated;
    if (text("addedOn") !== "") base.addedOn = text("addedOn");
  }
  return Object.fromEntries(
    Object.entries(base).filter(([k]) => k !== "id" && k !== "spaceId"),
  ) as Omit<Plant, "id" | "spaceId">;
}
