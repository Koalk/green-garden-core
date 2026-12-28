// SPDX-License-Identifier: AGPL-3.0-only

/** On Windows a file cannot be replaced while something has it open: a save waits a moment for it. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { emptyData, exportData } from "@green-garden/storage";
import { SpaceFiles } from "../src/files.ts";

const data = JSON.parse(exportData(emptyData())) as unknown;
let dir = "";
let files: SpaceFiles;
const file = (): string => join(dir, "default.json");
const save = (revision: number): Promise<void> =>
  files.update("default", () => ({ file: { revision, data }, result: undefined }));
const revision = async (): Promise<number | undefined> => (await files.read("default"))?.revision;

/** The next `times` renames fail with `code`; returns how many were tried. */
function failRenames(code: string, times: number): () => number {
  const real = fsPromises.rename;
  let tried = 0;
  mock.method(fsPromises, "rename", (from: string, to: string) => {
    tried += 1;
    return tried <= times
      ? Promise.reject(Object.assign(new Error(`${code}: simulated`), { code }))
      : real(from, to);
  });
  syncBuiltinESMExports();
  return () => tried;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gg-busy-"));
  files = new SpaceFiles(dir);
  await save(1);
});
afterEach(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
  rmSync(dir, { recursive: true, force: true });
});

describe("a save while the file is in use", () => {
  it("works once a reader that had the file open closes it", async () => {
    const reader = await fsPromises.open(file(), "r");
    const saved = save(2);
    const closed = new Promise((r) => setTimeout(r, 60)).then(() => reader.close());
    await Promise.all([saved, closed]);
    assert.equal(await revision(), 2);
  });

  it("works while the file is read over and over", async () => {
    const stop = new AbortController();
    const reader = (async () => {
      while (!stop.signal.aborted) await files.read("default");
    })();
    try {
      for (let n = 2; n <= 40; n++) await save(n);
    } finally {
      stop.abort();
      await reader;
    }
    assert.equal(await revision(), 40);
  });

  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    it(`tries again after ${code}`, async () => {
      const tried = failRenames(code, 3);
      await save(2);
      assert.equal(tried(), 4);
      assert.equal(await revision(), 2);
      assert.deepEqual(readdirSync(dir), ["default.json"]);
    });
  }

  it("gives up in a short time, keeps the old file whole, and the next save works", async () => {
    const before = readFileSync(file(), "utf8");
    failRenames("EPERM", Infinity);
    const started = performance.now();
    await assert.rejects(save(2), { code: "EPERM" });
    assert.ok(performance.now() - started < 5000);
    assert.equal(readFileSync(file(), "utf8"), before);
    assert.deepEqual(readdirSync(dir), ["default.json"], "no temp file left");
    mock.restoreAll();
    syncBuiltinESMExports();
    await save(2);
    assert.equal(await revision(), 2);
  });

  it("does not wait for a failure that waiting cannot help", async () => {
    const tried = failRenames("ENOSPC", Infinity);
    await assert.rejects(save(2), { code: "ENOSPC" });
    assert.equal(tried(), 1);
  });
});
