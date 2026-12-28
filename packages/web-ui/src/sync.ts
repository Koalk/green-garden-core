// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The small seam between the web UI and the optional server (D-27): which backend is chosen, what
 * the page says about it, and the Settings block; `server-link.ts` does the sending. The UI keeps rendering from its own copy of the
 * data and mirrors every change to the server when one is chosen; the browser copy stays as the cache.
 */
import type { AppData } from "@green-garden/storage";
import type { ServerLink } from "./server-link.ts";
import { esc, t, tHtml } from "./text.ts";

/** Shown as the address field's hint; a URL, not language. */
const EXAMPLE_URL = "http://192.168.1.20:8080";

export const SYNC_KEY = "green-garden-server";

export interface SyncConfig {
  readonly url: string;
  readonly token: string;
}

interface SyncKv {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadSyncConfig(kv: SyncKv): SyncConfig | undefined {
  try {
    const raw: unknown = JSON.parse(kv.getItem(SYNC_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return undefined;
    const o = raw as Record<string, unknown>;
    const url = o["url"];
    const token = o["token"];
    return typeof url === "string" && url !== "" && typeof token === "string" && token !== ""
      ? { url, token }
      : undefined;
  } catch {
    return undefined;
  }
}

export function saveSyncConfig(kv: SyncKv, config: SyncConfig | undefined): void {
  if (config === undefined) kv.removeItem(SYNC_KEY);
  else kv.setItem(SYNC_KEY, JSON.stringify(config));
}

/** What the header says about the server; empty when there is nothing to say. */
export function syncStateHtml(link: ServerLink | undefined, saveFailed: boolean): string {
  if (link === undefined) return "";
  if (link.question !== undefined) return questionHtml(link);
  if (link.problem === undefined) return "";
  // "Kept in this browser" would be wrong while the save here has failed too.
  const kept = link.waiting && !saveFailed ? ` ${esc(t("sync.waiting"))}` : "";
  return `<section role="status" id="sync-waiting" class="notice"><p>${esc(t(`sync.${link.problem}`))}${kept}</p>
    <p><button type="button" class="secondary" data-action="server-retry">${esc(t("sync.retry"))}</button></p></section>`;
}

/** Both sides changed. Stays until it is answered; nothing is replaced or sent before that. */
function questionHtml(link: ServerLink): string {
  const count = (d: AppData): { plants: number; rooms: number } => ({
    plants: d.plants.filter((p) => p.deleted !== true).length,
    rooms: d.rooms.filter((r) => r.deleted !== true).length,
  });
  const mine = link.mine();
  const theirs = link.question?.theirs;
  const line = (key: string, d: AppData | undefined): string =>
    d === undefined ? "" : `<li>${esc(t(key, count(d)))}</li>`;
  return `<section role="alert" id="sync-question" class="notice"><p>${esc(t("sync.question"))}</p>
    <ul>${line("sync.questionMine", mine)}${line("sync.questionTheirs", theirs)}</ul>
    <p>${esc(t("sync.questionKept"))}</p>
    <p><button type="button" data-action="sync-keep-mine">${esc(t("sync.keepMine"))}</button>
    <button type="button" data-action="sync-keep-theirs">${esc(t("sync.keepTheirs"))}</button></p></section>`;
}

/** The "Where your data lives" block of the Data tab. The token is never printed back. */
export function syncHtml(config: SyncConfig | undefined): string {
  if (config === undefined) {
    return `<h3>${esc(t("sync.heading"))}</h3><p>${esc(t("sync.localNote"))}</p>
    <form data-form="server">
    <label>${esc(t("sync.url"))} <input name="url" type="url" required autocomplete="off" placeholder="${EXAMPLE_URL}"></label>
    <label>${esc(t("sync.token"))} <input name="token" type="password" required autocomplete="off"></label>
    <button type="submit">${esc(t("sync.connect"))}</button></form>`;
  }
  return `<h3>${esc(t("sync.heading"))}</h3><p>${tHtml("sync.remoteNote", { url: config.url })}</p>
    <p><button data-action="server-pull">${esc(t("sync.pull"))}</button>
    <button data-action="server-off">${esc(t("sync.off"))}</button></p>`;
}
