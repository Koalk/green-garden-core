// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What the page tells the person after loading the browser copy: a file written by a newer version
 * (or one that could not be read) gets a banner with two choices, and plants that could not be read
 * get a one-line notice. `LoadGate` is the save guard behind the choices; it lives here, away from
 * `app.ts` (which needs a page), so it can be tested.
 */
import { t } from "@green-garden/i18n";
import {
  invalidPlants,
  type AppData,
  type BrowserStore,
  type LoadReport,
} from "@green-garden/storage";
import { esc } from "./text.ts";

/**
 * `newer` and `unreadable` ask what to do; their `NoCopy` forms when there was no room for a copy;
 * `left` after "Leave it"; `blocked` when the browser gives this page no storage.
 */
export type LoadBannerKind =
  "newer" | "unreadable" | "newerNoCopy" | "unreadableNoCopy" | "left" | "blocked";

export interface LoadBannerState {
  readonly banner: LoadBannerKind | undefined;
  readonly invalidCount: number;
  /** Where the old text was copied, for the banner text. */
  readonly backupKey?: string;
}

function bannerKind(
  report: LoadReport | undefined,
  gate: Pick<LoadGate, "blocked" | "bannerDismissed" | "readOnly"> | undefined,
): LoadBannerKind | undefined {
  if (gate?.blocked === true) return "blocked";
  if (gate?.bannerDismissed === true) return gate.readOnly ? "left" : undefined;
  const noCopy = report?.copyFailed === true;
  if (report?.newerVersion !== undefined) return noCopy ? "newerNoCopy" : "newer";
  if (report?.unreadable === true) return noCopy ? "unreadableNoCopy" : "unreadable";
  return undefined;
}

export function loadBannerState(
  report: LoadReport | undefined,
  data: AppData,
  gate?: LoadGate,
): LoadBannerState {
  const base = report?.backupKey === undefined ? {} : { backupKey: report.backupKey };
  return {
    banner: bannerKind(report, gate),
    invalidCount: invalidPlants(data).length,
    ...base,
  };
}

export function loadBannerHtml(state: LoadBannerState): string {
  const parts: string[] = [];
  const kind = state.banner;
  if (kind !== undefined) {
    const button = (action: string, label: string, first = false): string =>
      `<button type="button"${first ? "" : ' class="secondary"'} data-action="${action}">${esc(t(label))}</button>`;
    const noCopy = state.backupKey === undefined;
    const buttons =
      kind === "blocked"
        ? [button("export", "data.download")]
        : [
            ...(noCopy ? [button("load-download", "loadBanner.download", true)] : []),
            button(
              "load-overwrite",
              noCopy ? "loadBanner.overwriteNoCopy" : "loadBanner.overwrite",
              !noCopy,
            ),
            ...(kind === "left" ? [] : [button("load-leave", "loadBanner.leave")]),
          ];
    parts.push(
      `<section role="alert" id="load-banner" data-kind="${kind}" class="notice load-banner">` +
        `<p>${esc(t(`loadBanner.${kind}`, { copy: state.backupKey ?? "" }))}</p>` +
        `<p>${buttons.join(" ")}</p></section>`,
    );
  }
  if (state.invalidCount > 0) {
    parts.push(
      `<p role="status" class="notice load-invalid">${esc(t("loadBanner.invalid", { n: state.invalidCount }))}</p>`,
    );
  }
  return parts.join("");
}

/**
 * Wraps the store: while a newer or unreadable file is unanswered or left alone, or the browser gives
 * no storage at all, nothing is saved.
 */
export class LoadGate {
  private readonly store: BrowserStore;
  /** The browser refuses storage to this page. */
  readonly blocked: boolean;
  private held = false;
  /** The question was answered: "Leave it" keeps saving off, "overwrite" turns it on. */
  bannerDismissed = false;
  constructor(store: BrowserStore, blocked = false) {
    this.store = store;
    this.blocked = blocked;
  }
  load(): AppData {
    const data = this.store.load();
    this.bannerDismissed = false;
    const r = this.store.lastLoad;
    this.held = this.blocked || r?.newerVersion !== undefined || r?.unreadable === true;
    return data;
  }
  get readOnly(): boolean {
    return this.held;
  }
  get lastLoad(): LoadReport | undefined {
    return this.store.lastLoad;
  }
  /** The stored text as it is, for a download when no copy could be made. */
  storedText(): string | undefined {
    return this.store.storedText();
  }
  /** "Overwrite": a copy was made at load, or the person was told there is none. */
  overwrite(): void {
    this.store.confirmOverwrite();
    this.held = this.blocked;
    this.bannerDismissed = true;
  }
  /** "Leave it": read-only, nothing is written. */
  leave(): void {
    this.bannerDismissed = true;
  }
  save(data: AppData): void {
    if (this.held) return;
    this.store.save(data);
  }
}
