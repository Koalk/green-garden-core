// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The page's hold on the stored garden. Every tab keeps its own copy in memory, so before a save (and
 * before an action) it looks whether another tab has saved, and puts its own change on top of that
 * newer copy. Two tabs that save at the same moment cannot see each other, and the later write replaces
 * the earlier one: `mend` finds that out afterwards and stores the lost edit again. A save that fails is remembered until one works. The gardens the last imports replaced
 * are kept, so those imports can be undone; so is the garden that was not chosen when this browser and
 * the server had different ones. Kept out of `app.ts` (which needs a page) so it can be tested.
 */
import {
  BrowserStore,
  emptyData,
  exportData,
  importData,
  type AppData,
  type KeyValue,
  VERSION,
} from "@green-garden/storage";
import { asRead, fingerprint } from "./fingerprint.ts";
import { LoadGate } from "./load-banner.ts";
import { rebase } from "./rebase.ts";
import { Seen } from "./seen.ts";
import { esc, t } from "./text.ts";

export const GARDEN_KEY = "green-garden";
export const IMPORT_COPY_KEY = `${GARDEN_KEY}.before-import`;
/** How many imports can be undone. */
export const IMPORT_COPIES = 3;

type RemovableKv = KeyValue & Required<Pick<KeyValue, "removeItem">>;

/**
 * The browser's storage, or a stand-in that forgets when the page closes if the browser refuses it
 * (cookies and site data blocked): only asking for `localStorage` already throws then.
 */
export function openBrowserStorage(open: () => RemovableKv): { kv: RemovableKv; blocked: boolean } {
  try {
    const kv = open();
    kv.getItem(GARDEN_KEY);
    return { kv, blocked: false };
  } catch {
    const m = new Map<string, string>();
    const kv: RemovableKv = {
      getItem: (k) => m.get(k) ?? null,
      setItem: (k, v) => void m.set(k, v),
      removeItem: (k) => void m.delete(k),
    };
    return { kv, blocked: true };
  }
}

/**
 * A kept garden, in the export format, and the day of the import that lies between it and the next.
 * `server`: not an import, but the choice between this browser's garden and the server's.
 */
interface ImportCopy {
  readonly on: string;
  readonly text: string;
  readonly server?: true;
}

/** The gardens on both sides of the present one, each list with the nearest garden last. */
interface ImportCopies {
  /** From before the imports. */
  readonly undo: readonly ImportCopy[];
  /** Put aside by undoing imports. */
  readonly redo: readonly ImportCopy[];
}

export type ImportStep = "undo" | "redo";

/** For each direction that is possible: the day of the import it is about, and how many there are. */
export type ImportSteps = {
  readonly [K in ImportStep]?: {
    readonly on: string;
    readonly count: number;
    readonly server?: true;
  };
};

export type StepResult =
  | { readonly ok: true; readonly data: AppData; readonly server: boolean }
  /** Nothing changed: no room to keep the present garden too, or no copy that can be read. */
  | { readonly ok: false; readonly reason: "noRoom" | "unusable" };

const fromServer = (yes: boolean): { server?: true } => (yes ? { server: true } : {});

function parseCopies(stored: string | null): ImportCopies {
  let o: unknown;
  try {
    o = JSON.parse(stored ?? "null");
  } catch {
    o = null;
  }
  if (typeof o !== "object" || o === null) return { undo: [], redo: [] };
  const list = (x: unknown): ImportCopy[] =>
    (Array.isArray(x) ? (x as unknown[]) : []).flatMap((c) => {
      if (typeof c !== "object" || c === null) return [];
      const { on, text, server } = c as Record<string, unknown>;
      return typeof on === "string" && typeof text === "string"
        ? [{ on, text, ...fromServer(server === true) }]
        : [];
    });
  const { undo, redo, before } = o as Record<string, unknown>;
  // Earlier versions kept one garden, with `before` saying which way it goes.
  if (before === "import") return { undo: list([o]), redo: [] };
  if (before === "undo") return { undo: [], redo: list([o]) };
  return { undo: list(undo), redo: list(redo) };
}

export class GardenFile {
  readonly gate: LoadGate;
  /** The last save did not work: the page holds changes the storage does not. */
  failed = false;
  /** The last `load` found no garden, or one with parts gone that no save leaves out. */
  incomplete = false;
  private readonly kv: KeyValue;
  private readonly store: BrowserStore;
  /** The readable texts this tab loaded or saved: its own changes are measured against the last one. */
  private readonly seen: Seen;
  /** The page shows a garden that was to replace the stored one and could not be saved. */
  private apart = false;

  constructor(kv: KeyValue, blocked = false) {
    this.kv = kv;
    this.store = new BrowserStore(kv, GARDEN_KEY);
    this.gate = new LoadGate(this.store, blocked);
    this.seen = new Seen(kv);
  }

  load(): AppData {
    const data = this.gate.load();
    this.apart = false;
    this.incomplete =
      !hasLists(this.store.storedText()) ||
      this.gate.lastLoad?.issues.some((i) => i.code === "import.roomNoId") === true;
    this.noteBase(false);
    return data;
  }

