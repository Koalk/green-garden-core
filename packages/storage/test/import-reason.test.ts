// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jsonErrorPosition } from "../src/exchange.ts";
import { VERSION, emptyData, exportData, importData } from "../src/index.ts";

const FORMAT = "green-garden-export";

/** The one issue of a refused file. */
function refused(text: string): { code: string; params: Record<string, string | number> } {
  const r = importData(text);
  assert.equal(r.issues.length, 1);
  assert.equal(r.warnings.length, 1);
  assert.deepEqual(r.data, emptyData());
  const issue = r.issues[0];
  assert.ok(issue !== undefined);
  return { code: issue.code, params: { ...issue.params } };
}

/** What this engine says about a text, so no test depends on one engine's wording. */
function parserMessage(text: string): string {
  try {
    JSON.parse(text);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("the text parses");
}

const garden = (change: Record<string, unknown>): string =>
  JSON.stringify({ format: FORMAT, version: VERSION, plants: [], rooms: [], ...change });

describe("why a file is refused", () => {
  for (const [what, text] of [
    ["a truncated file", exportData(emptyData()).slice(0, 60)],
    ["text that is not JSON", "Fern, water on Mondays"],
  ] as const) {
    it(`${what}: the parser's own message`, () => {
      const { code, params } = refused(text);
      assert.equal(code, "import.notJson");
      assert.equal(params["message"], parserMessage(text));
      assert.ok(params["problem"] === "at" || params["problem"] === "plain");
    });
  }

  for (const text of ["", " \n\t "]) {
    it(`an empty file (${JSON.stringify(text)}) says it is empty`, () => {
      const { code, params } = refused(text);
      assert.equal(code, "import.notJson");
      assert.equal(params["problem"], "empty");
    });
  }

  it("the English warning, which may be logged, does not quote the file", () => {
    assert.deepEqual(importData("secretword").warnings, ["not valid JSON, nothing imported"]);
    assert.ok(!importData('{"format":"secretword"}').warnings.join().includes("secretword"));
  });

  for (const [text, kind] of [
    ["[1,2]", "list"],
    ["null", "null"],
    ['"Fern"', "text"],
    ["3", "number"],
    ["true", "boolean"],
  ] as const) {
    it(`JSON that is ${kind}, not an object`, () => {
      assert.deepEqual(refused(text), {
        code: "import.notExport",
        params: { format: FORMAT, problem: "notObject", kind },
      });
    });
  }

  it("an object without a format", () => {
    assert.deepEqual(refused('{"name":"package"}'), {
      code: "import.notExport",
      params: { format: FORMAT, problem: "noFormat" },
    });
  });

  it("another format is named, and cut when it is long", () => {
    assert.deepEqual(refused('{"format":"other"}'), {
      code: "import.notExport",
      params: { format: FORMAT, problem: "otherFormat", found: '"other"' },
    });
    const long = refused(JSON.stringify({ format: "x".repeat(500) })).params["found"];
    assert.ok(typeof long === "string" && long.length <= 81 && long.endsWith("…"));
  });

  for (const part of ["plants", "rooms", "spaces"] as const) {
    for (const [value, kind] of [
      ["Fern", "text"],
      [null, "null"],
    ] as const) {
      it(`${part} as ${kind}`, () => {
        assert.deepEqual(refused(garden({ [part]: value })), {
          code: "import.notExport",
          params: { format: FORMAT, problem: "part", part, kind },
        });
      });
    }
  }
});

describe("line and column of a parser message", () => {
  const text = '{\n  "a": 1,\n  oops\n}';
  const at = text.indexOf("oops");

  it("are worked out from a position", () => {
    for (const message of [
      `Unexpected token in JSON at position ${String(at)}`,
      `Expected property name in JSON at position ${String(at)} (line 3 column 3)`,
    ]) {
      assert.deepEqual(jsonErrorPosition(message, text), { line: 3, column: 3 });
    }
  });

  it("are taken from a message that gives them", () => {
    assert.deepEqual(
      jsonErrorPosition(
        "JSON.parse: unexpected character at line 3 column 3 of the JSON data",
        text,
      ),
      { line: 3, column: 3 },
    );
  });

  it("are the end of the text when it ends too soon", () => {
    assert.deepEqual(jsonErrorPosition("Unexpected end of JSON input", "[1,\n2,"), {
      line: 2,
      column: 3,
    });
  });

  it("are left out when unknown, also when the quoted file looks like a position", () => {
    for (const message of [
      "Unexpected token 'o', \"oops\" is not valid JSON",
      "Unexpected token 'a', \"at position 4\" is not valid JSON",
      "Unexpected token in JSON at position 9999",
    ]) {
      assert.equal(jsonErrorPosition(message, text), undefined);
    }
  });
});
