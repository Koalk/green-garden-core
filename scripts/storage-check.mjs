// SPDX-License-Identifier: AGPL-3.0-only
// Browser check that the web page never loses an edit in silence, with headless Chrome over the
// DevTools protocol. Needs Chrome, so it is not part of `pnpm check`; CI runs it as its own step and
// `mise run storage-check` runs it here. Against the static build it checks:
//   - two tabs that each add a room keep both, and both tabs show them;
//   - a form filled in before the other tab saved adds to that save instead of replacing it;
//   - with full storage a message stays, the stored garden is unchanged, and Retry saves later;
//   - blocked storage, and a damaged garden too large to copy, show a message and not "Loading...";
//   - the last three imports can be undone one by one, also after a reload, and brought back;
//   - an import with no room for a copy of the garden changes nothing and says so;
//   - "Leave it" on a damaged garden leaves the text as it is, whatever is edited afterwards.
// Exit 1 on any failure. CHROME points at a browser when it is not found in the usual places.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connectPage, findChrome, openTab, serveStatic } from "./browser-page.mjs";
import { buildStatic } from "./build-static.mjs";
import { startChrome } from "./chrome.mjs";

const KEY = "green-garden";
/**
 * A blank page on the same address: storage can be prepared there with no app running. It names an
 * empty icon, or Chrome asks for /favicon.ico and logs the 404 as a console error.
 */
