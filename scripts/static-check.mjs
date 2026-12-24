// SPDX-License-Identifier: AGPL-3.0-only
// Browser check of the static preview with headless Chrome over the DevTools protocol. Not part of
// `pnpm check` (it serves the build over loopback HTTP); run by `mise run preview-check` and by the
// preview job in CI before it deploys. Builds the preview, serves it under a sub-path (like Pages
// does for a project site) and, at 390x844 and 1440x900, checks:
//   - no console errors, no uncaught exceptions, no failed requests;
//   - not one request to a /api/ route (the build holds no server address);
//   - the "Preview" label shows, the sample garden loads, the calendar download button is there;
//   - Settings has no weather form, and the Data tab has the export but no server, reminders or
//     Home Assistant block.
// Exit 1 on any failure. CHROME points at a browser when it is not found in the usual places.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectPage, findChrome, serveStatic } from "./browser-page.mjs";
import { buildStatic } from "./build-static.mjs";
import { startChrome } from "./chrome.mjs";

const chrome = findChrome();
const tmp = mkdtempSync(join(tmpdir(), "gg-static-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const out = buildStatic(tmp);
const server = await serveStatic(out);
const { base, requests } = server;

const chromeRun = await startChrome(chrome, { prefix: "gg-static-chrome-" }).catch((e) => {
  server.close();
  throw e;
});
const { wsUrl, stop: stopChrome } = chromeRun;
const page = await connectPage(wsUrl);
const { send, evalIn, problems } = page;
const panel = () => evalIn("document.getElementById('panel').innerHTML");

let failures = 0;
const check = (size, ok, what) => {
  if (ok) return;
  failures++;
  console.log(`FAIL ${size}: ${what}`);
};
/** Waits for the page to get there; a fail when it never does. */
const wait = async (size, expression, what) => {
  const loaded = "[...document.images].every((i) => i.complete)";
  check(size, await page.until(`(${expression}) && ${loaded}`, 30_000), what);
};
const open = async (size) => {
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: base });
  await wait(size, "document.querySelector('#panel') !== null", "the page does not load");
};
const go = async (size, tab) => {
  await evalIn(`location.hash = '${tab}'`);
  const shown = `document.querySelector('#panel[aria-labelledby=tab-${tab}]') !== null`;
  await wait(size, shown, `the ${tab} tab does not show`);
};

try {
  for (const [width, height, mobile] of [
    [390, 844, true],
    [1440, 900, false],
  ]) {
    const size = `${String(width)}x${String(height)}`;
    problems.length = 0;
    requests.length = 0;
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
    await open(size);
    await evalIn("localStorage.clear()");
    await open(size);
    check(size, /Preview/.test(await evalIn("document.body.innerText")), "no Preview label");
    await go(size, "plants");
    await evalIn("document.querySelector('[data-action=sample]').click()");
    await wait(size, "document.querySelector('article.card') !== null", "no sample garden");
    for (const tab of ["today", "planning", "plants"]) await go(size, tab);
    await go(size, "settings");
    check(size, !/data-form="weather"/.test(await panel()), "Settings shows the weather form");
    await go(size, "data");
    const data = await panel();
    check(size, /data-action="export"/.test(data), "Data tab has no export");
    check(
      size,
      !/data-form="server"|data-action="ha-areas"|data-form="reminders"/.test(data),
      "Data tab shows a server-only block",
    );
    await go(size, "today");
    check(
      size,
      await evalIn("document.querySelector('[data-action=ics]') !== null"),
      "no calendar download button on Today",
    );
    for (const p of problems) check(size, false, `console: ${p}`);
    for (const u of requests.filter((r) => r.includes("/api/"))) check(size, false, `request ${u}`);
  }
} finally {
  page.close();
  stopChrome();
  server.close();
}
console.log(
  failures === 0
    ? "static preview: all checks pass"
    : `static preview: ${String(failures)} failures`,
);
process.exit(failures === 0 ? 0 : 1);
