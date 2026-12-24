// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { emptyData, exportData } from "@green-garden/storage";
import { createApp, createReminderTick, type App, type Reply } from "../src/index.ts";

const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };
let dir = "";
let app: App;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gg-unreadable-"));
  app = createApp({ dir, token: TOKEN, now: () => new Date(2026, 10, 2, 9, 0) });
});
afterEach(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
  rmSync(dir, { recursive: true, force: true });
});

const garden = JSON.stringify({
  revision: 3,
  feedToken: "known-token",
  data: JSON.parse(exportData(emptyData())) as unknown,
});

/** The garden with `change` in its data. */
function withData(change: object): string {
  const file = JSON.parse(garden) as { data: object };
  return JSON.stringify({ ...file, data: { ...file.data, ...change } });
}

function seed(text: string, space = "default"): void {
  writeFileSync(join(dir, `${space}.json`), text, "utf8");
}

/** Every read of `<space>.json` fails with `code`, as when another program holds the file. */
function failReads(code: string, space = "default"): void {
  const real = fsPromises.readFile;
  const failing = (...args: Parameters<typeof real>): Promise<unknown> =>
    args[0] === join(dir, `${space}.json`)
      ? Promise.reject(Object.assign(new Error(`${code}: simulated`), { code }))
      : real(...args);
  mock.method(fsPromises, "readFile", failing as typeof real);
  syncBuiltinESMExports();
}

function ask(
  method: string,
  path: string,
  revision?: number,
  body = exportData(emptyData()),
): Promise<Reply> {
  return app.handle({
    method,
    path,
    headers: revision === undefined ? auth : { ...auth, "if-match": String(revision) },
    ...(method === "PUT" ? { body } : {}),
  });
}

/** GET, PUT (as a new garden and at the stored revision) and both calendar link requests. */
async function assertRefusedAndUntouched(text: string): Promise<void> {
  const replies: [string, Reply][] = [
    ["GET", await ask("GET", "/api/spaces/default")],
    ["PUT at 0", await ask("PUT", "/api/spaces/default", 0)],
    ["PUT at 3", await ask("PUT", "/api/spaces/default", 3)],
    ["GET feed-token", await ask("GET", "/api/spaces/default/feed-token")],
    ["POST feed-token", await ask("POST", "/api/spaces/default/feed-token")],
  ];
  for (const [what, r] of replies) {
    assert.equal(r.status, 500, what);
    assert.equal(r.headers["access-control-allow-origin"], "*", `${what}: readable by the web UI`);
    assert.ok(!r.body.includes(dir), `${what}: no server path in the answer`);
  }
  assert.equal(readFileSync(join(dir, "default.json"), "utf8"), text);
  assert.deepEqual(readdirSync(dir), ["default.json"]);
}

describe("a garden file that cannot be read is never taken for a new garden", () => {
  const damaged: Record<string, string> = {
    "cut off half way": garden.slice(0, garden.length / 2),
    empty: "",
    "not an object": "null",
    "without a revision": JSON.stringify({ data: JSON.parse(exportData(emptyData())) as unknown }),
    "without its data": JSON.stringify({ revision: 3 }),
    "with data that is not an export": JSON.stringify({ revision: 3, data: { plants: [] } }),
    "with plants as text": withData({ plants: "Fern, Monstera" }),
    "with plants as null": withData({ plants: null }),
    "with rooms as text": withData({ rooms: "Kitchen" }),
    "with rooms as null": withData({ rooms: null }),
  };
  for (const [what, text] of Object.entries(damaged)) {
    it(`damaged: ${what}`, async () => {
      seed(text);
      await assertRefusedAndUntouched(text);
    });
  }

  for (const code of ["EBUSY", "EACCES"]) {
    it(`held by another program (${code}), and fine again once released`, async () => {
      seed(garden);
      failReads(code);
      await assertRefusedAndUntouched(garden);
      mock.restoreAll();
      syncBuiltinESMExports();
      assert.equal((await ask("PUT", "/api/spaces/default", 3)).status, 200);
    });
  }

  it("a missing file is still a new garden", async () => {
    assert.equal((await ask("GET", "/api/spaces/default")).status, 200);
    assert.equal((await ask("PUT", "/api/spaces/default", 0)).status, 200);
  });
});

describe("a garden sent with plants, rooms or spaces that are not a list", () => {
  for (const change of [
    { plants: "Fern" },
    { plants: null },
    { rooms: "Kitchen" },
    { spaces: "Home" },
  ]) {
    it(`${JSON.stringify(change)} is refused and the stored garden stays`, async () => {
      seed(garden);
      const body = JSON.stringify({
        ...(JSON.parse(exportData(emptyData())) as object),
        ...change,
      });
      assert.equal((await ask("PUT", "/api/spaces/default", 3, body)).status, 400);
      assert.equal(readFileSync(join(dir, "default.json"), "utf8"), garden);
    });
  }

  it("a stored garden without either key is served and can be saved over", async () => {
    seed(withData({ plants: undefined, rooms: undefined }));
    assert.equal((await ask("GET", "/api/spaces/default")).status, 200);
    assert.equal((await ask("PUT", "/api/spaces/default", 3)).status, 200);
  });
});

describe("one unreadable garden does not take the others down", () => {
  const feed = (token: string): Promise<Reply> =>
    app.handle({ method: "GET", path: `/calendar/${token}.ics`, headers: {} });

  it("serves another garden's calendar, and does not say 404 when it cannot tell", async () => {
    seed("{", "a-broken");
    seed(garden);
    assert.equal((await feed("known-token")).status, 200);
    assert.equal((await feed("other-token")).status, 500);
  });

  it("reports the unreadable garden in the reminder run and still mails the other", async () => {
    const data = {
      ...emptyData(),
      plants: [
        {
          id: "p1",
          name: "Fern",
          style: "keep_moist",
          intervalDays: 4,
          lastWatered: "2026-10-29",
          logs: [],
        },
      ],
      settings: {
        reminders: {
          enabled: true,
          time: "08:00",
          email: "me@example.org",
          smtp: { host: "smtp.example.org" },
        },
      },
    };
    seed("{", "a-broken");
    seed(
      JSON.stringify({
        revision: 1,
        data: { format: "green-garden-export", version: 10, ...data },
      }),
    );
    const mails: string[] = [];
    const r = await createReminderTick({
      files: app.files,
      password: "",
      makeTransport: () => ({
        send: (m) => {
          mails.push(m.to);
          return Promise.resolve();
        },
      }),
    })(new Date(2026, 10, 2, 9, 0));
    assert.deepEqual(mails, ["me@example.org"]);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0] ?? "", /^a-broken: /);
  });
});
