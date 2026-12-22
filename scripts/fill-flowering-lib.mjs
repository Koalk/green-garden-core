// SPDX-License-Identifier: AGPL-3.0-only
// helpers for scripts/fill-flowering.mjs (no model, no dependency). The network call is always an argument,
// so tests never touch the network.
import { matchPage, pageHeads, textOf } from "./harvest-links-lib.mjs";

/** Season rule of packages/catalogue/README.md: meteorological seasons, northern hemisphere. */
const SEASON_MONTHS = {
  spring: [3, 4, 5],
  summer: [6, 7, 8],
  autumn: [9, 10, 11],
  fall: [9, 10, 11],
  winter: [12, 1, 2],
};

/** Seasons under "Flower Bloom Time" on a Plant Toolbox page, lower case; empty when the page gives none. */
export function bloomSeasons(html) {
  const out = new Set();
  const block = /<dt\b[^>]*>\s*Flower Bloom Time:?\s*<\/dt>([\s\S]*?)(?=<dt\b|<\/dl>)/gi;
  for (const [, values] of html.matchAll(block)) {
    for (const [, value] of values.matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) {
      const season = textOf(value);
      if (!season) continue;
      if (!Object.hasOwn(SEASON_MONTHS, season.toLowerCase()))
        throw new Error(`unknown bloom time: ${season}`);
      out.add(season.toLowerCase());
    }
  }
  return [...out];
}

/** Calendar months of the seasons, ascending, each once. */
export const monthsOfSeasons = (seasons) =>
  [...new Set(seasons.flatMap((s) => SEASON_MONTHS[s]))].sort((a, b) => a - b);

const isToolbox = (url) => /^https:\/\/plants\.ces\.ncsu\.edu\/plants\//.test(url);

/**
 * What to do with one catalogue document. `outcome` is `filled` (with seasons, months, source id, url and how the
 * page's heading names the plant: species, synonym, genus or none), `already-filled`, `no-page`,
 * `no-bloom-time`, `fetch-error` or `held-back` (there is a bloom time, but `heldBack` maps the entry's id to the
 * reason a reviewer left it unknown). When an entry cites several pages, the first with a bloom time counts.
 */
export async function planEntry(doc, get, heldBack = {}) {
  const entry = doc.entries[0];
  const id = entry.id;
  if (Array.isArray(entry.care.floweringMonths?.value)) return { id, outcome: "already-filled" };
  const pages = doc.sources.filter((s) => isToolbox(s.url));
  if (pages.length === 0) return { id, outcome: "no-page" };
  const plant = {
    scientificName: entry.taxon.scientificName,
    synonyms: entry.names.synonyms ?? [],
  };
  let error = null;
  for (const { id: source, url } of pages) {
    const res = await get(url);
    if (res.status !== 200) {
      error ??= { id, outcome: "fetch-error", url, status: res.status };
      continue;
    }
    const seasons = bloomSeasons(res.body);
    if (seasons.length === 0) continue;
    if (Object.hasOwn(heldBack, id))
      return { id, outcome: "held-back", seasons, url, reason: heldBack[id] };
    const match = matchPage(pageHeads(res.body), plant)?.match ?? "none";
    return { id, outcome: "filled", seasons, months: monthsOfSeasons(seasons), source, url, match };
  }
  return error ?? { id, outcome: "no-bloom-time", url: pages[0].url };
}

const list = (items) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** Ascending months as words: [1, 2, 3, 12] is "1 to 3 and 12". */
function monthRuns(months) {
  const runs = [];
  for (const m of months) {
    const last = runs.at(-1);
    if (last && last[1] === m - 1) last[1] = m;
    else runs.push([m, m]);
  }
  return list(runs.map(([a, b]) => (a === b ? `${a}` : `${a} to ${b}`)));
}

/** Replace `find`, which must occur exactly once. */
function replaceOnce(text, find, put) {
  const parts = text.split(find);
  if (parts.length !== 2) throw new Error(`expected once, found ${parts.length - 1}: ${find}`);
  return parts.join(put);
}

/** The catalogue file's text with the months and a provenance note added; every other line stays as it was. */
export function fillText(text, { seasons, months, source }) {
  const entry = JSON.parse(text).entries[0];
  if (entry.care.floweringMonths !== undefined)
    throw new Error(`${entry.id} already has floweringMonths`);
  const value = `      "care": {
        "floweringMonths": {
          "value": [${months.join(", ")}],
          "source": ${JSON.stringify(source)},
          "confidence": "from_knowledge_verify"
        },
`;
  const { notes } = entry.provenance;
  const said = seasons.map((s) => (s === "fall" ? "autumn" : s));
  const note = `Flowering: NC State gives bloom time ${list(said)}, stored as months ${monthRuns(months)} by the season rule (README).`;
  return replaceOnce(
    replaceOnce(text, '      "care": {\n', value),
    `"notes": ${JSON.stringify(notes)}`,
    `"notes": ${JSON.stringify(`${notes} ${note}`)}`,
  );
}

/** Wrap a network call so a refusal (403) or an overloaded server (5xx) stops the run and is never cached. */
export const stopOnBlock = (fetchImpl) => async (url, init) => {
  const res = await fetchImpl(url, init);
  if (res.status === 403 || res.status >= 500)
    throw Object.assign(new Error(`HTTP ${res.status} at ${url}`), { code: "BLOCKED", url });
  return res;
};
