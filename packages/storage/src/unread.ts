// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Values this build cannot read, set aside on load and put back on export.
 *
 * Two builds of one format version can disagree about the values a field may hold. A value that is
 * unknown here must not reach the engine or a screen, and must not be lost either. So the parsed record
 * leaves the field out (or at its default) and carries the original in `valuesNotRead`; `exportData` writes
 * it back where it came from. The key exists in memory only: the file looks as it did.
 *
 * A value goes back only while the field still reads as it did on load. Once someone has set the field,
 * their value stands. Unknown items of a list go back into the list whatever happened to the known ones.
 */

export interface ValueNotRead {
  /** Keys from the record down to the field. */
  readonly path: readonly string[];
  /** The original value of the field. */
  readonly value?: unknown;
  /** What the field reads as in its place; absent when the field is left out. */
  readonly read?: unknown;
  /** For a list: the items left out, each with its original position. */
  readonly items?: readonly RejectedItem[];
}

export interface RejectedItem {
  readonly at: number;
  readonly value: unknown;
}

export const NOT_READ_KEY = "valuesNotRead";

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** List items the parsers could not read, by the list they came from. */
const rejectedItems = new WeakMap<readonly unknown[], RejectedItem[]>();

/** Notes that the item at `at` of `list` was left out because this build cannot read it. */
export function rejectItem(list: readonly unknown[], at: number): void {
  const items = rejectedItems.get(list) ?? [];
  items.push({ at, value: list[at] });
  rejectedItems.set(list, items);
}

/** The items of `list` that `read` understands; the others are noted as rejected. */
export function readList<T>(list: unknown, read: (v: unknown) => T | undefined): T[] {
  if (!Array.isArray(list)) return [];
  return (list as unknown[]).flatMap((v, i) => {
    const x = read(v);
    if (x !== undefined) return [x];
    rejectItem(list as unknown[], i);
    return [];
  });
}

/** Switches that are only ever stored as `true`: `false` says the same as leaving them out. */
const TRUE_ONLY: ReadonlySet<string> = new Set([
  "reminderOnly",
  "unmatched",
  "deleted",
  "addedOnEstimated",
  "children",
  "neverPlant",
]);

/** Values that hold nothing, so nothing is lost when they are left out. */
function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return isObj(v) && Object.keys(v).length === 0;
}

/** Whether `read` is `raw` tidied up (rounded, or without its sign) and not a stand-in for it. */
function sameReading(raw: unknown, read: unknown): boolean {
  if (typeof raw === "number" && typeof read === "number")
    return Math.abs(Math.abs(raw) - Math.abs(read)) < 1;
  return raw === read;
}

/**
 * Everything in `raw` that `parsed` does not show. `reported` lists the top-level keys whose problems the
 * parser has already put in a warning.
 */
export function notRead(
  raw: Obj,
  parsed: object,
  reported: readonly string[] = [],
): { readonly valuesNotRead?: readonly ValueNotRead[] } {
  const out: ValueNotRead[] = [];
  const walk = (from: Obj, to: Obj, path: readonly string[]): void => {
    for (const [k, value] of Object.entries(from)) {
      if (path.length === 0 && reported.includes(k)) continue;
      const here = [...path, k];
      const items = Array.isArray(value) ? rejectedItems.get(value as unknown[]) : undefined;
      const read = to[k];
      if (items !== undefined) out.push({ path: here, items });
      else if (isEmpty(value) || (Array.isArray(value) && Array.isArray(read))) continue;
      else if (value === false && (TRUE_ONLY.has(k) || path[path.length - 1] === "never")) continue;
      // A measured amount replaces a factor: both are known, one is used.
      else if (k === "factor" && "measuredMl" in to) continue;
      else if (isObj(value) && isObj(read)) walk(value, read, here);
      else if (read === undefined) out.push({ path: here, value });
      else if (!sameReading(value, read)) out.push({ path: here, value, read });
    }
  };
  walk(raw, parsed as Obj, []);
  return out.length === 0 ? {} : { valuesNotRead: out };
}

/** `now` with the keys of `value` it lacks. */
function filled(now: Obj, value: Obj): Obj {
  const out: Obj = { ...now };
  for (const [k, v] of Object.entries(value)) {
    const have = out[k];
    if (have === undefined) out[k] = v;
    else if (isObj(have) && isObj(v)) out[k] = filled(have, v);
  }
  return out;
}

function restored(now: unknown, e: ValueNotRead): unknown {
  if (e.items !== undefined) {
    if (now !== undefined && !Array.isArray(now)) return now;
    const list = [...((now as unknown[] | undefined) ?? [])];
    for (const { at, value } of e.items) list.splice(Math.min(at, list.length), 0, value);
    return list;
  }
  if (e.read === undefined && isObj(now) && isObj(e.value)) return filled(now, e.value);
  return JSON.stringify(now) === JSON.stringify(e.read) ? e.value : now;
}

function putBack(node: Obj, path: readonly string[], e: ValueNotRead): Obj {
  const [k, ...rest] = path;
  if (k === undefined) return node;
  if (rest.length === 0) {
    const value = restored(node[k], e);
    return value === undefined ? node : { ...node, [k]: value };
  }
  let child = node[k];
  // Two blocks are left out when nothing known is in them: a household without known pets, and the
  // question state. Anything else that is gone was removed on purpose, and what it held goes with it.
  if (child === undefined && (k === "household" || k === "questionState")) child = {};
  if (!isObj(child)) return node;
  const next = putBack(child, rest, e);
  return next === child ? node : { ...node, [k]: next };
}

const isEntry = (e: unknown): e is ValueNotRead =>
  isObj(e) &&
  Array.isArray(e["path"]) &&
  e["path"].every((k) => typeof k === "string") &&
  (e["items"] === undefined ||
    (Array.isArray(e["items"]) &&
      e["items"].every((i) => isObj(i) && typeof i["at"] === "number")));

/** A record as the file has it: the values set aside are back in place. */
export function fileRecord<T extends object>(record: T): T {
  if (!(NOT_READ_KEY in record)) return record;
  const { [NOT_READ_KEY]: entries, ...rest } = record as Obj;
  const list = Array.isArray(entries) ? (entries as unknown[]).filter(isEntry) : [];
  return list.reduce<Obj>((acc, e) => putBack(acc, e.path, e), rest) as T;
}

const RECORD_LISTS = ["spaces", "plants", "rooms", "drafts"] as const;

/** The whole document as the file has it. Also takes a file as read, where it changes nothing. */
export function fileDocument(data: object): object {
  let doc = { ...data } as Obj;
  const own = doc[NOT_READ_KEY];
  if (Array.isArray(own)) {
    // What was asked about a plant goes with the plant.
    const ids = new Set(
      (Array.isArray(doc["plants"]) ? (doc["plants"] as unknown[]) : []).map((p) =>
        isObj(p) ? p["id"] : undefined,
      ),
    );
    doc[NOT_READ_KEY] = (own as unknown[]).filter(
      (e) =>
        isEntry(e) &&
        (e.path[0] !== "questionState" || e.path[1] === undefined || ids.has(e.path[1])),
    );
  }
  doc = fileRecord(doc);
  for (const k of RECORD_LISTS) {
    const list = doc[k];
    if (Array.isArray(list))
      doc[k] = (list as unknown[]).map((r) => (isObj(r) ? fileRecord(r) : r));
  }
  for (const k of ["settings", "sync"]) {
    const record = doc[k];
    if (isObj(record)) doc[k] = fileRecord(record);
  }
  return doc;
}
