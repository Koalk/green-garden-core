// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { emptyData, exportData, type AppData } from "@green-garden/storage";
import {
  SpaceFiles,
  createReminderTick,
  type MailMessage,
  type MailTransport,
} from "../src/index.ts";

let dir = "";
let files: SpaceFiles;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gg-sched-"));
  files = new SpaceFiles(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const at = (h: number, m = 0, day = 2): Date => new Date(2026, 10, day, h, m);

function data(enabled = true): AppData {
  const base = emptyData();
  return {
    ...base,
    plants: [
      {
        id: "p1",
        spaceId: "space1",
        name: "Fern",
        style: "keep_moist",
        intervalDays: 4,
        lastWatered: "2026-10-29",
        logs: [],
      },
    ],
    settings: {
      ...base.settings,
      reminders: {
        enabled,
        time: "08:00",
        email: "me@example.org",
        smtp: { host: "smtp.example.org", user: "me" },
      },
    },
  };
}

async function seed(d: AppData): Promise<void> {
  await files.update("default", () => ({
    file: { revision: 1, data: JSON.parse(exportData(d)) as unknown },
    result: undefined,
  }));
}

function one(sent: MailMessage[]): MailMessage {
  const m = sent[0];
  assert.ok(m);
  return m;
}

function fakeMail(fail = false): { transport: MailTransport; sent: MailMessage[]; seen: string[] } {
  const sent: MailMessage[] = [];
  const seen: string[] = [];
  return {
    sent,
    seen,
    transport: {
      send(m) {
        if (fail) return Promise.reject(new Error("smtp down"));
        sent.push(m);
        return Promise.resolve();
      },
    },
  };
}

describe("reminder scheduler tick", () => {
  it("sends one email at the set time and not again the same day", async () => {
    await seed(data());
    const mail = fakeMail();
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => mail.transport });
    await tick(at(7, 59));
    assert.equal(mail.sent.length, 0, "too early");
    const first = await tick(at(8, 0));
    assert.equal(mail.sent.length, 1);
    assert.equal(one(mail.sent).to, "me@example.org");
    assert.equal(one(mail.sent).from, "me");
    assert.match(one(mail.sent).subject, /1 plant/);
    assert.ok(one(mail.sent).text.includes("Fern"));
    assert.equal(first.sent.length, 1);
    await tick(at(9, 30));
    assert.equal(mail.sent.length, 1, "once a day");
  });

  it("hands the password only to the transport factory", async () => {
    await seed(data());
    const mail = fakeMail();
    let got = "";
    await createReminderTick({
      files,
      password: "s3cret",
      makeTransport: (_smtp, password) => {
        got = password;
        return mail.transport;
      },
    })(at(8));
    assert.equal(got, "s3cret");
    assert.ok(!one(mail.sent).text.includes("s3cret"));
  });

  it("keeps the day open for a retry when sending fails", async () => {
    await seed(data());
    const down = fakeMail(true);
    const r = await createReminderTick({
      files,
      password: "pw",
      makeTransport: () => down.transport,
    })(at(8));
    assert.equal(r.sent.length, 0);
    assert.equal(r.errors.length, 1);
    const up = fakeMail();
    await createReminderTick({
      files,
      password: "pw",
      makeTransport: () => up.transport,
    })(at(8, 1));
    assert.equal(up.sent.length, 1);
  });

  it("stops a plant after 3 unactioned reminders across days", async () => {
    await seed(data());
    const mail = fakeMail();
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => mail.transport });
    // the plant stays overdue and nobody logs anything: reminders on days 2, 3, 4, then silence
    for (const day of [2, 3, 4, 5, 6]) await tick(at(8, 0, day));
    assert.equal(mail.sent.length, 3);
  });

  it("does nothing when reminders are off", async () => {
    await seed(data(false));
    const mail = fakeMail();
    await createReminderTick({
      files,
      password: "pw",
      makeTransport: () => mail.transport,
    })(at(9));
    assert.equal(mail.sent.length, 0);
  });

  it("does not bump the data revision", async () => {
    await seed(data());
    const mail = fakeMail();
    await createReminderTick({
      files,
      password: "pw",
      makeTransport: () => mail.transport,
    })(at(9));
    assert.equal((await files.read("default"))?.revision, 1);
  });
});

