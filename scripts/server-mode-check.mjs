// SPDX-License-Identifier: AGPL-3.0-only
// Browser check that the web page loses no edit when it keeps its garden on the optional server, with
// headless Chrome over the DevTools protocol. Needs Chrome, so it is not part of `pnpm check`; CI runs
// it as its own step and `mise run server-mode-check` runs it here. It starts the dev page and the real
// server itself, on free ports of this machine only, with a data folder of its own. It checks:
//   - an edit made while the server is down is there after the server restarts and the page reloads,
//     and also without a reload;
//   - edits back to back all arrive, with no save refused;
//   - an edit in a second tab arrives, with no message about another device;
//   - edits in two tabs at the same moment all arrive, while the garden is read over and over;
//   - with changes on both sides nothing is replaced before the person chooses, whichever garden they
//     choose is on both sides afterwards, and the other one can be brought back;
//   - "Load the server's data" asks too while there are unsent changes;
//   - with the server down and the browser's storage full, both are said and the edit still arrives;
//   - connecting to a server that has a garden keeps a copy of the one in this browser;
//   - overwriting a damaged garden in the browser brings the server's in and never empties the server,
//     also when the server is away at that moment, and asks when something was added before it is back;
//   - the same when only the garden is gone from the browser's storage.
// Exit 1 on any failure. CHROME points at a browser when it is not found in the usual places.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../packages/server/src/app.ts";
import { createHttpServer } from "../packages/server/src/http.ts";
import { handle } from "../packages/web-ui/dev/server.mjs";
import { connectPage, findChrome, openTab } from "./browser-page.mjs";
import { startChrome } from "./chrome.mjs";

const KEY = "green-garden";
const TOKEN = "server-mode-check";
const PLAIN = "blank.html";
const js = JSON.stringify;
const started = Date.now();
const tmp = mkdtempSync(join(tmpdir(), "gg-server-mode-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server.address().port));
  });

/** The page, as the dev server gives it out; the empty icon keeps Chrome from logging a 404. */
const pages = createServer((req, res) => {
  const send = (r) => res.writeHead(r.status, { "content-type": r.type }).end(r.body);
  const icon = '<link rel="icon" href="data:,">';
  if (req.url === `/${PLAIN}`) {
    send({ status: 200, type: "text/html", body: `<!doctype html>${icon}` });
    return;
  }
  void handle(req.url ?? "/").then((r) =>
    send(req.url === "/" ? { ...r, body: r.body.replace("<title>", () => `${icon}<title>`) } : r),
  );
});
const base = `http://127.0.0.1:${await listen(pages, 0)}/`;

/** The garden server: stopped and started again on the same port and folder, as a restart would. */
let folder = 0;
let http;
let port = 0;
/** The status of each save since the last reset. */
let saves = [];
/** How long the server thinks about each request. */
let delay = 0;
async function serverUp() {
  const app = createApp({
    dir: join(tmp, String(folder)),
    token: TOKEN,
    now: () => new Date(),
  });
  const answer = async (req) => {
    await sleep(delay);
    const r = await app.handle(req).catch((e) => {
      if (req.method === "PUT") saves.push(e.code);
      throw e;
    });
    if (req.method === "PUT") saves.push(r.status);
    return r;
  };
  http = createHttpServer({ ...app, handle: answer });
  port = await listen(http, port);
}
async function serverDown() {
  if (http === undefined) return;
  const closed = new Promise((r) => http.close(r));
  http.closeAllConnections();
  await closed;
  http = undefined;
}
const api = async (init = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/spaces/default`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, connection: "close", ...init.headers },
  });
  return res.json();
};
const onServer = async () => names((await api()).data.rooms);
/** What another device does: loads, changes, saves. */
async function otherDevice(change) {
  const { revision, data } = await api();
  change(data);
  await api({
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": String(revision) },
    body: js(data),
  });
}

let run;
let a;
let b;
let failures = 0;
let passed = 0;
const check = (ok, what) => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL ${what}`);
  }
};
const names = (list) => list.map((x) => x.name).sort();
const same = (got, want, what) =>
  check(js(got) === js(want), `${what}: ${js(got)}, not ${js(want)}`);
/** Waits until the rooms on the server are these, and checks it. */
async function arrives(want, what) {
  let got;
  for (let i = 0; i < 60; i++) {
    got = await onServer();
    if (js(got) === js(want)) break;
    await sleep(50);
  }
  same(got, want, what);
}
const inBrowser = async (p) =>
  names(JSON.parse(await p.evalIn(`localStorage.getItem(${js(KEY)})`)).rooms);
