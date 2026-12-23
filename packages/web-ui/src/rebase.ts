// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Two tabs of one browser share one stored garden. When the other tab saved first, this tab's change
 * is put on top of that newer copy: `rebase(base, mine, theirs)`, where `base` is the copy both
 * started from. Changes to different things are both kept; when both changed the same field, this
 * tab's edit (the later one) wins; a removal never takes along something the other side changed.
 *
 * This is not `merge` in the storage package: that one joins two devices by the stamp on each field,
 * and the web page does not stamp its edits. Here the common starting copy says who changed what.
 */
import type { AppData } from "@green-garden/storage";

type Obj = Readonly<Record<string, unknown>>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Equal as JSON, whatever the order of the keys; a key set to undefined counts as absent. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (!isObj(a) || !isObj(b)) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => same(a[k], b[k]));
}

/** The day of a dated entry (a log, a move, a pin, an away day). */
function dayOf(x: unknown): string | undefined {
  const day = isObj(x) ? (x["date"] ?? x["on"]) : x;
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}/.test(day) ? day : undefined;
}

/** Lists whose entries can be told apart are joined entry by entry; any other list is one value. */
const joinable = (list: readonly unknown[]): boolean =>
  list.every((x) => !isObj(x) || typeof x["id"] === "string" || dayOf(x) !== undefined);

/** Entries by ID, or by content (numbered, so two equal entries stay two). */
function keyed(list: readonly unknown[]): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const x of list) {
    const key = isObj(x) && typeof x["id"] === "string" ? `id ${x["id"]}` : JSON.stringify(x);
    let k = key;
    for (let n = 2; out.has(k); n++) k = `${key} ${String(n)}`;
    out.set(k, x);
  }
  return out;
}

function mergeLists(
  base: readonly unknown[],
  mine: readonly unknown[],
  theirs: readonly unknown[],
): readonly unknown[] {
  const b = keyed(base);
  const m = keyed(mine);
  const th = keyed(theirs);
  const out: unknown[] = [];
  for (const [k, v] of th) {
    const merged = merge3(b.get(k), m.get(k), v);
    if (merged !== undefined) out.push(merged);
  }
  for (const [k, v] of m) {
    if (th.has(k)) continue;
    const merged = merge3(b.get(k), v, undefined);
    if (merged !== undefined) out.push(merged);
  }
  if (out.length === 0 || !out.every((x) => dayOf(x) !== undefined)) return out;
  return out.sort((x, y) => (dayOf(x) ?? "").localeCompare(dayOf(y) ?? ""));
}

function merge3(base: unknown, mine: unknown, theirs: unknown): unknown {
  if (same(mine, base)) return theirs;
  if (same(theirs, base) || same(mine, theirs)) return mine;
  // Removed on one side and changed on the other: the change stays.
  if (mine === undefined) return theirs;
  if (theirs === undefined) return mine;
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const from: readonly unknown[] = Array.isArray(base) ? base : [];
    return [from, mine, theirs].every(joinable) ? mergeLists(from, mine, theirs) : mine;
  }
  if (isObj(mine) && isObj(theirs)) {
    const from = isObj(base) ? base : {};
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const v = merge3(from[k], mine[k], theirs[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return mine;
}

const REFERENCES = new Set(["id", "roomId", "plantId", "from"]);

/** Gives a record a new ID, together with everything that points at it by value or by key. */
function renamed(v: unknown, from: string, to: string): unknown {
  if (Array.isArray(v)) return v.map((x) => renamed(x, from, to));
  if (!isObj(v)) return v;
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [
      k === from ? to : k === `room:${from}` ? `room:${to}` : k,
      REFERENCES.has(k) && x === from ? to : renamed(x, from, to),
    ]),
  );
}

/**
 * IDs are handed out in order, so two tabs give the same next one to different things. This tab's
 * new records that clash move to an ID that is free everywhere, before anything is matched by ID.
 */
function withFreeIds(base: AppData, mine: AppData, theirs: AppData): AppData {
  let out = mine;
  for (const kind of ["plants", "rooms", "drafts"] as const) {
    const ids = (d: AppData): string[] => (d[kind] ?? []).map((x) => x.id);
    const before = new Set(ids(base));
    const there = new Map((theirs[kind] ?? []).map((x) => [x.id, x]));
    for (const record of mine[kind] ?? []) {
      const other = there.get(record.id);
      if (before.has(record.id) || other === undefined || same(record, other)) continue;
      const taken = new Set([...before, ...there.keys(), ...ids(out)]);
      const prefix = record.id.replace(/\d+$/, "");
      let n = 1;
      while (taken.has(`${prefix}${String(n)}`)) n += 1;
      out = renamed(out, record.id, `${prefix}${String(n)}`) as AppData;
    }
  }
  return out;
}

export function rebase(base: AppData, mine: AppData, theirs: AppData): AppData {
  if (same(mine, base)) return theirs;
  if (same(theirs, base)) return mine;
  return merge3(base, withFreeIds(base, mine, theirs), theirs) as AppData;
}
