// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The page's hold on the stored garden. Every tab keeps its own copy in memory, so before a save (and
 * before an action) it looks whether another tab has saved, and puts its own change on top of that
 * newer copy. A save that fails is remembered until one works. An import keeps one copy of the garden
 * it replaces. Kept out of `app.ts` (which needs a page) so it can be tested.
 */
import {
  BrowserStore,
  emptyData,
  exportData,
  importData,
  type AppData,
  type KeyValue,
} from "@green-garden/storage";
import { LoadGate } from "./load-banner.ts";
import { rebase } from "./rebase.ts";
import { esc, t } from "./text.ts";

export const GARDEN_KEY = "green-garden";
export const IMPORT_COPY_KEY = `${GARDEN_KEY}.before-import`;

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

/** What the kept copy is: the garden from before an import, or the one an undo put aside. */
export interface ImportCopy {
  readonly on: string;
  readonly before: "import" | "undo";
}

/** The data as a reload would read it, so two copies differ only where someone changed something. */
const asRead = (text: string): AppData => importData(text, { keepInvalid: true }).data;

export class GardenFile {
  readonly gate: LoadGate;
  /** The last save did not work: the page holds changes the storage does not. */
  failed = false;
  private readonly kv: KeyValue;
  private readonly store: BrowserStore;
  /** The last readable text this tab loaded or saved: what its own changes are measured against. */
  private base: string | undefined;

  constructor(kv: KeyValue, blocked = false) {
    this.kv = kv;
    this.store = new BrowserStore(kv, GARDEN_KEY);
    this.gate = new LoadGate(this.store, blocked);
  }

  load(): AppData {
    const data = this.gate.load();
    this.noteBase();
    return data;
  }

  private noteBase(): void {
    if (this.gate.lastLoad?.unreadable !== true) this.base = this.store.storedText();
  }

  /** `mine` on top of what another tab saved since; `mine` itself when none did. */
  catchUp(mine: AppData): AppData {
    if (!this.store.changedElsewhere()) return mine;
    const theirs = this.gate.load();
    // Nothing to build on: this tab keeps its garden, and the gate now holds back saving.
    if (this.gate.lastLoad?.unreadable === true) return mine;
    const base = asRead(this.base ?? exportData(emptyData()));
    this.noteBase();
    const merged = rebase(
      withoutSync(base),
      withoutSync(asRead(exportData(mine))),
      withoutSync(theirs),
    );
    // Whose device this is belongs to the browser, not to a tab.
    return theirs.sync === undefined ? merged : { ...merged, sync: theirs.sync };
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
    if (!this.gate.readOnly) this.failed = !this.write(next);
  }

  private write(next: AppData): boolean {
    try {
      this.gate.save(next);
    } catch {
      return false;
    }
    this.base = this.store.storedText();
    return true;
  }

  private readCopy(): (ImportCopy & { readonly text: string }) | undefined {
    try {
      const o: unknown = JSON.parse(this.kv.getItem(IMPORT_COPY_KEY) ?? "null");
      if (typeof o !== "object" || o === null) return undefined;
      const { on, before, text } = o as Record<string, unknown>;
      if (typeof on !== "string" || typeof text !== "string") return undefined;
      return before === "import" || before === "undo" ? { on, before, text } : undefined;
    } catch {
      return undefined;
    }
  }

  private putCopy(data: AppData, on: string, before: ImportCopy["before"]): boolean {
    try {
      this.kv.setItem(IMPORT_COPY_KEY, JSON.stringify({ on, before, text: exportData(data) }));
      return true;
    } catch {
      return false;
    }
  }

  /** The kept copy, when there is one to swap back to. */
  importCopy(): ImportCopy | undefined {
    const c = this.readCopy();
    return c === undefined ? undefined : { on: c.on, before: c.before };
  }

  /**
   * Replaces the garden with an imported one, after keeping a copy of `current`. False when there is
   * no room for both: then nothing changed. While saving is off, the import is on the page only.
   */
  importOver(current: AppData, imported: AppData, on: string): boolean {
    if (this.gate.readOnly) return true;
    const earlier = this.kv.getItem(IMPORT_COPY_KEY);
    if (!this.putCopy(current, on, "import")) return false;
    if (this.write(imported)) {
      this.failed = false;
      return true;
    }
    // Nothing was replaced, so the copy from an earlier import is still the one to offer.
    try {
      if (earlier === null) this.kv.removeItem?.(IMPORT_COPY_KEY);
      else this.kv.setItem(IMPORT_COPY_KEY, earlier);
    } catch {
      // the copy just made is the garden as it is: harmless to offer
    }
    return false;
  }

  /** Swaps the garden with the kept copy; undefined, with nothing changed, when that cannot be done. */
  swapImport(current: AppData, on: string): AppData | undefined {
    const copy = this.readCopy();
    if (copy === undefined || this.gate.readOnly) return undefined;
    const back = importData(copy.text, { keepInvalid: true });
    if (back.issues.some((i) => i.code === "import.notJson" || i.code === "import.notExport")) {
      return undefined;
    }
    if (!this.write(back.data)) return undefined;
    this.failed = false;
    this.putCopy(current, on, copy.before === "import" ? "undo" : "import");
    return back.data;
  }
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

/** Under the import form: the garden from before the last import, and the way back to it. */
export function importSwapHtml(copy: ImportCopy | undefined): string {
  if (copy === undefined) return "";
  const undo = copy.before === "import";
  return `<p>${esc(t(undo ? "importCopy.note" : "importCopy.undoneNote", { date: copy.on }))}</p>
    <p><button type="button" class="secondary" data-action="import-swap">${esc(t(undo ? "importCopy.undo" : "importCopy.redo"))}</button></p>`;
}