const click = (p, selector) => p.evalIn(`document.querySelector(${js(selector)}).click()`);
const has = (p, selector) => p.until(`document.querySelector(${js(selector)}) !== null`, 3000);
const gone = (p, selector) => p.until(`document.querySelector(${js(selector)}) === null`, 3000);
const shows = (p, text) => p.until(`document.body.innerText.includes(${js(text)})`, 3000);
const addRoom = async (p, name) => {
  await p.evalIn(`document.querySelector("input[name=roomName]").value = ${js(name)}`);
  await click(p, "form[data-form=room] button");
};
async function open(p, hash = "plants") {
  await p.send("Page.navigate", { url: "about:blank" });
  await p.send("Page.navigate", { url: `${base}#${hash}` });
  check(
    await p.until("document.querySelector('#panel') !== null", 15000),
    "the page does not start",
  );
}
const goTo = async (p, hash) => {
  await p.evalIn(`location.hash = ${js(hash)}`);
  await sleep(100);
};
/** Both tabs closed, an empty browser, a new empty server, and one tab connected to it by the form. */
async function fresh(...rooms) {
  for (const p of [a, b]) await p.send("Page.navigate", { url: "about:blank" });
  await serverDown();
  folder += 1;
  await serverUp();
  await a.send("Page.navigate", { url: base + PLAIN });
  await a.until(`location.pathname === "/${PLAIN}" && document.readyState === "complete"`);
  await a.evalIn("localStorage.clear()");
  await open(a);
  for (const r of rooms) await addRoom(a, r);
  await connect(a);
  await arrives([...rooms].sort(), "connecting to an empty server");
  await goTo(a, "plants");
  saves = [];
}
async function connect(p) {
  await goTo(p, "data");
  await p.evalIn(`(() => {
    const form = document.querySelector("form[data-form=server]");
    form.querySelector("input[name=url]").value = "http://127.0.0.1:${port}";
    form.querySelector("input[name=token]").value = ${js(TOKEN)};
    form.querySelector("button").click();
  })()`);
  check(await has(p, "[data-action=server-off]"), "the server form does not connect");
}
const QUESTION = "#sync-question";

async function serverAway() {
  await fresh("Start");
  await serverDown();
  await addRoom(a, "Offline");
  check(await shows(a, "cannot be reached"), "server down: no message");
  await serverUp();
  await open(a);
  await arrives(["Offline", "Start"], "server down, then a reload: on the server");
  same(await inBrowser(a), ["Offline", "Start"], "server down, then a reload: in the browser");
  check(!(await a.evalIn(`document.querySelector("${QUESTION}") !== null`)), "server down: asks");

  await serverDown();
  await addRoom(a, "Again");
  if (await has(a, "[data-action=server-retry]")) {
    await serverUp();
    await click(a, "[data-action=server-retry]");
    await arrives(["Again", "Offline", "Start"], "server down, then Try again: on the server");
    check(await gone(a, "#sync-waiting"), "server down: the message stays after the edit arrived");
  } else {
    check(false, "server down: no Try again");
    await serverUp();
  }
}

async function backToBack() {
  await fresh();
  for (const r of ["R1", "R2", "R3"]) await addRoom(a, r);
  await arrives(["R1", "R2", "R3"], "edits back to back: on the server");
  check(!saves.includes(409), `edits back to back: saves answered ${js(saves)}`);
}

async function secondTab() {
  await fresh("Start");
  await open(b);
  await addRoom(a, "From A");
  await arrives(["From A", "Start"], "second tab: the first tab's edit");
  await addRoom(b, "From B");
  await arrives(["From A", "From B", "Start"], "second tab: its edit");
  // The second tab saves while the first one's save is still under way: the two meet at the server.
  delay = 150;
  saves = [];
  await addRoom(a, "A2");
  check(await b.until(`localStorage.getItem(${js(KEY)}).includes("A2")`), "second tab: no A2");
  await addRoom(b, "B2");
  await arrives(["A2", "B2", "From A", "From B", "Start"], "both tabs at once");
  delay = 0;
  check(saves.includes(409), "both tabs at once: the saves did not meet, so nothing was checked");
  await sleep(300);
  for (const p of [a, b]) {
    const text = await p.evalIn("document.querySelector('header').innerText");
    check(!/another device/i.test(text), "second tab: a message about another device");
    check(!(await p.evalIn(`document.querySelector("${QUESTION}") !== null`)), "second tab: asks");
  }
}