const PLAIN = "blank.html";
const started = Date.now();
const chrome = findChrome();
const tmp = mkdtempSync(join(tmpdir(), "gg-storage-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const out = buildStatic(tmp);
writeFileSync(join(out, PLAIN), '<!doctype html><link rel="icon" href="data:,">');
const server = await serveStatic(out);
const run = await startChrome(chrome, { prefix: "gg-storage-chrome-" }).catch((e) => {
  server.close();
  throw e;
});
const a = await connectPage(run.wsUrl);
const b = await openTab(run.wsUrl);

let failures = 0;
let passed = 0;
const check = (ok, what) => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL ${what}`);
  }
};

const js = JSON.stringify;
const READY = "document.querySelector('#panel') !== null";
const stored = (p) => p.evalIn(`localStorage.getItem(${js(KEY)})`);
const garden = async (p) => JSON.parse(await stored(p));
const names = (list) => list.map((x) => x.name).sort();
const shows = (p, text) => p.until(`document.body.innerText.includes(${js(text)})`, 2000);
const click = (p, selector) => p.evalIn(`document.querySelector(${js(selector)}).click()`);
const has = (p, selector) => p.until(`document.querySelector(${js(selector)}) !== null`, 2000);

/** Opens the app on a tab, on whatever is in storage. */
async function open(p, hash = "plants") {
  await p.send("Page.navigate", { url: "about:blank" });
  await p.send("Page.navigate", { url: `${server.base}#${hash}` });
  return p.until(READY);
}
/** Puts the browser's storage in a known state, with no app page open to react to it. */
async function seed(p, entries) {
  for (const page of [a, b]) await page.send("Page.navigate", { url: "about:blank" });
  await p.send("Page.navigate", { url: server.base + PLAIN });
  await p.until(`location.pathname.endsWith("${PLAIN}") && document.readyState === "complete"`);
  await p.evalIn(
    `localStorage.clear(); for (const [k, v] of Object.entries(${js(entries)})) localStorage.setItem(k, v)`,
  );
}
const typeRoom = (p, name) =>
  p.evalIn(`document.querySelector("input[name=roomName]").value = ${js(name)}`);
const addRoom = async (p, name) => {
  await typeRoom(p, name);
  await click(p, "form[data-form=room] button");
};
const goTo = async (p, hash) => {
  await p.evalIn(`location.hash = ${js(hash)}`);
  await sleep(100);
};
/** Takes all the room that is left in the browser's storage. */
const fillStorage = (p) =>
  p.evalIn(`(() => {
    let filler = "";
    for (let size = 1 << 20; size >= 1; size = Math.floor(size / 2)) {
      for (;;) {
        try { localStorage.setItem("filler", filler + "x".repeat(size)); filler += "x".repeat(size); }
        catch { break; }
      }
    }
  })()`);
const gardenText = (n) =>
  JSON.stringify({
    format: "green-garden-export",
    version: 11,
    spaces: [{ id: "space1", name: "Home", awayDates: [] }],
    plants: Array.from({ length: n }, (_, i) => ({
      id: `p${i + 1}`,
      spaceId: "space1",
      name: `Plant ${i + 1} of ${n}`,
      style: "let_top_dry",
      intervalDays: 7,
    })),
    rooms: [],
    settings: { hemisphere: "north", horizonDays: 28, prefs: { preLeaveWatering: true } },
  });

async function twoTabs() {
  await seed(a, {});
  await open(a);
  await open(b);
  await addRoom(a, "Alpha");
  await sleep(200);
  await addRoom(b, "Beta");
  check(js(names((await garden(a)).rooms)) === js(["Alpha", "Beta"]), "two tabs: a room is lost");
  check((await shows(b, "Alpha")) && (await shows(b, "Beta")), "two tabs: tab 2 misses a room");
  await goTo(a, "today");
  await goTo(a, "plants");
  check((await shows(a, "Alpha")) && (await shows(a, "Beta")), "two tabs: tab 1 misses a room");

  // Tab 2 is half way through a form when tab 1 saves: what was typed stays, and both rooms are kept.
  await typeRoom(b, "Delta");
  await addRoom(a, "Gamma");
  await sleep(200);
  const typed = await b.evalIn(`document.querySelector("input[name=roomName]").value`);
  check(typed === "Delta", "two tabs: the other tab's save wiped a half-filled form");
  await click(b, "form[data-form=room] button");
  const rooms = (await garden(a)).rooms;
  check(
    js(names(rooms)) === js(["Alpha", "Beta", "Delta", "Gamma"]),
    `two tabs: rooms after a half-filled form are ${js(names(rooms))}`,
  );
  check(new Set(rooms.map((r) => r.id)).size === 4, "two tabs: two rooms share an ID");
}

async function fullStorage() {
  await seed(a, { [KEY]: gardenText(3) });
  await open(a);
  await addRoom(a, "Before");
  const before = await stored(a);
  await fillStorage(a);
  await addRoom(a, "Squeezed in");
  check(await has(a, "#save-failed"), "full storage: no message");
  await sleep(2500);
  check(await has(a, "#save-failed"), "full storage: the message went away by itself");
  check(await has(a, "#save-failed [data-action=export]"), "full storage: no Download");
  check((await stored(a)) === before, "full storage: the stored garden changed");
  if (!(await has(a, "[data-action=save-retry]"))) {
    check(false, "full storage: no Retry");
    return;
  }
  await click(a, "[data-action=save-retry]");
  check(await has(a, "#save-failed"), "full storage: Retry without room hid the message");
  await a.evalIn(`localStorage.removeItem("filler")`);
  await click(a, "[data-action=save-retry]");
  check(
    js(names((await garden(a)).rooms)) === js(["Before", "Squeezed in"]),
    "full storage: Retry did not save",
  );
  check(
    await a.evalIn(`document.querySelector("#save-failed") === null`),
    "full storage: the message stays after a good save",
  );
}

async function startUp() {
  await seed(a, {});
  const { identifier } = await a.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `Object.defineProperty(window, "localStorage", {
      get() { throw new DOMException("Access is denied for this document.", "SecurityError"); },
    })`,
  });
  check(await open(a), "blocked storage: the page stays on Loading...");
  check(await has(a, "#load-banner[data-kind=blocked]"), "blocked storage: no message");
  await a.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });

  await seed(a, {});
  // About 2.7 million characters: it fits once and not twice.
  await a.evalIn(`localStorage.setItem(${js(KEY)}, "{damaged " + "x".repeat(2_700_000))`);
  check(await open(a), "large damaged garden: the page stays on Loading...");
  check(
    await has(a, "#load-banner[data-kind=unreadableNoCopy]"),
    "large damaged garden: no message",
  );
  if (await a.evalIn(READY)) await addRoom(a, "Kitchen");
  check(
    await a.evalIn(`localStorage.getItem(${js(KEY)}) === "{damaged " + "x".repeat(2_700_000)`),
    "large damaged garden: the text changed",
  );
}

