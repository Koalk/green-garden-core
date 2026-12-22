// SPDX-License-Identifier: AGPL-3.0-only
// unit tests for the flowering-months fill. Synthetic pages and entries only; nothing here touches the network.
// check-no-network: fixture-urls
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  bloomSeasons,
  fillText,
  monthsOfSeasons,
  planEntry,
  stopOnBlock,
} from "./fill-flowering-lib.mjs";

const PAGE = "https://plants.ces.ncsu.edu/plants/planta-exempli/";
const page = (
  times,
  name = "Planta exempli",
) => `<html><head><title>${name} | Toolbox</title></head>
<body><h1><em>${name}</em></h1><dl>
  <dt>Flower Color:</dt>
     <dd><span class="detail_display_attribute">White</span></dd>
  ${times === null ? "" : `<dt>Flower Bloom Time:</dt>\n${times.map((t) => `<dd><span class="x">${t}</span></dd>`).join("\n\n")}`}
  <dt>Display/Harvest Time:</dt>
     <dd><span class="detail_display_attribute">Fall</span></dd>
</dl></body></html>`;
const ok = (body) => async () => ({ status: 200, body });
const never = async (url) => assert.fail(`no page should be opened: ${url}`);

const entryText = (care = "", url = PAGE) => `{
  "sources": [
    { "id": "author", "url": "" },
    { "id": "ncsu-planta-exempli", "url": "${url}" }
  ],
  "entries": [
    {
      "id": "planta-exempli",
      "taxon": { "scientificName": "Planta exempli" },
      "names": { "common": [], "synonyms": [] },
      "care": {
${care}        "engineMethod": "interval",
        "restSeasonFactor": { "value": null, "source": null, "confidence": "unknown" }
      },
      "provenance": {
        "notes": "Pages say \\"moist\\", 5 \u00b0C."
      }
    }
  ]
}
`;

test("bloom time: only its own values are read, not the neighbouring rows", () => {
  assert.deepEqual(bloomSeasons(page(["Spring", "Summer"])), ["spring", "summer"]);
  assert.deepEqual(bloomSeasons(page(["Winter"])), ["winter"]);
});

test("bloom time: a missing or empty row gives no seasons", () => {
  assert.deepEqual(bloomSeasons(page(null)), []);
  assert.deepEqual(bloomSeasons(page([])), []);
});

test("bloom time: an unknown word is refused, not guessed", () => {
  assert.throws(() => bloomSeasons(page(["Sometimes"])), /Sometimes/);
});

test("season rule: meteorological seasons, ascending, no repeats, across the new year", () => {
  assert.deepEqual(monthsOfSeasons(["spring"]), [3, 4, 5]);
  assert.deepEqual(monthsOfSeasons(["summer"]), [6, 7, 8]);
  assert.deepEqual(monthsOfSeasons(["fall"]), [9, 10, 11]);
  assert.deepEqual(monthsOfSeasons(["autumn"]), [9, 10, 11]);
  assert.deepEqual(monthsOfSeasons(["winter"]), [1, 2, 12]);
  assert.deepEqual(monthsOfSeasons(["winter", "spring", "winter"]), [1, 2, 3, 4, 5, 12]);
});

test("plan: a page with a bloom time fills the entry and says how the page names the plant", async () => {
  const plan = await planEntry(JSON.parse(entryText()), ok(page(["Summer", "Fall"])));
  assert.equal(plan.outcome, "filled");
  assert.deepEqual(plan.months, [6, 7, 8, 9, 10, 11]);
  assert.equal(plan.source, "ncsu-planta-exempli");
  assert.equal(plan.match, "species");
  const other = await planEntry(JSON.parse(entryText()), ok(page(["Summer"], "Planta aliena")));
  assert.equal(other.match, "genus");
});

test("plan: no cited page, no bloom time and fetch errors leave the entry alone", async () => {
  const noPage = JSON.parse(entryText("", "https://example.org/x"));
  assert.equal((await planEntry(noPage, never)).outcome, "no-page");
  const doc = JSON.parse(entryText());
  assert.equal((await planEntry(doc, ok(page(null)))).outcome, "no-bloom-time");
  const gone = async () => ({ status: 404, body: "" });
  assert.equal((await planEntry(doc, gone)).outcome, "fetch-error");
});

test("plan: an entry with months is not opened or overwritten", async () => {
  const care = `        "floweringMonths": { "value": [4], "source": "author", "confidence": "checked" },\n`;
  assert.equal((await planEntry(JSON.parse(entryText(care)), never)).outcome, "already-filled");
});

test("plan: an entry held back after review stays unknown and keeps its reason", async () => {
  const held = { "planta-exempli": "the page is about another plant" };
  const plan = await planEntry(JSON.parse(entryText()), ok(page(["Summer"])), held);
  assert.equal(plan.outcome, "held-back");
  assert.equal(plan.reason, "the page is about another plant");
  const none = await planEntry(JSON.parse(entryText()), ok(page(null)), held);
  assert.equal(none.outcome, "no-bloom-time");
});

test("held-back list: every id is a catalogue entry without months, with a reason", () => {
  const url = (p) => new URL(p, import.meta.url);
  const held = JSON.parse(readFileSync(url("./flowering-held-back.json"), "utf8"));
  assert.ok(Object.keys(held).length > 0);
  for (const [id, reason] of Object.entries(held)) {
    const doc = JSON.parse(readFileSync(url(`../catalogue-draft/${id}.json`), "utf8"));
    assert.equal(doc.entries[0].care.floweringMonths, undefined, id);
    assert.ok(reason.length > 10, id);
  }
});

test("fill: adds the value and a note, and changes nothing else", () => {
  const before = entryText();
  const after = fillText(before, {
    seasons: ["winter", "spring"],
    months: [1, 2, 3, 4, 5, 12],
    source: "ncsu-planta-exempli",
  });
  const want = JSON.parse(before);
  const e = want.entries[0];
  e.care = {
    floweringMonths: {
      value: [1, 2, 3, 4, 5, 12],
      source: "ncsu-planta-exempli",
      confidence: "from_knowledge_verify",
    },
    ...e.care,
  };
  e.provenance.notes +=
    " Flowering: NC State gives bloom time winter and spring, stored as months 1 to 5 and 12 by the season rule (README).";
  assert.deepEqual(JSON.parse(after), want);
  // every line of the original survives except the notes line
  const kept = new Set(after.split("\n"));
  assert.equal(before.split("\n").filter((l) => !kept.has(l)).length, 1);
  assert.throws(() => fillText(after, { seasons: ["spring"], months: [3, 4, 5], source: "x" }));
});

test("a refused request stops the run instead of being cached as an answer", async () => {
  const f = (status) => stopOnBlock(async () => ({ status }));
  await assert.rejects(f(403)("u"), { code: "BLOCKED" });
  await assert.rejects(f(503)("u"), { code: "BLOCKED" });
  assert.equal((await f(404)("u")).status, 404);
});