/** Both tabs save at once, and the server has to save while the same garden is being read. */
async function sameMoment() {
  await fresh();
  await open(b);
  const want = [];
  const answers = new Set();
  let reading = true;
  const reader = (async () => {
    while (reading) await onServer();
  })();
  for (let n = 1; n <= 9; n++) {
    const at = Date.now() + 15;
    const add = (p, name) =>
      p.evalIn(`(() => {
        document.querySelector("input[name=roomName]").value = ${js(name)};
        while (Date.now() < ${at});
        document.querySelector("form[data-form=room] button").click();
      })()`);
    await Promise.all([add(a, `A${n}`), add(b, `B${n}`)]);
    want.push(`A${n}`, `B${n}`);
    await sleep(100);
  }
  reading = false;
  await reader;
  await arrives([...want].sort(), "two tabs at the same moment: on the server");
  same(await inBrowser(a), [...want].sort(), "two tabs at the same moment: in the browser");
  for (const status of saves) answers.add(status);
  answers.delete(200);
  answers.delete(409); // the two tabs met at the server, which the page settles by itself
  check(answers.size === 0, `two tabs at the same moment: saves answered ${js([...answers])}`);
  for (const p of [a, b]) {
    check(!(await p.evalIn(`document.querySelector("${QUESTION}") !== null`)), "same moment: asks");
    check(await gone(p, "#sync-waiting"), "same moment: says that the server is away");
  }
}

/** The page has a room the server has not, and the server one the page has not. */
async function bothChanged() {
  await fresh("Start");
  await serverDown();
  await addRoom(a, "Mine");
  check(await shows(a, "cannot be reached"), "both changed: no message while the server is down");
  await serverUp();
  await otherDevice((g) => g.rooms.push({ ...g.rooms[0], id: "r77", name: "Theirs" }));
}

async function chooseHere() {
  await bothChanged();
  await open(a);
  const asked = await has(a, QUESTION);
  check(asked, "both changed: no question");
  await sleep(300);
  same(await inBrowser(a), ["Mine", "Start"], "both changed: in the browser before an answer");
  same(await onServer(), ["Start", "Theirs"], "both changed: on the server before an answer");
  if (!asked) return;
  // An edit does not answer the question, and neither does a reload.
  await addRoom(a, "Later");
  await open(a);
  check(await has(a, QUESTION), "both changed: the question is gone after a reload");
  same(await onServer(), ["Start", "Theirs"], "both changed: an edit replaced the server's garden");
  await click(a, "[data-action=sync-keep-mine]");
  await arrives(["Later", "Mine", "Start"], "keep this browser's: on the server");
  check(await gone(a, QUESTION), "keep this browser's: the question stays");
  await open(a, "data");
  await click(a, "[data-action=import-undo]");
  await arrives(["Start", "Theirs"], "keep this browser's, then the other back: on the server");
  same(await inBrowser(a), ["Start", "Theirs"], "keep this browser's, then the other back");
}

async function chooseServer() {
  await bothChanged();
  await open(a);
  if (!(await has(a, QUESTION))) {
    check(false, "both changed: no question");
    return;
  }
  await open(b);
  check(await has(b, QUESTION), "both changed: no question in a second tab");
  await click(a, "[data-action=sync-keep-theirs]");
  same(await inBrowser(a), ["Start", "Theirs"], "keep the server's: in the browser");
  same(await onServer(), ["Start", "Theirs"], "keep the server's: on the server");
  check(await gone(b, QUESTION), "keep the server's: the second tab still asks");
  await open(a, "data");
  await click(a, "[data-action=import-undo]");
  await arrives(["Mine", "Start"], "keep the server's, then the other back: on the server");
}

async function loadButton() {
  await fresh("Start");
  await serverDown();
  await addRoom(a, "Unsent");
  await shows(a, "cannot be reached");
  await serverUp();
  await goTo(a, "data");
  await click(a, "[data-action=server-pull]");
  check(await has(a, QUESTION), "Load the server's data: no question about unsent changes");
  same(await inBrowser(a), ["Start", "Unsent"], "Load the server's data: the browser's garden");
}

async function storageFull() {
  await fresh("Start");
  await serverDown();
  await addRoom(a, "Unsent");
  await a.evalIn(`(() => {
    let filler = "";
    for (let size = 1 << 20; size >= 1; size = Math.floor(size / 2)) {
      for (;;) {
        try { localStorage.setItem("filler", filler + "x".repeat(size)); filler += "x".repeat(size); }
        catch { break; }
      }
    }
  })()`);
  await addRoom(a, "Squeezed in");
  check(await has(a, "#save-failed"), "storage full: not said");
  check(await has(a, "#sync-waiting"), "storage full: nothing says the server is away");
  same(await inBrowser(a), ["Start", "Unsent"], "storage full: the stored garden");
  await serverUp();
  if (!(await has(a, "[data-action=server-retry]"))) return;
  await click(a, "[data-action=server-retry]");
  await arrives(["Squeezed in", "Start", "Unsent"], "storage full: on the server");
  await a.evalIn(`localStorage.removeItem("filler")`);
  await click(a, "[data-action=save-retry]");
  same(await inBrowser(a), ["Squeezed in", "Start", "Unsent"], "storage full, then room again");
}

