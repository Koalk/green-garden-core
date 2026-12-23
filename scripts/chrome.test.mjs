// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  chromeArgs,
  failureMessage,
  readDevToolsPort,
  startChrome,
  waitForPort,
} from "./chrome.mjs";

const dirs = [];
const profile = () => {
  dirs.push(mkdtempSync(join(tmpdir(), "chrome-test-")));
  return dirs.at(-1);
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

test("readDevToolsPort reads the first line of DevToolsActivePort", () => {
  const dir = profile();
  writeFileSync(join(dir, "DevToolsActivePort"), "40123\n/devtools/browser/abc\n");
  assert.equal(readDevToolsPort(dir), 40123);
});

test("readDevToolsPort is undefined while the file is missing, empty or half-written", () => {
  const dir = profile();
  assert.equal(readDevToolsPort(dir), undefined);
  writeFileSync(join(dir, "DevToolsActivePort"), "");
  assert.equal(readDevToolsPort(dir), undefined);
  writeFileSync(join(dir, "DevToolsActivePort"), "40a");
  assert.equal(readDevToolsPort(dir), undefined);
});

test("waitForPort returns the port once the file appears", async () => {
  const dir = profile();
  setTimeout(() => writeFileSync(join(dir, "DevToolsActivePort"), "5555\n/x\n"), 100);
  assert.equal(await waitForPort(dir, { timeoutMs: 3000, pollMs: 20 }), 5555);
});

test("waitForPort gives undefined after the timeout, or when Chrome has already exited", async () => {
  const dir = profile();
  assert.equal(await waitForPort(dir, { timeoutMs: 100, pollMs: 20 }), undefined);
  assert.equal(
    await waitForPort(dir, { timeoutMs: 5000, pollMs: 20, exited: () => true }),
    undefined,
  );
});

test("failureMessage names the wait, the exit code and the last stderr lines", () => {
  const stderr = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  const m = failureMessage({ timeoutMs: 30000, exitCode: 133, stderr });
  assert.match(m, /Chrome did not open a page within 30 s/);
  assert.match(m, /exit code 133/);
  assert.match(m, /line 29/);
  assert.doesNotMatch(m, /line 5\b/);
  assert.match(failureMessage({ timeoutMs: 1000, exitCode: null, stderr: "" }), /still running/);
  assert.match(failureMessage({ timeoutMs: 1000, exitCode: null, stderr: "" }), /no stderr/);
});

test("startChrome removes its profile folder when the browser never opens a page", async () => {
  const prefix = `chrome-test-start-${process.pid}-`;
  // node rejects Chrome's flags and exits at once, so this stands in for a browser that fails.
  await assert.rejects(startChrome(process.execPath, { prefix }), /did not open a page/);
  assert.deepEqual(
    readdirSync(tmpdir()).filter((n) => n.startsWith(prefix)),
    [],
  );
});

test("chromeArgs keeps Chrome's component updater, which leaves temp folders, switched off", () => {
  assert.ok(chromeArgs({ profile: "p" }).includes("--disable-component-update"));
});
