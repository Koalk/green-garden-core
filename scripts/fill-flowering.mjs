// SPDX-License-Identifier: AGPL-3.0-only
// Fills care.floweringMonths in catalogue-draft/*.json from the "Flower Bloom Time" of the NC State Plant Toolbox
// page each entry already cites (no model). Seasons become months by the season rule in
// packages/catalogue/README.md. Entries with months, without such a page or without a bloom time are left alone.
// One request every 3 seconds or slower, pages cached outside git, stop at the first HTTP 429 or refusal; a rerun
// continues from the cache. Without --write it only reports.
//
//   node scripts/fill-flowering.mjs [--write] [--delay 3000] [--max 200] [--cache <folder>]
//
// scripts/flowering-held-back.json lists entries left unknown after review (id: reason), such as plants that
// rarely flower indoors. Review the entries a run adds, then run scripts/gen-pilot-fixture.mjs.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fillText, planEntry, stopOnBlock } from "./fill-flowering-lib.mjs";
import { makeFetcher } from "./harvest-links-lib.mjs";
import { root } from "./lib.mjs";

const { values: a } = parseArgs({
  options: {
    write: { type: "boolean", default: false },
    delay: { type: "string", default: "3000" },
    max: { type: "string", default: "200" },
    cache: { type: "string", default: join(root, "..", ".cache", "flowering") },
  },
});
const heldBack = JSON.parse(
  readFileSync(join(root, "scripts", "flowering-held-back.json"), "utf8"),
);
const fetcher = makeFetcher({
  fetchImpl: stopOnBlock(fetch),
  delayMs: Math.max(3000, Number(a.delay) || 3000),
  cacheDir: a.cache,
  userAgent: "Mozilla/5.0 (compatible; polite-fetch/1.0)",
  max: Number(a.max),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

const dir = join(root, "catalogue-draft");
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort();

const counts = {};
let read = 0;
try {
  for (const f of files) {
    const path = join(dir, f);
    const text = readFileSync(path, "utf8");
    const plan = await planEntry(JSON.parse(text), fetcher.get, heldBack);
    if (plan.outcome === "filled" && a.write) writeFileSync(path, fillText(text, plan));
    counts[plan.outcome] = (counts[plan.outcome] ?? 0) + 1;
    read++;
    console.log(
      [
        plan.id,
        plan.outcome,
        plan.match,
        plan.seasons?.join("+"),
        plan.status,
        plan.url,
        plan.reason,
      ]
        .map((v) => v ?? "")
        .join("\t"),
    );
  }
} catch (err) {
  if (!["HTTP429", "BLOCKED", "MAX"].includes(err.code)) throw err;
  console.error(`STOPPED: ${err.message}. Rerun later to continue from the cache.`);
  process.exitCode = 1;
}
console.log(
  `${read} of ${files.length} entries, ${fetcher.used} requests: ${JSON.stringify(counts)}`,
);