async function connectToFull() {
  await fresh("Start");
  await goTo(a, "data");
  await click(a, "[data-action=server-off]");
  await goTo(a, "plants");
  await addRoom(a, "Only here");
  await connect(a);
  await a.until(`!localStorage.getItem(${js(KEY)}).includes("Only here")`);
  same(await inBrowser(a), ["Start"], "connecting to a full server: the browser's garden");
  await goTo(a, "data");
  if (!(await has(a, "[data-action=import-undo]"))) {
    check(false, "connecting to a full server: no copy of the browser's garden");
    return;
  }
  await click(a, "[data-action=import-undo]");
  same(await inBrowser(a), ["Only here", "Start"], "connecting to a full server: brought back");
}

/** Connected, then the stored garden replaced by `text` (null: removed) and the page loaded again. */
async function damaged(text) {
  await fresh("Kitchen", "Study");
  await a.send("Page.navigate", { url: base + PLAIN });
  await a.until(`location.pathname === "/${PLAIN}" && document.readyState === "complete"`);
  await a.evalIn(
    text === null
      ? `localStorage.removeItem(${js(KEY)})`
      : `localStorage.setItem(${js(KEY)}, ${js(text)})`,
  );
}
const copyOf = (text) =>
  a.evalIn(`Object.keys(localStorage).some((k) =>
    k.startsWith(${js(`${KEY}.backup-`)}) && localStorage.getItem(k) === ${js(text)})`);

async function overwriteDamaged() {
  const both = ["Kitchen", "Study"];
  const noList = js({ format: "green-garden-export", version: 1, plants: null, rooms: [] });
  for (const text of ["{damaged", noList]) {
    const what = `damaged garden ${text.slice(0, 8)}`;
    await damaged(text);
    await open(a);
    check(await has(a, "[data-action=load-overwrite]"), `${what}: no banner`);
    await sleep(200);
    same(await onServer(), both, `${what}: on the server before an answer`);
    await click(a, "[data-action=load-overwrite]");
    check(await shows(a, "Kitchen"), `${what}, overwritten: the page does not show the server's`);
    await sleep(200);
    same(await onServer(), both, `${what}, overwritten: on the server`);
    same(await inBrowser(a), both, `${what}, overwritten: in the browser`);
    check(saves.length === 0, `${what}, overwritten: something was sent`);
    check(await copyOf(text), `${what}, overwritten: the copy of the text is gone`);

    await damaged(text);
    await serverDown();
    await open(a);
    await click(a, "[data-action=load-overwrite]");
    check(await shows(a, "cannot be reached"), `${what}, server away: no message`);
    await serverUp();
    await click(a, "[data-action=server-retry]");
    check(await shows(a, "Kitchen"), `${what}, server back: the page does not show the server's`);
    same(await onServer(), both, `${what}, server back: on the server`);
  }

  await damaged("{damaged");
  await serverDown();
  await open(a);
  await click(a, "[data-action=load-overwrite]");
  await addRoom(a, "New");
  await serverUp();
  await open(a);
  check(await has(a, QUESTION), "damaged garden, overwritten and added to: no question");
  same(await onServer(), both, "damaged garden, overwritten and added to: on the server");
  same(await inBrowser(a), ["New"], "damaged garden, overwritten and added to: in the browser");
}

async function gardenGone() {
  await damaged(null);
  await open(a);
  check(await shows(a, "Kitchen"), "garden gone: the page does not show the server's");
  same(await onServer(), ["Kitchen", "Study"], "garden gone: on the server");
}

try {
  run = await startChrome(findChrome(), { prefix: "gg-server-mode-chrome-" });
  a = await connectPage(run.wsUrl);
  b = await openTab(run.wsUrl);
  for (const part of [
    serverAway,
    backToBack,
    secondTab,
    sameMoment,
    chooseHere,
    chooseServer,
    loadButton,
    storageFull,
    connectToFull,
    overwriteDamaged,
    gardenGone,
  ]) {
    try {
      await part();
    } catch (e) {
      check(false, `${part.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const page of [a, b]) {
      for (const p of page.problems.splice(0)) {
        // Chrome logs every request that failed or was refused; those are what this check is about.
        if (!p.startsWith("Failed to load resource")) check(false, `${part.name}: console: ${p}`);
      }
    }
  }
} finally {
  a?.close();
  b?.close();
  run?.stop();
  pages.closeAllConnections();
  pages.close();
  await serverDown();
}
const seconds = ((Date.now() - started) / 1000).toFixed(1);
console.log(
  failures === 0
    ? `server mode check: all ${String(passed)} checks pass (${seconds} s)`
    : `server mode check: ${String(failures)} failures, ${String(passed)} passes (${seconds} s)`,
);
process.exit(failures === 0 ? 0 : 1);