const importFile = (p, text) =>
  p.evalIn(`(() => {
    const files = new DataTransfer();
    files.items.add(new File([${js(text)}], "garden.json", { type: "application/json" }));
    const form = document.querySelector("form[data-form=import]");
    form.querySelector("input[type=file]").files = files.files;
    form.querySelector("button").click();
  })()`);

async function importUndo() {
  await seed(a, { [KEY]: gardenText(10) });
  await open(a, "data");
  const count = async () => (await garden(a)).plants.length;
  for (const n of [2, 3, 4]) {
    await importFile(a, gardenText(n));
    await a.until(`JSON.parse(localStorage.getItem(${js(KEY)})).plants.length === ${n}`);
    check((await count()) === n, `import: the file with ${n} plants did not come in`);
  }
  for (const n of [3, 2, 10]) {
    await open(a, "data");
    if (!(await has(a, "[data-action=import-undo]"))) {
      check(false, `import: no Undo after a reload, to go back to ${n} plants`);
      return;
    }
    await click(a, "[data-action=import-undo]");
    check((await count()) === n, `import: Undo did not bring the ${n} plants back`);
  }
  check(!(await has(a, "[data-action=import-undo]")), "import: Undo offered with nothing left");
  await goTo(a, "plants");
  check(await shows(a, "Plant 10 of 10"), "import: the page does not show the garden again");
  await goTo(a, "data");
  await click(a, "[data-action=import-redo]");
  check((await count()) === 2, "import: the undo cannot be undone");

  await fillStorage(a);
  // Compared in the page: a reply with all of a full storage can drop the DevTools connection.
  await a.evalIn("void (window.storageBefore = JSON.stringify(localStorage))");
  await importFile(a, gardenText(5));
  check(await shows(a, "Nothing imported"), "import: no message when there is no room");
  await click(a, "[data-action=import-undo]");
  check(await shows(a, "Nothing changed"), "import: no message when Undo has no room");
  check(
    await a.evalIn("JSON.stringify(localStorage) === window.storageBefore"),
    "import: something changed although there was no room",
  );
}

async function leaveIt() {
  const damaged = `{"format":"green-garden-export","plants":[{"name":"Fern"`;
  await seed(a, { [KEY]: damaged });
  await open(a);
  await click(a, "[data-action=load-leave]");
  await addRoom(a, "Kitchen");
  check((await stored(a)) === damaged, "leave it: the damaged text changed");
  check(await has(a, "#load-banner[data-kind=left]"), "leave it: nothing says saving is off");
  for (let i = 0; i < 2; i++) await open(a);
  const copies = await a.evalIn(
    `Object.keys(localStorage).filter((k) => k.startsWith(${js(`${KEY}.backup-`)})).length`,
  );
  check(copies === 1, `leave it: ${copies} copies of the same text after three starts`);
}

try {
  for (const part of [twoTabs, fullStorage, startUp, importUndo, leaveIt]) {
    try {
      await part();
    } catch (e) {
      check(false, `${part.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const page of [a, b]) {
      for (const p of page.problems.splice(0)) check(false, `${part.name}: console: ${p}`);
    }
  }
} finally {
  a.close();
  b.close();
  run.stop();
  server.close();
}
const seconds = ((Date.now() - started) / 1000).toFixed(1);
console.log(
  failures === 0
    ? `storage check: all ${String(passed)} checks pass (${seconds} s)`
    : `storage check: ${String(failures)} failures, ${String(passed)} passes (${seconds} s)`,
);
process.exit(failures === 0 ? 0 : 1);