describe("one reminder mail a day, whatever happens to its record", () => {
  const statePath = (): string => join(dir, "default.reminders.json");
  const saved = (): unknown => JSON.parse(readFileSync(statePath(), "utf8"));

  it("a record that cannot be written sends one mail, and is written once it can be", async () => {
    await seed(data());
    mkdirSync(statePath()); // a folder in its place: neither readable nor writable as a file
    const mail = fakeMail();
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => mail.transport });
    const first = await tick(at(8, 0));
    const later = [await tick(at(8, 1)), await tick(at(8, 2))];
    assert.equal(mail.sent.length, 1);
    assert.deepEqual(first.sent, [{ space: "default", plantIds: ["p1"] }], "the mail did go out");
    assert.ok(
      first.errors.some((e) => e.includes("could not be saved")),
      first.errors.join("; "),
    );
    assert.deepEqual(
      later.flatMap((r) => r.errors),
      [],
      "the same problem is reported once, not every minute",
    );
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith(".tmp")),
      [],
      "failed writes leave no temporary files",
    );
    rmSync(statePath(), { recursive: true });
    await tick(at(8, 3));
    assert.deepEqual(saved(), { sent: { p1: ["2026-11-02"] }, lastSentDate: "2026-11-02" });
    await tick(at(8, 0, 3));
    assert.equal(mail.sent.length, 2, "the next day has its own mail");
  });

  it("the stop rule still counts days whose record could not be written", async () => {
    await seed(data());
    mkdirSync(statePath());
    const mail = fakeMail();
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => mail.transport });
    for (const day of [2, 3, 4, 5, 6]) await tick(at(8, 0, day));
    assert.equal(mail.sent.length, 3);
  });

  it("two overlapping ticks send one mail", async () => {
    await seed(data());
    const mail = fakeMail();
    const slow: MailTransport = {
      send: async (m) => {
        await new Promise((r) => setTimeout(r, 30));
        await mail.transport.send(m);
      },
    };
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => slow });
    await Promise.all([tick(at(8, 0)), tick(at(8, 1))]);
    assert.equal(mail.sent.length, 1);
    await tick(at(8, 0, 3));
    assert.equal(mail.sent.length, 2, "a finished tick lets the next one run");
  });

  it("a mail that fails is tried again, also when its record cannot be written", async () => {
    await seed(data());
    mkdirSync(statePath());
    let up = false;
    const mail = fakeMail();
    const down = fakeMail(true);
    const tick = createReminderTick({
      files,
      password: "pw",
      makeTransport: () => (up ? mail.transport : down.transport),
    });
    assert.deepEqual((await tick(at(8, 0))).sent, []);
    assert.deepEqual((await tick(at(8, 1))).sent, []);
    up = true;
    await tick(at(8, 2));
    await tick(at(8, 3));
    assert.equal(mail.sent.length, 1);
  });

  it(
    "a mail server that never answers does not hold up later reminders",
    { timeout: 5000 },
    async () => {
      await seed(data());
      const mail = fakeMail();
      let stuck = true;
      const tick = createReminderTick({
        files,
        password: "pw",
        sendTimeoutMs: 20,
        makeTransport: () =>
          stuck ? { send: () => new Promise<never>(() => undefined) } : mail.transport,
      });
      const r = await tick(at(8, 0));
      assert.match(r.errors.join(), /no answer/);
      stuck = false;
      await tick(at(8, 1));
      assert.equal(mail.sent.length, 1);
    },
  );

  for (const [what, text] of [
    ["is not JSON", "{ half a fi"],
    ["is empty", ""],
    ["has no usable list", '{"sent":null}'],
    ["has a damaged entry for the plant", '{"sent":{"p1":5}}'],
  ] as const) {
    it(`a record that ${what} counts as nothing sent: one mail, then a good record`, async () => {
      await seed(data());
      writeFileSync(statePath(), text);
      const mail = fakeMail();
      const tick = createReminderTick({
        files,
        password: "pw",
        makeTransport: () => mail.transport,
      });
      const early = [await tick(at(7, 0)), await tick(at(7, 1))].flatMap((r) => r.errors);
      assert.equal(early.length, 1, "reported once");
      assert.match(early.join(), /default: .*damaged/);
      await tick(at(8, 0));
      await tick(at(8, 1));
      assert.equal(mail.sent.length, 1);
      assert.deepEqual(saved(), { sent: { p1: ["2026-11-02"] }, lastSentDate: "2026-11-02" });
    });
  }

  it("keeps the good parts of a damaged record", async () => {
    await seed(data());
    writeFileSync(statePath(), '{"sent":{"p1":5,"p2":["2026-11-01"]},"lastSentDate":"2026-11-02"}');
    const mail = fakeMail();
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => mail.transport });
    await tick(at(8, 0));
    assert.equal(mail.sent.length, 0, "today's mail had gone out");
    await tick(at(8, 0, 3));
    assert.deepEqual(saved(), {
      sent: { p1: ["2026-11-03"], p2: ["2026-11-01"] },
      lastSentDate: "2026-11-03",
    });
  });

  it("a record damaged while the server runs does not repeat today's mail", async () => {
    await seed(data());
    const mail = fakeMail();
    const tick = createReminderTick({ files, password: "pw", makeTransport: () => mail.transport });
    await tick(at(8, 0));
    writeFileSync(statePath(), "damaged");
    await tick(at(8, 1));
    assert.equal(mail.sent.length, 1);
  });

  it("a restart reads the record written before", async () => {
    await seed(data());
    const mail = fakeMail();
    const deps = { files, password: "pw", makeTransport: () => mail.transport };
    await createReminderTick(deps)(at(8, 0));
    await createReminderTick(deps)(at(8, 1));
    assert.equal(mail.sent.length, 1);
  });
});
