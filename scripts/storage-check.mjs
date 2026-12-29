// SPDX-License-Identifier: AGPL-3.0-only
// Browser check that the web page never loses an edit in silence, with headless Chrome over the
// DevTools protocol. Needs Chrome, so it is not part of `pnpm check`; CI runs it as its own step and
// `mise run storage-check` runs it here. Against the static build it checks:
//   - two tabs that each add a room keep both, and both tabs show them;
//   - two tabs that add a room at the same moment, over and over, keep every room, also when one of
//     them has a form half filled;
//   - a form filled in before the other tab saved adds to that save instead of replacing it;
//   - with full storage a message stays, the stored garden is unchanged, and Retry saves later;
//   - Undo after moving a plant keeps a watering logged since the move;
//   - blocked storage, and a damaged garden too large to copy, show a message and not "Loading...";
//   - the last three imports can be undone one by one, also after a reload, and brought back;
//   - an import with no room for a copy of the garden changes nothing and says so;
//   - a refused file changes nothing and shows its error in a closed box, which wraps and opens;
//   - "Leave it" on a damaged garden leaves the text as it is, whatever is edited afterwards;
//   - a damaged garden with no copy is only replaced after a second yes;
//   - "Saved" is not shown when saving failed;
//   - a tab that has not redrawn yet keeps sample plants away from plants another tab added, does
//     not bring back a plant or room removed there when it is answered about, and says it is gone.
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
/** Whether the message line says this now. */
const says = (p, text) =>
  p.evalIn(
    `[...document.querySelectorAll("p[role=status]")].some((e) => e.textContent.includes(${js(text)}))`,
  );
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

/** The rooms a tab finds in storage, once they are these: a save of the other tab gets there a moment later. */
async function roomsOnce(p, want) {
  await p.until(
    `JSON.stringify(JSON.parse(localStorage.getItem(${js(KEY)})).rooms.map((r) => r.name).sort()) === ${js(js(want))}`,
    2000,
  );
  return (await garden(p)).rooms;
}

async function twoTabs() {
  await seed(a, {});
  await open(a);
  await open(b);
  await addRoom(a, "Alpha");
  await sleep(200);
  await addRoom(b, "Beta");
  const both = ["Alpha", "Beta"];
  check(js(names(await roomsOnce(a, both))) === js(both), "two tabs: a room is lost");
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
  const all = ["Alpha", "Beta", "Delta", "Gamma"];
  const rooms = await roomsOnce(a, all);
  check(
    js(names(rooms)) === js(all),
    `two tabs: rooms after a half-filled form are ${js(names(rooms))}`,
  );
  check(new Set(rooms.map((r) => r.id)).size === 4, "two tabs: two rooms share an ID");
}

/**
 * Chrome shows a tab the other's saves a moment late, so saves at the same moment do not see each
 * other. Waiting in the page and not with a timer: Chrome slows the timers of a tab in the background.
 */
async function sameMoment() {
  const ROUNDS = 40;
  await seed(a, {});
  await open(a);
  await open(b);
  const want = [];
  let overlaps = 0;
  const round = async (n) => {
    const at = Date.now() + 15;
    const add = (p, name) =>
      p.evalIn(`(() => {
        document.querySelector("input[name=roomName]").value = ${js(name)};
        while (Date.now() < ${at});
        const from = performance.timeOrigin + performance.now();
        document.querySelector("form[data-form=room] button").click();
        return [from, performance.timeOrigin + performance.now()];
      })()`);
    const [x, y] = await Promise.all([add(a, `A${n}`), add(b, `B${n}`)]);
    want.push(`A${n}`, `B${n}`);
    if (x[0] < y[1] && y[0] < x[1]) overlaps++;
  };
  const kept = async (what) => {
    const all = [...want].sort();
    const rooms = js(names(await roomsOnce(a, all)));
    check(rooms === js(all), `${what}: stored are ${rooms}`);
  };
  for (let n = 10; n < 10 + ROUNDS; n++) {
    await round(n);
    await sleep(40);
  }
  await kept("same moment");
  check(overlaps > ROUNDS / 2, `same moment: only ${overlaps} of ${ROUNDS} rounds overlapped`);
  for (const p of [a, b]) {
    const missing = await p.evalIn(
      `${js(want)}.filter((n) => !document.body.innerText.includes(n))`,
    );
    check(missing.length === 0, `same moment: a tab does not show ${js(missing)}`);
  }
  // Both are typing the next room when the saves meet: the pages wait, the storage must not.
  await a.evalIn(`document.addEventListener("submit", () => setTimeout(() => {
    document.querySelector("input[name=roomName]").value = "Half typed"; }), true)`);
  for (let n = 60; n < 70; n++) {
    await round(n);
    await sleep(40);
    await kept(`same moment, form half filled, round ${n}`);
  }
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
  check(!(await says(a, "Saved.")), "full storage: says Saved although saving failed");
  await a.evalIn(`localStorage.removeItem("filler")`);
  await click(a, "[data-action=save-retry]");
  check(
    js(names((await garden(a)).rooms)) === js(["Before", "Squeezed in"]),
    "full storage: Retry did not save",
  );
  check(await says(a, "Saved."), "full storage: a Retry that worked does not say Saved");
  check(
    await a.evalIn(`document.querySelector("#save-failed") === null`),
    "full storage: the message stays after a good save",
  );
}