  private noteBase(own: boolean): void {
    if (this.gate.lastLoad?.unreadable === true) return;
    // Two tabs that start with nothing stored share the empty garden.
    this.seen.add(this.store.storedText() ?? exportData(emptyData()), own);
  }

  /** Another tab wrote the record of what it had seen, see `Seen`. */
  learn(record: string | null): void {
    this.seen.learn(record);
  }

  /**
   * When another tab replaced this tab's last save without having seen it, stores that save again on top
   * of the other's. True when it did. The page's own data stays behind until `catchUp`. With no room for
   * it `failed` is set, and `catchUp` puts the edit on the page.
   */
  mend(): boolean {
    if (this.gate.readOnly || !this.store.changedElsewhere()) return false;
    const text = this.kv.getItem(GARDEN_KEY);
    const theirs = text === null ? undefined : readWhole(text);
    if (text === null || theirs === undefined) return false;
    const merged = this.withMissing(text, theirs);
    // It may have been stored again already, or the other tab made the same change.
    if (fingerprint(merged) === fingerprint(theirs)) return false;
    try {
      const next = exportData(merged);
      this.seen.saveOnto(text, next, () => {
        this.kv.setItem(GARDEN_KEY, next);
      });
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  /** `theirs`, which is what `text` says, with the saves of this tab that are missing in it. */
  private withMissing(text: string, theirs: AppData): AppData {
    return (this.seen.missingIn(text) ?? []).reduce(
      (d, [before, after]) => onTop(asRead(before), asRead(after), d),
      theirs,
    );
  }

  /** `mine` on top of what another tab saved since; `mine` itself when none did. */
  catchUp(mine: AppData): AppData {
    this.mend();
    if (!this.store.changedElsewhere()) return mine;
    const theirs = this.gate.load();
    // Nothing to build on: this tab keeps its garden, and the gate now holds back saving.
    if (this.gate.lastLoad?.unreadable === true) return mine;
    const base = this.seen.last() ?? exportData(emptyData());
    const newest = this.withMissing(this.store.storedText() ?? "", theirs);
    this.noteBase(false);
    return onTop(asRead(base), asRead(exportData(mine)), newest);
  }

  /** Saves on top of whatever is stored now and returns what the page should show; see `failed`. */
  save(mine: AppData): AppData {
    const next = this.catchUp(mine);
    if (!this.gate.readOnly) this.failed = !this.write(next);
    return next;
  }

  /** Puts a whole garden in place of the stored one (the server's copy): nothing is merged. */
  replace(next: AppData): void {
    if (this.store.changedElsewhere()) this.load();
    if (this.gate.readOnly) return;
    this.failed = !this.write(next);
    if (this.failed) this.apart = true;
  }

  /**
   * The newest garden of this browser, for the server: the stored one, which has what every tab saved.
   * After a failed save it is the page's (`stored` is false). Undefined while there is none to send:
   * saving is off, or the stored text is not one this page can read and pass on whole.
   */
  newest(mine: AppData): { readonly data: AppData; readonly stored: boolean } | undefined {
    if (this.gate.readOnly) return undefined;
    if (this.failed) {
      return this.store.changedElsewhere() ? undefined : { data: mine, stored: false };
    }
    let text: string | null;
    try {
      text = this.kv.getItem(GARDEN_KEY);
    } catch {
      text = null;
    }
    if (text === null) return { data: mine, stored: false };
    const data = readWhole(text);
    return data === undefined ? undefined : { data, stored: true };
  }

  private write(next: AppData): boolean {
    try {
      this.seen.save(exportData(next), () => {
        this.gate.save(next);
      });
    } catch {
      return false;
    }
    this.noteBase(true);
    this.apart = false;
    return true;
  }

  private copies(): ImportCopies {
    try {
      return parseCopies(this.kv.getItem(IMPORT_COPY_KEY));
    } catch {
      return { undo: [], redo: [] };
    }
  }

  private putCopies(c: ImportCopies): boolean {
    try {
      this.kv.setItem(IMPORT_COPY_KEY, JSON.stringify(c));
      return true;
    } catch {
      return false;
    }
  }

  /** Which imports can be undone, and which undone ones can come back. */
  importCopies(): ImportSteps {
    const { undo, redo } = this.copies();
    const last = (l: readonly ImportCopy[]): ImportSteps["undo"] => {
      const c = l.at(-1);
      return c === undefined
        ? undefined
        : { on: c.on, count: l.length, ...fromServer(c.server === true) };
    };
    const u = last(undo);
    const r = last(redo);
    return { ...(u === undefined ? {} : { undo: u }), ...(r === undefined ? {} : { redo: r }) };
  }

  /** What a write of another garden would take away: `current`, and the stored one if that differs. */
  private present(current: AppData, on: string, server: boolean): ImportCopy[] {
    const stored = this.apart ? this.kv.getItem(GARDEN_KEY) : null;
    return [...(stored === null ? [] : [stored]), exportData(current)].map((text) => ({
      on,
      text,
      ...fromServer(server),
    }));
  }

  /**
   * Writes `next` over the garden in an order that loses nothing wherever it stops: first `during`,
   * which has every garden there is, then the garden, and only then `after`, without the copies that
   * are no longer needed. False when either of the first two fails: then all is as it was.
   */
  private writeKeeping(next: AppData, during: ImportCopies, after: ImportCopies): boolean {
    const earlier = this.kv.getItem(IMPORT_COPY_KEY);
    if (!this.putCopies(during)) return false;
    if (this.write(next)) {
      this.failed = false;
      this.putCopies(after); // if this fails, there is a copy too many
      return true;
    }
    try {
      if (earlier === null) this.kv.removeItem?.(IMPORT_COPY_KEY);
      else this.kv.setItem(IMPORT_COPY_KEY, earlier);
    } catch {
      // `during` stays: a copy too many
    }
    return false;
  }

  /**
   * Replaces the garden with an imported one and keeps the garden it replaces; imports undone before
   * can then no longer come back. False when there is no room for both: then nothing changed. While
   * saving is off, the import is on the page only. `server`: the garden comes from the server.
   */
  importOver(current: AppData, imported: AppData, on: string, server = false): boolean {
    const mine = this.catchUp(current);
    if (this.gate.readOnly) return true;
    const { undo, redo } = this.copies();
    const all = [...undo, ...this.present(mine, on, server)];
    return this.writeKeeping(
      imported,
      { undo: all, redo },
      { undo: all.slice(-IMPORT_COPIES), redo: [] },
    );
  }

  /** Keeps a garden that is not going to be used, as if it had been here before the present one. */
  keepAside(other: AppData, on: string): boolean {
    const all = [...this.copies().undo, { on, text: exportData(other), ...fromServer(true) }];
    return this.putCopies({ undo: all.slice(-IMPORT_COPIES), redo: [] });
  }

  /** Goes one import back or forward again; the present garden is kept on the other side. */
  stepImport(step: ImportStep, current: AppData): StepResult {
    const mine = this.catchUp(current);
    const kept = this.copies();
    const from = kept[step];
    const copy = from.at(-1);
    if (copy === undefined || this.gate.readOnly) return { ok: false, reason: "unusable" };
    const back = importData(copy.text, { keepInvalid: true });
    if (back.issues.some((i) => i.code === "import.notJson" || i.code === "import.notExport")) {
      return { ok: false, reason: "unusable" };
    }
    const server = copy.server === true;
    const other = step === "undo" ? "redo" : "undo";
    const during = { ...kept, [other]: [...kept[other], ...this.present(mine, copy.on, server)] };
    const after = { ...during, [step]: from.slice(0, -1) };
    return this.writeKeeping(back.data, during, after)
      ? { ok: true, data: back.data, server }
      : { ok: false, reason: "noRoom" };
  }
}

/** Every save writes both lists, also when they are empty. */
function hasLists(text: string | undefined): boolean {
  try {
    const o = JSON.parse(text ?? "null") as Partial<Record<"plants" | "rooms", unknown>> | null;
    return Array.isArray(o?.plants) && Array.isArray(o.rooms);
  } catch {
    return false;
  }
}

/** The garden in a stored text, or undefined when this page cannot read it and pass it on whole. */
function readWhole(text: string): AppData | undefined {
  const r = importData(text, { keepInvalid: true });
  const whole =
    (r.version ?? 0) <= VERSION &&
    !r.issues.some((i) => i.code === "import.notJson" || i.code === "import.notExport");
  return whole ? r.data : undefined;
}

/** What `mine` changed since `base`, on top of `theirs`. */
function onTop(base: AppData, mine: AppData, theirs: AppData): AppData {
  const merged = rebase(withoutSync(base), withoutSync(mine), withoutSync(theirs));
  // Whose device this is belongs to the browser, not to a tab.
  return theirs.sync === undefined ? merged : { ...merged, sync: theirs.sync };
}

function withoutSync(d: AppData): AppData {
  return Object.fromEntries(Object.entries(d).filter(([k]) => k !== "sync")) as unknown as AppData;
}

/** Stays until a save works: the change is on the page and nowhere else. */
export function saveFailedHtml(): string {
  return `<section role="alert" id="save-failed" class="notice"><p>${esc(t("save.failed"))}</p>
    <p><button type="button" data-action="save-retry">${esc(t("save.retry"))}</button>
    <button type="button" class="secondary" data-action="export">${esc(t("data.download"))}</button></p></section>`;
}

/** Under the import form: the way back through the last imports and choices, and forward again. */
export function importStepsHtml(steps: ImportSteps): string {
  const block = (step: ImportStep, note: string): string => {
    const s = steps[step];
    if (s === undefined) return "";
    if (s.server === true) {
      return `<p>${esc(t("importCopy.serverNote", { n: s.count, date: s.on }))}</p>
    <p><button type="button" class="secondary" data-action="import-${step}">${esc(t("importCopy.server"))}</button></p>`;
    }
    return `<p>${esc(t(note, { n: s.count, date: s.on }))}</p>
    <p><button type="button" class="secondary" data-action="import-${step}">${esc(t(`importCopy.${step}`))}</button></p>`;
  };
  return block("undo", "importCopy.note") + block("redo", "importCopy.undoneNote");
}
