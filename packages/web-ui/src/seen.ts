// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Which stored gardens a tab had seen when it saved. A browser shows a tab the saves of the others a
 * moment late, so a save can replace one its tab knew nothing of. The text alone does not tell that
 * apart from a removal on purpose. So each save also writes a record of the texts it was made from, by
 * their digests, and the tab whose save was replaced looks there whether its own is among them.
 */
import type { KeyValue } from "@green-garden/storage";
import { digest } from "./fingerprint.ts";

export const SEEN_KEY = "green-garden.seen";
/** Digests in a record. */
const RECORD = 40;
/** Texts a tab remembers, to go back to the last one it shares with another tab. */
const TEXTS = 20;
/** Records of other saves a tab remembers. */
const RECORDS = 40;

/** What is in a saved garden, as digests of earlier texts, newest last. */
interface Made {
  /** All that these texts had. */
  readonly after: readonly string[];
  /** Only what the tab that saved these changed with that save, put back on top of another garden. */
  readonly parts: readonly string[];
}

interface Text {
  readonly id: string;
  readonly text: string;
  /** This tab saved it; otherwise it was loaded. */
  readonly own: boolean;
}

export class Seen {
  private readonly kv: KeyValue;
  /** What this tab loaded or saved itself, the last one at the end. */
  private texts: readonly Text[] = [];
  /** What is in the last one, itself included. */
  private made: Made = { after: [], parts: [] };
  /** By the digest of a saved text. */
  private readonly records = new Map<string, Made>();

  constructor(kv: KeyValue) {
    this.kv = kv;
  }

  /**
   * Takes in a record, from storage or from the event another tab's write causes. The events matter when
   * the writes of two tabs mix: then the record left in storage can be about the text that was replaced.
   */
  learn(record: string | null): void {
    let o: unknown;
    try {
      o = JSON.parse(record ?? "null");
    } catch {
      return;
    }
    if (typeof o !== "object" || o === null) return;
    const { text, after, parts } = o as Record<string, unknown>;
    if (typeof text !== "string" || !Array.isArray(after)) return;
    this.records.delete(text);
    this.records.set(text, { after: digests(after), parts: digests(parts) });
    for (const k of [...this.records.keys()].slice(0, -RECORDS)) this.records.delete(k);
  }

  private stored(): string | null {
    try {
      return this.kv.getItem(SEEN_KEY);
    } catch {
      return null;
    }
  }

  private madeOf(id: string): Made | undefined {
    this.learn(this.stored());
    return this.records.get(id);
  }

  /** This tab now builds on `text`, which it saved itself (`own`) or loaded. */
  add(text: string, own: boolean): void {
    const id = digest(text);
    const known = this.texts.find((x) => x.id === id)?.own === true;
    // Not what this tab had seen besides: a loaded text need not have it, and its owner puts it back.
    const { after, parts } = this.madeOf(id) ?? this.made;
    this.made = { after: listed(after, [id]), parts };
    this.texts = [...this.texts.filter((x) => x.id !== id), { id, text, own: own || known }].slice(
      -TEXTS,
    );
  }

  /** The text this tab builds on. */
  last(): string | undefined {
    return this.texts.at(-1)?.text;
  }

  /**
   * The own saves of this tab that the one who saved `text` had not seen, so they are missing there: for
   * each run of them the text before and after it. What lies between two runs came from other tabs, and
   * is theirs to put back, or it would come back twice.
   *
   * Undefined when it is not known: nothing in common, or no record of this save (an earlier version of
   * the page). A text that was there before has a record from that time, without the text itself.
   */
  missingIn(text: string): readonly (readonly [before: string, after: string])[] | undefined {
    const missing = this.missing(text);
    if (missing === undefined) return undefined;
    const runs: { from: number; to: number }[] = [];
    for (const n of missing) {
      const run = runs.at(-1);
      if (run?.to === n - 1) run.to = n;
      else runs.push({ from: n - 1, to: n });
    }
    const at = (n: number): string => this.texts[n]?.text ?? "";
    return runs.map(({ from, to }) => [at(from), at(to)]);
  }

  /** Where in `texts` the own saves are that `text` does not have; never the first. */
  private missing(text: string): readonly number[] | undefined {
    const id = digest(text);
    const made = this.madeOf(id);
    if (made === undefined) return undefined;
    const there = new Set([...made.after, id]);
    const shared = this.texts.findLastIndex((x) => there.has(x.id));
    if (shared === -1) return undefined;
    if (this.texts[shared]?.id === id && !made.after.includes(id)) return undefined;
    return this.texts.flatMap((x, n) =>
      n > shared && x.own && !made.parts.includes(x.id) ? [n] : [],
    );
  }

  /** Writes a garden made from the last text, see `write`. */
  save(next: string, write: () => void): void {
    this.write(next, this.made, write);
  }

  /** Writes a garden made from `theirs` and the own saves missing there, see `write`. */
  saveOnto(theirs: string, next: string, write: () => void): void {
    const own = (this.missing(theirs) ?? []).flatMap((n) => this.texts[n]?.id ?? []);
    const id = digest(theirs);
    const { after, parts } = this.madeOf(id) ?? { after: [], parts: [] };
    const made = {
      after: listed(after, [id]),
      parts: listed(parts, own),
    };
    this.write(next, made, write);
  }

  /**
   * The record goes first, so whoever sees the garden can know its record. When `write` throws, the
   * record is put back.
   */
  private write(next: string, made: Made, write: () => void): void {
    const earlier = this.stored();
    this.put(JSON.stringify({ text: digest(next), ...made }));
    try {
      write();
    } catch (e) {
      this.put(earlier);
      throw e;
    }
  }

  private put(record: string | null): void {
    try {
      if (record === null) this.kv.removeItem?.(SEEN_KEY);
      else this.kv.setItem(SEEN_KEY, record);
      this.learn(record);
    } catch {
      // no room: the other tabs take the save as made with everything seen
    }
  }
}

const digests = (list: unknown): string[] =>
  (Array.isArray(list) ? (list as unknown[]) : []).filter((x) => typeof x === "string");

/** Each once, `last` at the end; the oldest go when there are too many. */
function listed(ids: readonly string[], last: readonly string[]): string[] {
  return [...ids.filter((x) => !last.includes(x)), ...last].slice(-RECORD);
}
