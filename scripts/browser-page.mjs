// SPDX-License-Identifier: AGPL-3.0-only
// What the browser checks share: finding Chrome, serving a static build over loopback HTTP under a
// sub-path (like Pages does for a project site), and driving a page over the DevTools protocol.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** The browser to use: CHROME, or the first one in the usual places. */
export function findChrome() {
  const chrome = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]
    .filter((p) => p !== undefined)
    .find((p) => existsSync(p));
  if (chrome === undefined) throw new Error("no Chrome found; set CHROME");
  return chrome;
}

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".css": "text/css",
  ".webp": "image/webp",
};

/** Serves the folder under /preview/; `requests` collects every URL asked for. */
export async function serveStatic(out) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    requests.push(url);
    const rel = decodeURIComponent(url.split("?")[0]).replace(/^\/preview\//, "");
    const full = normalize(join(out, rel === "" ? "index.html" : rel));
    if (!url.startsWith("/preview/") || !full.startsWith(out) || !existsSync(full)) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(full)] ?? "application/octet-stream" });
    res.end(readFileSync(full));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}/preview/`,
    requests,
    close: () => server.close(),
  };
}

/**
 * Connects to a page. `problems` collects console errors, uncaught exceptions and failed requests.
 * When the DevTools connection closes, waiting and later calls fail instead of waiting for ever.
 * `Socket` is replaced only in tests.
 */
export async function connectPage(wsUrl, Socket = WebSocket) {
  const ws = new Socket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("no DevTools connection")), { once: true });
  });
  const problems = [];
  const waiting = new Map();
  let nextId = 1;
  let closed;
  ws.addEventListener("close", () => {
    closed = new Error("DevTools connection closed");
    for (const w of waiting.values()) w.reject(closed);
    waiting.clear();
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (closed !== undefined) return reject(closed);
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === "Runtime.exceptionThrown") {
      problems.push(msg.params.exceptionDetails.exception?.description ?? "uncaught exception");
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      problems.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    } else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      problems.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ""}`);
    } else if (msg.method === "Page.javascriptDialogOpening") {
      // alert, confirm: answered with OK, as a person going ahead would.
      // A connection that closes here is reported by the next call.
      send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    }
    const w = waiting.get(msg.id);
    if (w === undefined) return;
    waiting.delete(msg.id);
    if (msg.error) w.reject(new Error(msg.error.message));
    else w.resolve(msg.result);
  });
  const evalIn = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const failed = r.exceptionDetails;
    if (failed) {
      const why = failed.exception?.description ?? failed.text;
      throw new Error(`${expression.slice(0, 200)}: ${why}`);
    }
    return r.result.value;
  };
  /** Waits until the expression is true in the page; false when it never was. */
  const until = async (expression, timeoutMs = 5000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try {
        if ((await evalIn(expression)) === true) return true;
      } catch (e) {
        if (e === closed) throw e;
        // the page is still loading
      }
      if (Date.now() >= end) return false;
      await sleep(50);
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  return { send, evalIn, until, problems, close: () => ws.close() };
}

/** Opens one more tab in the browser that `wsUrl` belongs to; it shares that browser's storage. */
export async function openTab(wsUrl) {
  const res = await fetch(`http://${new URL(wsUrl).host}/json/new?about:blank`, { method: "PUT" });
  return connectPage((await res.json()).webSocketDebuggerUrl);
}
