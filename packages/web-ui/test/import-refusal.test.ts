// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTranslator, t } from "@green-garden/i18n";
import { emptyData, exportData, importData } from "@green-garden/storage";
import { esc, importRefusalHtml, refusalIssue } from "../src/index.ts";

const issuesOf = (text: string) => importData(text, { keepInvalid: true }).issues;

const FILES: Readonly<Record<string, string>> = {
  truncated: exportData(emptyData()).slice(0, 40),
  empty: "",
  "not JSON": "Fern, water on Mondays",
  "other JSON": '{"name":"x"}',
  "another format": '{"format":"other"}',
  "a list": "[]",
  "plants as text": '{"format":"green-garden-export","plants":"Fern"}',
  "rooms as null": '{"format":"green-garden-export","rooms":null}',
};

describe("a refused import", () => {
  for (const [what, text] of Object.entries(FILES)) {
    it(`${what}: message, suggestion and a closed box`, () => {
      const issue = refusalIssue(issuesOf(text));
      assert.ok(issue !== undefined);
      const html = importRefusalHtml(issue, false);
      assert.ok(html.includes(esc(t("importRefused.title"))));
      assert.ok(html.includes(esc(t("importRefused.suggestion"))));
      assert.match(html, /<details><summary>/);
      assert.ok(html.includes(esc(t("importRefused.details"))));
    });
  }

  it("the box stays open when it was opened", () => {
    const issue = refusalIssue(issuesOf("[]"));
    assert.ok(issue !== undefined);
    assert.match(importRefusalHtml(issue, true), /<details open><summary>/);
  });

  it("each file gets its own detail, in every locale, with nothing left unfilled", () => {
    for (const locale of ["en-GB", "es", "it"]) {
      const tr = createTranslator(locale);
      const details = Object.values(FILES).map((text) => {
        const issue = refusalIssue(issuesOf(text));
        assert.ok(issue !== undefined);
        const key =
          issue.code === "import.notJson" ? "importRefused.notJson" : "importRefused.notExport";
        const detail = tr(key, issue.params);
        assert.ok(!detail.startsWith("importRefused."), `${locale}: ${key} is missing`);
        assert.doesNotMatch(detail, /\{(problem|message|line|column|kind|part|format|found)\b/);
        return detail;
      });
      assert.equal(new Set(details).size, details.length, locale);
    }
  });

  it("markup in the file is shown as text", () => {
    for (const text of ['<img src=x onerror="a()">', '{"format":"<img src=x>"}']) {
      const issue = refusalIssue(issuesOf(text));
      assert.ok(issue !== undefined);
      assert.doesNotMatch(importRefusalHtml(issue, true), /<img/);
    }
  });

  it("a file that reads, warnings or not, is not refused", () => {
    assert.equal(refusalIssue(issuesOf(exportData(emptyData()))), undefined);
    assert.equal(
      refusalIssue(issuesOf('{"format":"green-garden-export","version":99,"pins":[{}]}')),
      undefined,
    );
  });
});
