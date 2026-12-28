// SPDX-License-Identifier: AGPL-3.0-only

/** Short marks that tell two stored gardens apart, for the server link and between tabs. */
import { exportData, importData, type AppData } from "@green-garden/storage";

/** The data as a reload would read it, so two copies differ only where someone changed something. */
export const asRead = (text: string): AppData => importData(text, { keepInvalid: true }).data;

/** 64 bits from two rolling sums. `crypto.subtle` is missing on a plain http page, which this often is. */
export function digest(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, "0");
  return `${String(text.length)}-${hex(a)}${hex(b)}`;
}

/**
 * The same for two gardens a person would call the same. Left out are the pinned waterings, which the
 * page works out again at every start, and whose device this is.
 */
export function fingerprint(garden: AppData): string {
  const doc = JSON.parse(exportData(asRead(exportData(garden)))) as Record<string, unknown>;
  delete doc["pins"];
  delete doc["sync"];
  return digest(JSON.stringify(doc));
}