async function moveUndo() {
  await seed(a, { [KEY]: gardenText(1) });
  await open(a);
  const plant = async () => (await garden(a)).plants[0];
  await click(a, '[data-action=move][data-id="p1"]');
  await goTo(a, "today");
  await click(a, "form[data-form=move] button[type=submit]");
  check((await plant()).placement === "outdoor_pot", "move: the plant did not move");
  await click(a, '[data-action=log][data-id="p1"][data-outcome=done]');
  check((await plant()).logs?.length === 1, "move: the watering was not logged");
  await click(a, "[data-action=move-undo]");
  const back = await plant();
  check(back.placement === undefined, "move: Undo did not put the plant back");
  check(back.placementHistory === undefined, "move: Undo left the move in the history");
  check(back.logs?.length === 1, "move: Undo lost the watering logged after the move");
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
  // With no copy to fall back on, replacing the text takes a second yes: first a no.
  await a.evalIn(`window.confirm = (m) => { window.asked = m; return false; }`);
  await click(a, "[data-action=load-overwrite]");
  check(
    await a.evalIn(`String(window.asked).includes("no copy of it")`),
    "large damaged garden: no question before the only copy is overwritten",
  );
  check(
    await a.evalIn(`localStorage.getItem(${js(KEY)}) === "{damaged " + "x".repeat(2_700_000)`),
    "large damaged garden: overwritten although the answer was no",
  );
  await a.evalIn(`window.confirm = () => true`);
  await click(a, "[data-action=load-overwrite]");
  check(
    await a.evalIn(`localStorage.getItem(${js(KEY)}).startsWith("{damaged ") === false`),
    "large damaged garden: not overwritten after a yes",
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

/** A click or a key as the browser gets it from a person, not `element.click()`. */
async function mouseClick(p, selector) {
  const at = await p.evalIn(`(() => {
    const el = document.querySelector(${js(selector)});
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 20), y: r.y + r.height / 2 };
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await p.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  }
}
async function pressEnter(p) {
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

async function refusedImport() {
  const before = gardenText(2);
  await seed(a, { [KEY]: before });
  await open(a, "data");
  const box = "#import-refused details";
  const isOpen = () => a.evalIn(`document.querySelector(${js(box)}).open`);
  // Markup in the file, and one long word the parser may quote.
  await importFile(a, `{"format":"<img src=x>${"y".repeat(400)}"}`);
  if (!(await has(a, box))) {
    check(false, "refused import: no box with the error");
    return;
  }
  check(!(await isOpen()), "refused import: the box starts open");
  await mouseClick(a, `${box} summary`);
  check(await a.until(`document.querySelector(${js(box)}).open`, 2000), "refused import: no click");
  await mouseClick(a, `${box} summary`);
  await a.until(`!document.querySelector(${js(box)}).open`, 2000);
  await a.evalIn(`document.querySelector(${js(`${box} summary`)}).focus()`);
  await pressEnter(a);
  check(await a.until(`document.querySelector(${js(box)}).open`, 2000), "refused import: no key");
  check(
    await a.evalIn(`document.querySelector("#import-refused img") === null &&
      document.querySelector(${js(box)}).textContent.includes("<img src=x>")`),
    "refused import: markup in the file is not shown as text",
  );
  for (const width of [320, 390, 1440]) {
    await a.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    check(
      await a.evalIn(`(() => {
        const el = document.querySelector("#import-refused .import-error");
        return el.scrollWidth <= el.clientWidth &&
          el.getBoundingClientRect().right <= document.documentElement.clientWidth;
      })()`),
      `refused import: the long error does not wrap at ${width} px`,
    );
  }
  await a.send("Emulation.clearDeviceMetricsOverride");
  // Another tab saves: the page redraws and the box stays as it was.
  await open(b, "plants");
  await addRoom(b, "Kitchen");
  await a.until(`document.body.innerText.includes("Kitchen")`, 500);
  check((await has(a, box)) && (await isOpen()), "refused import: a redraw closed the box");
  await seed(a, { [KEY]: before });
  await open(a, "data");
  for (const text of ["", "[1]", before.slice(0, 50)]) {
    await importFile(a, text);
    check(await has(a, box), `refused import: no box for ${js(text)}`);
    check((await stored(a)) === before, `refused import: ${js(text)} changed the garden`);
  }
  await a.evalIn("window.confirm = () => true");
  await importFile(a, gardenText(3));
  await a.until(`JSON.parse(localStorage.getItem(${js(KEY)})).plants.length === 3`);
  check(
    await a.evalIn(`document.querySelector("#import-refused") === null`),
    "refused import: the box is still there after a good import",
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

/**
 * Tab 2 opens the garden and someone starts typing there, so it does not redraw when another tab
 * saves. Then `change` is saved from tab 1, which stays on the blank page.
 */
async function behind(garden, change) {
  await seed(a, { [KEY]: garden });
  await open(b);
  await typeRoom(b, "Half typed");
  const next = JSON.parse(await stored(b));
  change(next);
  const text = JSON.stringify(next);
  await a.evalIn(`localStorage.setItem(${js(KEY)}, ${js(text)})`);
  await b.until(`localStorage.getItem(${js(KEY)}) === ${js(text)}`);
}
/** Picks the first real answer of a select, as a person would. */
const choose = (p, selector) =>
  p.evalIn(`(() => {
    const select = document.querySelector(${js(selector)});
    select.value = [...select.options].find((o) => o.value !== "").value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
const withRoom = () => {
  const g = JSON.parse(gardenText(2));
  g.rooms = [{ id: "r1", spaceId: "space1", name: "Kitchen" }];
  return JSON.stringify(g);
};

async function sampleAfterOtherTab() {
  await behind(gardenText(0), (g) => (g.plants = JSON.parse(gardenText(1)).plants));
  await click(b, "[data-action=sample]");
  check(
    js(names((await garden(b)).plants)) === js(["Plant 1 of 1"]),
    "sample plants: replaced the plant another tab had added",
  );
  check(await shows(b, "Another tab changed this garden"), "sample plants: no message");
}

async function answersAfterOtherTab() {
  await behind(withRoom(), (g) => (g.rooms = []));
  await choose(b, 'select[data-room-light="r1"]');
  check((await garden(b)).rooms.length === 0, "room light: brought back a removed room");

  await behind(gardenText(2), (g) => g.plants.shift());
  await choose(b, 'select[data-detail-q="Q-POT"][data-target="p1"]');
  check(
    js(names((await garden(b)).plants)) === js(["Plant 2 of 2"]),
    "plant question: brought back a removed plant",
  );
}

async function goneInOtherTab() {
  await behind(gardenText(2), (g) => g.plants.shift());
  await click(b, '[data-action=edit][data-id="p1"]');
  check(await says(b, "removed in another tab"), "removed plant: no message");
}

try {
  for (const part of [
    twoTabs,
    sameMoment,
    fullStorage,
    moveUndo,
    startUp,
    importUndo,
    refusedImport,
    leaveIt,
    sampleAfterOtherTab,
    answersAfterOtherTab,
    goneInOtherTab,
  ]) {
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
