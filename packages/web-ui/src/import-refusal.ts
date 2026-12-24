// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What the page shows for a file it refuses to import: that nothing was imported, what to try, and a
 * closed box with why this file was refused.
 */
import type { ImportIssue } from "@green-garden/storage";
import { esc, t } from "./text.ts";

/** The issue that refused the whole file; undefined for a file that reads, warnings or not. */
export function refusalIssue(issues: readonly ImportIssue[]): ImportIssue | undefined {
  return issues.find((i) => i.code === "import.notJson" || i.code === "import.notExport");
}

/** `open` keeps the box as the person left it when the page is drawn again. */
export function importRefusalHtml(issue: ImportIssue, open: boolean): string {
  const detail =
    issue.code === "import.notJson"
      ? t("importRefused.notJson", issue.params)
      : t("importRefused.notExport", issue.params);
  return `<div id="import-refused" role="alert">
    <p class="err"><strong>${esc(t("importRefused.title"))}</strong></p>
    <p>${esc(t("importRefused.suggestion"))}</p>
    <details${open ? " open" : ""}><summary>${esc(t("importRefused.details"))}</summary>
    <p class="import-error">${esc(detail)}</p></details></div>`;
}
