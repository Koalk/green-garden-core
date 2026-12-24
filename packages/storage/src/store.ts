// SPDX-License-Identifier: AGPL-3.0-only

import { VERSION, exportData, importData, type ImportIssue } from "./exchange.ts";
import { emptyData, type AppData } from "./model.ts";

/** Everything the app needs from persistence. A server-backed implementation can come later. */
export interface Store {
  load(): AppData;
  save(data: AppData): void;
}

/** The subset of the browser's `Storage` that is used, so tests need no DOM. */
export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
  /** With `key`, lets the store find a copy it already made. */
  readonly length?: number;
  key?(index: number): string | null;
}

export class MemoryStore implements Store {
  private data: AppData;
  constructor(initial: AppData = emptyData()) {
    this.data = initial;
  }
  load(): AppData {
    return this.data;
  }
  save(data: AppData): void {
    this.data = data;
  }
}

/** What the last `load` found, for the UI to tell the user. */
export interface LoadReport {
  readonly issues: readonly ImportIssue[];
  /** Where the old text was copied because it could not be read or is newer than this build. */
  readonly backupKey?: string;
  /** The stored file's version when it is higher than this build's. */
  readonly newerVersion?: number;
  /** The stored text could not be read at all; the data returned is empty. */
  readonly unreadable?: true;
  /** A copy was needed and could not be made (no room): the stored text is the only one. */
  readonly copyFailed?: true;
}

/** Compact UTC stamp for a backup key: 20261110T093015Z. */
function stamp(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/[.][0-9]+/, "");
}

/**
 * Browser-local store: one JSON document under one key, in the X5 format.
 *
 * Loading a store is not importing a file: plants that fail validation are kept and marked, and
 * on a fatal problem (unparseable text, a version higher than this build's) the old text is copied to
 * `<key>.backup-<timestamp>`, if there is room, and is not overwritten until `confirmOverwrite()` is
 * called. A newer file is read; unparseable text, or a garden whose plants, rooms or spaces are not a
 * list, gives empty data. A load does not throw for that: `lastLoad` says it. A failed save throws.
 */
export class BrowserStore implements Store {
  private readonly kv: KeyValue;
  private readonly key: string;
  private readonly now: () => Date;
  private locked = false;
  /** The stored text as this store last read or wrote it. */
  private lastText: string | null = null;
  /** Set by every `load`. */
  lastLoad?: LoadReport;
  constructor(kv: KeyValue, key = "green-garden", now: () => Date = () => new Date()) {
    this.kv = kv;
    this.key = key;
    this.now = now;
  }
  load(): AppData {
    const text = this.kv.getItem(this.key);
    this.lastText = text;
    this.locked = false;
    if (text === null) {
      this.lastLoad = { issues: [] };
      return emptyData();
    }
    const res = importData(text, { keepInvalid: true });
    const unreadable = res.issues.some(
      (i) => i.code === "import.notJson" || i.code === "import.notExport",
    );
    const newer = res.version !== undefined && res.version > VERSION ? res.version : undefined;
    let backupKey: string | undefined;
    let copyFailed = false;
    if (unreadable || newer !== undefined) {
      backupKey = this.copyOf(text);
      copyFailed = backupKey === undefined;
      this.locked = true;
    }
    this.lastLoad = {
      issues: res.issues,
      ...(backupKey === undefined ? {} : { backupKey }),
      ...(newer === undefined ? {} : { newerVersion: newer }),
      ...(unreadable ? { unreadable: true as const } : {}),
      ...(copyFailed ? { copyFailed: true as const } : {}),
    };
    return res.data;
  }
  /** The key of a copy of `text`, an earlier one if there is one; undefined when there is no room. */
  private copyOf(text: string): string | undefined {
    const prefix = `${this.key}.backup-`;
    for (let i = 0; i < (this.kv.length ?? 0); i++) {
      const k = this.kv.key?.(i) ?? "";
      if (k.startsWith(prefix) && this.kv.getItem(k) === text) return k;
    }
    const backupKey = `${prefix}${stamp(this.now())}`;
    try {
      this.kv.setItem(backupKey, text);
    } catch {
      return undefined;
    }
    return backupKey;
  }
  /** The stored text as last read or written here. */
  storedText(): string | undefined {
    return this.lastText ?? undefined;
  }
  /**
   * Whether something else (another tab) saved since this store last read or wrote. Emptied storage
   * does not count: there is no newer garden to take over.
   */
  changedElsewhere(): boolean {
    let text: string | null;
    try {
      text = this.kv.getItem(this.key);
    } catch {
      return false; // storage was taken away: the save that follows fails and says so
    }
    return text !== null && text !== this.lastText;
  }
  /** Allows saving over a file that was held back (the user was asked, and told if there is no copy). */
  confirmOverwrite(): void {
    this.locked = false;
  }
  save(data: AppData): void {
    if (this.locked) {
      throw new Error(
        "the stored data is newer or could not be read; confirm before overwriting it",
      );
    }
    const text = exportData(data);
    this.kv.setItem(this.key, text);
    this.lastText = text;
  }
}
