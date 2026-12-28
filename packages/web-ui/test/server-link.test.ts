// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { setLocale, t } from "@green-garden/i18n";
import type { Backend, BackendFailure, LoadResult, SaveResult } from "@green-garden/client";
import { emptyData, exportData, type AppData, type KeyValue } from "@green-garden/storage";
import {
  AGREED_KEY,
  GardenFile,
  ServerLink,
  addRoom,
  fingerprint,
  forgetAgreed,
  importStepsHtml,
  syncStateHtml,
} from "../src/index.ts";

const KEY = "green-garden";
const rooms = (...names: string[]): AppData => names.reduce(addRoom, emptyData());
const names = (d: AppData): string => d.rooms.map((r) => r.name).join();

/** A server with revisions, as the real one; `down`, `mute` and `hold` are the ways it can fail. */
class Server implements Backend {
  text = exportData(emptyData());
  revision = 0;
  down: BackendFailure | undefined;
  /** Saves, but the answer does not arrive. */
  mute = false;
  saves: string[] = [];
  /** Awaited before each request is handled. */
  hold: (() => Promise<void>) | undefined;
  put(d: AppData): void {
    this.text = exportData(d);
    this.revision += 1;
  }
  garden(): string {
    return (JSON.parse(this.text) as AppData).rooms.map((r) => r.name).join();
  }
  async load(): Promise<LoadResult> {
    await this.hold?.();
    if (this.down !== undefined) return { ok: false, reason: this.down };
    const data = JSON.parse(this.text) as AppData;
    return { ok: true, data, revision: this.revision, issues: [] };
  }
  async save(data: AppData, base: number): Promise<SaveResult> {
    await this.hold?.();
    if (this.down !== undefined) return { ok: false, reason: this.down };
    if (base !== this.revision) {
      this.saves.push("409");
      return { ok: false, reason: "conflict", revision: this.revision };
    }
    this.put(data);
    this.saves.push(names(data));
    if (this.mute) return { ok: false, reason: "unreachable" };
    return { ok: true, revision: this.revision };
  }
}

class Box implements KeyValue {
  readonly m = new Map<string, string>();
  refuse: (key: string) => boolean = () => false;
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    if (this.refuse(k)) throw new Error("QuotaExceededError");
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

/** A page as `app.ts` drives it. A new one on the same box is a reload, or a second tab. */
class Page {
  readonly file: GardenFile;
  readonly link: ServerLink;
  data: AppData;
  busy = false;
  constructor(kv: Box, server: Server, url = "server one") {
    this.file = new GardenFile(kv);
    this.data = this.file.load();
    if (this.file.incomplete && !this.file.gate.readOnly) forgetAgreed(kv);
    this.link = new ServerLink(server, kv, url, {
      local: () => this.file.newest(this.data),
      take: (d) => {
        if (this.busy) return false;
        this.data = d;
        this.file.replace(d);
        return true;
      },
      takeKeeping: (d) => {
        if (!this.file.importOver(this.data, d, "2026-05-01", true)) return false;
        this.data = d;
        return true;
      },
      keepAside: (d) => this.file.keepAside(d, "2026-05-01"),
      changed: () => undefined,
      uploaded: () => undefined,
    });
  }
  edit(room: string): Promise<void> {
    this.data = this.file.save(addRoom(this.data, room));
    return this.link.sync();
  }
  /** "Keep a copy and overwrite" on a stored garden that could not be read. */
  overwrite(): Promise<void> {
    this.link.forget();
    this.file.gate.overwrite();
    this.data = this.file.save(this.data);
    return this.link.sync();
  }
  async undo(): Promise<void> {
    const r = this.file.stepImport("undo", this.data);
    assert.ok(r.ok);
    this.data = r.data;
    await this.link.sync();
  }
}

async function start(...names: string[]): Promise<{ kv: Box; server: Server; page: Page }> {
  const kv = new Box();
  const server = new Server();
  server.put(rooms(...names));
  const page = new Page(kv, server);
  await page.link.sync();
  assert.equal(names.join(), page.data.rooms.map((r) => r.name).join());
  return { kv, server, page };
}
const stored = (kv: Box): string => names(new GardenFile(kv).load());

afterEach(() => {
  setLocale("en-GB");
});

describe("changes and the server", () => {
  it("an empty server gets this browser's garden, an empty browser the server's", async () => {
    const server = new Server();
    const page = new Page(new Box(), server);
    page.data = page.file.save(rooms("A"));
    await page.link.sync();
    assert.equal(server.garden(), "A");
    const other = new Page(new Box(), server);
    await other.link.sync();
    assert.equal(names(other.data), "A");
    assert.equal(other.link.question, undefined);
  });

  it("edits back to back go one at a time and none is refused", async () => {
    const { server, page } = await start("A");
    await Promise.all(["B", "C", "D"].map((r) => page.edit(r)));
    assert.equal(server.garden(), "A,B,C,D");
    assert.ok(!server.saves.includes("409"));
    assert.equal(page.link.waiting, false);
  });

  it("an edit made while the server is away is sent after a reload", async () => {
    const { kv, server, page } = await start("A");
    server.down = "unreachable";
    await page.edit("B");
    assert.equal(page.link.problem, "unreachable");
    assert.equal(page.link.waiting, true);
    const away = new Page(kv, server);
    await away.link.sync();
    assert.equal(away.link.waiting, true, "a reload with the server still away knows it too");
    server.down = undefined;
    const reloaded = new Page(kv, server);
    await reloaded.link.sync();
    assert.equal(server.garden(), "A,B");
    assert.equal(names(reloaded.data), "A,B");
    assert.equal(reloaded.link.question, undefined);
    await away.link.retry();
    assert.equal(away.link.problem, undefined);
  });

  it("a save whose answer was lost is not taken for another device's", async () => {
    const { kv, server, page } = await start("A");
    server.mute = true;
    await page.edit("B");
    server.mute = false;
    await page.edit("C");
    assert.equal(server.garden(), "A,B,C");
    server.mute = true;
    await page.edit("D");
    server.mute = false;
    const reloaded = new Page(kv, server);
    await reloaded.edit("E");
    assert.equal(server.garden(), "A,B,C,D,E");
    assert.equal(reloaded.link.question, undefined);
  });

  it("two tabs whose saves meet both arrive", async () => {
    const { kv, server, page } = await start("A");
    const second = new Page(kv, server);
    await second.link.sync();
    server.hold = () => new Promise((r) => setTimeout(r, 2));
    await Promise.all([page.edit("B"), second.edit("C")]);
    assert.equal(server.garden(), "A,B,C");
    assert.ok(server.saves.includes("409"), "they did meet");
    await page.edit("D");
    assert.equal(server.garden(), "A,B,C,D");
    assert.deepEqual([page.link.question, second.link.question], [undefined, undefined]);
  });

  /**
   * Two tabs save at the same moment: the garden of the other one ("A,B") reached the server, but its
   * record of that was replaced by this tab's, and was only heard of. This tab put both edits together.
   */
  async function crossed(heard: (record: string) => (string | null)[]): Promise<{
    server: Server;
    page: Page;
  }> {
    const { kv, server, page } = await start("A");
    const record = JSON.parse(kv.getItem(AGREED_KEY) ?? "") as { sent: string[] };
    server.put(rooms("A", "B"));
    page.data = page.file.save(rooms("A", "B", "C"));
    const theirs = JSON.stringify({ ...record, sent: [fingerprint(rooms("A", "B"))] });
    for (const x of heard(theirs)) page.link.learn(x);
    await page.link.sync();
    return { server, page };
  }

  it("a save of another tab whose record was replaced at once is not another device's", async () => {
    const { server, page } = await crossed((record) => [record]);
    assert.equal(page.link.question, undefined);
    assert.equal(server.garden(), "A,B,C");
    // Settled: the same garden coming back later is somebody's change, and is asked about.
    server.put(rooms("A", "B"));
    await page.edit("D");
    assert.notEqual(page.link.question, undefined);
    assert.equal(server.garden(), "A,B");
  });

  it("without having heard of it, or once the record was removed, it asks", async () => {
    for (const heard of [() => [], (record: string) => [record, null]]) {
      const { server, page } = await crossed(heard);
      assert.notEqual(page.link.question, undefined);
      assert.equal(server.garden(), "A,B");
    }
  });

  it("without changes here the server's newer garden comes in, but not over a half-filled form", async () => {
    const { kv, server } = await start("A");
    server.put(rooms("A", "Z"));
    const page = new Page(kv, server);
    page.busy = true;
    await page.link.sync();
    assert.equal(names(page.data), "A");
    page.busy = false;
    await page.link.retry();
    assert.equal(names(page.data), "A,Z");
    assert.equal(page.link.question, undefined);
  });

  it("pinned waterings alone are no change", () => {
    const a = rooms("A");
    const pinned: AppData = { ...a, pins: [{ plantId: "p1", date: "2026-05-01" }] };
    assert.equal(fingerprint(pinned), fingerprint(a));
    assert.notEqual(fingerprint(rooms("B")), fingerprint(a));
  });
});

describe("changes on both sides", () => {
  async function both(): Promise<{ kv: Box; server: Server; page: Page }> {
    const s = await start("A");
    s.server.down = "unreachable";
    await s.page.edit("Mine");
    s.server.down = undefined;
    s.server.put(rooms("A", "Theirs"));
    const page = new Page(s.kv, s.server);
    await page.link.sync();
    assert.ok(page.link.question);
    return { ...s, page };
  }

  it("nothing is replaced or sent before the answer, whatever is done meanwhile", async () => {
    const { kv, server, page } = await both();
    await page.edit("Later");
    await page.link.retry();
    await page.link.load();
    assert.equal(server.garden(), "A,Theirs");
    assert.equal(stored(kv), "A,Mine,Later");
    assert.ok(page.link.question);
  });

  it("this browser's: it is sent, and the server's can be brought back", async () => {
    const { server, page } = await both();
    assert.equal(page.link.choose("mine"), true);
    await page.link.sync();
    assert.equal(server.garden(), "A,Mine");
    await page.undo();
    assert.equal(server.garden(), "A,Theirs");
  });

  it("the server's: it is here, and this browser's can be brought back", async () => {
    const { kv, server, page } = await both();
    assert.equal(page.link.choose("theirs"), true);
    await page.link.sync();
    assert.equal(stored(kv), "A,Theirs");
    assert.equal(server.garden(), "A,Theirs");
    await page.undo();
    assert.equal(server.garden(), "A,Mine");
  });

  it("an answer given while the server is away counts after a reload", async () => {
    const { kv, server, page } = await both();
    server.down = "unreachable";
    page.link.choose("mine");
    await page.link.sync();
    server.down = undefined;
    const reloaded = new Page(kv, server);
    await reloaded.link.sync();
    assert.equal(reloaded.link.question, undefined);
    assert.equal(server.garden(), "A,Mine");
  });

  it("a third garden that came in before the answer arrived is asked about again", async () => {
    const { server, page } = await both();
    server.put(rooms("A", "Third"));
    page.link.choose("mine");
    await page.link.sync();
    assert.equal(names(page.link.question?.theirs ?? emptyData()), "A,Third");
    assert.equal(server.garden(), "A,Third");
  });

  it("without room for the copy nothing changes and the question stays", async () => {
    const { kv, server, page } = await both();
    const before = [...kv.m];
    kv.refuse = () => true;
    assert.equal(page.link.choose("mine"), false);
    assert.equal(page.link.choose("theirs"), false);
    assert.ok(page.link.question);
    assert.deepEqual([...kv.m], before);
    assert.equal(server.garden(), "A,Theirs");
  });

  it("an answer in one tab settles it in the other", async () => {
    const { kv, server, page } = await both();
    const second = new Page(kv, server);
    await second.link.sync();
    assert.ok(second.link.question);
    page.link.choose("theirs");
    await page.link.sync();
    second.data = second.file.catchUp(second.data);
    await second.link.otherTab();
    assert.equal(second.link.question, undefined);
    assert.equal(server.garden(), "A,Theirs");
  });

  it("asking for the server's garden with unsent changes asks first; without, it loads", async () => {
    const { kv, server, page } = await start("A");
    server.down = "unreachable";
    await page.edit("Mine");
    server.down = undefined;
    await page.link.load();
    assert.ok(page.link.question);
    assert.equal(stored(kv), "A,Mine");
    page.link.choose("mine");
    await page.link.sync();
    server.put(rooms("New"));
    await page.link.load();
    assert.equal(names(page.data), "New");
  });

  it("asking for it while a save is under way does not bring the older garden back", async () => {
    const { kv, server, page } = await start("A");
    server.hold = () => new Promise((r) => setTimeout(r, 2));
    await Promise.all([page.edit("B"), page.link.load(), page.edit("C")]);
    if (page.link.question !== undefined) page.link.choose("mine");
    await page.link.sync();
    assert.equal(stored(kv), "A,B,C");
    assert.equal(server.garden(), "A,B,C");
  });

  it("no record of what was agreed (an earlier version), or a server set back: it asks", async () => {
    const { kv, server } = await start("A", "B");
    kv.m.delete(AGREED_KEY);
    server.put(rooms("A"));
    let page = new Page(kv, server);
    await page.link.sync();
    assert.ok(page.link.question);
    page.link.choose("mine");
    await page.link.sync();
    server.text = exportData(rooms("Old"));
    server.revision = 1;
    page = new Page(kv, server);
    await page.link.sync();
    assert.ok(page.link.question);
    assert.equal(stored(kv), "A,B");
  });

  it("the record of another server does not count", async () => {
    const { kv } = await start("A");
    const other = new Server();
    other.put(rooms("Other"));
    const page = new Page(kv, other, "server two");
    await page.link.sync();
    assert.ok(page.link.question);
  });
});

describe("a browser that cannot store", () => {
  it("the change is still sent, and the older stored garden never replaces it", async () => {
    const { kv, server, page } = await start("A");
    server.down = "unreachable";
    await page.edit("B");
    kv.refuse = () => true;
    await page.edit("C");
    assert.equal(page.file.failed, true);
    server.down = undefined;
    await page.link.retry();
    assert.equal(server.garden(), "A,B,C");
    assert.equal(stored(kv), "A,B");
    kv.refuse = () => false;
    const reloaded = new Page(kv, server);
    await reloaded.link.sync();
    assert.equal(server.garden(), "A,B,C", "asked or taken over, not overwritten");
    page.data = page.file.save(page.data);
    await page.link.sync();
    assert.equal(stored(kv), "A,B,C");
  });

  it("only the record cannot be stored: at worst one question too many", async () => {
    const { kv, server, page } = await start("A");
    kv.refuse = (k) => k === AGREED_KEY;
    await page.edit("B");
    await page.edit("C");
    assert.equal(server.garden(), "A,B,C");
    const reloaded = new Page(kv, server);
    await reloaded.edit("D");
    if (reloaded.link.question !== undefined) reloaded.link.choose("mine");
    await reloaded.link.sync();
    assert.equal(server.garden(), "A,B,C,D");
  });

  it("a damaged stored garden is neither sent nor replaced", async () => {
    const { kv, server } = await start("A");
    kv.m.set(KEY, "{damaged");
    const page = new Page(kv, server);
    await page.edit("B");
    assert.equal(server.garden(), "A");
    assert.equal(kv.m.get(KEY), "{damaged");
  });
});

describe("a stored garden that is damaged or gone", () => {
  const noList = JSON.stringify({
    ...(JSON.parse(exportData(rooms("A"))) as object),
    plants: null,
  });
  for (const [what, damaged] of [
    ["text that cannot be parsed", "{damaged"],
    ["plants that are not a list", noList],
  ] as const) {
    async function damage(): Promise<{ kv: Box; server: Server; page: Page }> {
      const { kv, server } = await start("A", "B");
      kv.m.set(KEY, damaged);
      const page = new Page(kv, server);
      await page.link.sync();
      assert.equal(page.file.gate.readOnly, true);
      server.saves = [];
      return { kv, server, page };
    }
    const copyKept = (kv: Box): boolean =>
      [...kv.m].some(([k, v]) => k.startsWith(`${KEY}.backup-`) && v === damaged);

    it(`${what}, overwritten: the server's garden stays and comes in`, async () => {
      const { kv, server, page } = await damage();
      await page.overwrite();
      assert.equal(server.garden(), "A,B");
      assert.deepEqual(server.saves, []);
      assert.equal(names(page.data), "A,B");
      assert.equal(stored(kv), "A,B");
      assert.equal(page.link.question, undefined);
      assert.ok(copyKept(kv), "the copy of the damaged text is still there");
      await page.edit("C");
      assert.equal(server.garden(), "A,B,C");
    });

    it(`${what}, overwritten while the server is away: the same once it is back`, async () => {
      const { kv, server, page } = await damage();
      server.down = "unreachable";
      await page.overwrite();
      assert.equal(page.link.problem, "unreachable");
      const reloaded = new Page(kv, server);
      await reloaded.link.sync();
      server.down = undefined;
      for (const p of [reloaded, page]) {
        await p.link.retry();
        assert.equal(server.garden(), "A,B");
        assert.equal(p.link.question, undefined);
      }
      assert.equal(names(reloaded.data), "A,B");
      assert.equal(stored(kv), "A,B");
      assert.deepEqual(server.saves, []);
      assert.ok(copyKept(kv));
    });

    it(`${what}, overwritten, then a new room before the server is reached: it asks`, async () => {
      const { kv, server, page } = await damage();
      server.down = "unreachable";
      await page.overwrite();
      await page.edit("New");
      server.down = undefined;
      await page.link.retry();
      assert.ok(page.link.question);
      assert.equal(server.garden(), "A,B");
      assert.equal(stored(kv), "New");
      page.link.choose("theirs");
      await page.link.sync();
      assert.equal(stored(kv), "A,B");
      assert.equal(server.garden(), "A,B");
      assert.ok(copyKept(kv));
      await page.undo();
      assert.equal(server.garden(), "New");
    });
  }

  for (const away of [true, false])
    it(`overwritten in one tab while another tab's save is under way, ${away ? "not " : ""}reaching the server first`, async () => {
      const { kv, server, page } = await start("A");
      let answer = (): void => undefined;
      let asked = (): void => undefined;
      const reached = new Promise<void>((r) => (asked = r));
      server.hold = () => {
        asked();
        return new Promise<void>((r) => (answer = r));
      };
      const saving = page.edit("B");
      await reached;
      server.hold = undefined;
      const answerFirst = answer;
      kv.m.set(KEY, "{damaged");
      const second = new Page(kv, server);
      if (away) server.down = "unreachable";
      await second.overwrite();
      server.down = undefined;
      answerFirst();
      await saving;
      await second.link.retry();
      assert.equal(server.garden(), "A,B");
      assert.equal(stored(kv), "A,B");
    });

  it("only the stored garden is gone: the server's comes in", async () => {
    const { kv, server } = await start("A", "B");
    kv.m.delete(KEY);
    const page = new Page(kv, server);
    await page.link.sync();
    assert.equal(server.garden(), "A,B");
    assert.equal(names(page.data), "A,B");
  });

  it("parts of the stored garden are gone: nothing is sent without asking", async () => {
    for (const change of [{ rooms: undefined }, { plants: undefined }, { rooms: [{}] }]) {
      const { kv, server } = await start("A", "B");
      const whole = JSON.parse(kv.m.get(KEY) ?? "") as object;
      kv.m.set(KEY, JSON.stringify({ ...whole, ...change }));
      server.saves = [];
      const page = new Page(kv, server);
      await page.link.sync();
      assert.equal(server.garden(), "A,B");
      assert.deepEqual(server.saves, []);
    }
  });

  it("only the stored garden is gone, then an edit with the server away: it asks", async () => {
    const { kv, server } = await start("A", "B");
    kv.m.delete(KEY);
    server.down = "unreachable";
    const page = new Page(kv, server);
    await page.edit("New");
    server.down = undefined;
    const reloaded = new Page(kv, server);
    await reloaded.link.sync();
    assert.ok(reloaded.link.question);
    assert.equal(server.garden(), "A,B");
  });

  it("everything in the browser cleared under an open page: nothing is lost on the server", async () => {
    const { kv, server, page } = await start("A", "B");
    kv.m.clear();
    await page.link.sync();
    await page.edit("C");
    if (page.link.question !== undefined) page.link.choose("mine");
    await page.link.sync();
    assert.equal(server.garden(), "A,B,C");
  });
});

describe("what the page says", () => {
  it("has words for every failure, the question and the copy, in every language", async () => {
    const { server, page } = await start("A");
    for (const l of ["en-GB", "es", "it"] as const) {
      setLocale(l);
      assert.equal(syncStateHtml(undefined, false), "");
      for (const reason of ["unreachable", "unauthorised", "invalid"] as const) {
        server.down = reason;
        await page.edit(l + reason);
        const html = syncStateHtml(page.link, false);
        assert.match(html, /data-action="server-retry"/);
        assert.ok(html.includes(t(`sync.${reason}`)) && html.includes(t("sync.waiting")));
        assert.ok(!syncStateHtml(page.link, true).includes(t("sync.waiting")));
        assert.notEqual(t(`sync.${reason}`), `sync.${reason}`);
      }
      const kept = importStepsHtml({ undo: { on: "2026-05-01", count: 2, server: true } });
      assert.ok(kept.includes("2026-05-01") && kept.includes('data-action="import-undo"'));
      assert.ok(!kept.includes(t("importCopy.undo")));
    }
    setLocale("en-GB");
    server.down = undefined;
    server.put(rooms("X"));
    await page.link.retry();
    const html = syncStateHtml(page.link, false);
    assert.match(html, /role="alert"[\s\S]*sync-keep-mine[\s\S]*sync-keep-theirs/);
    assert.ok(html.includes("In this browser: 0 plants, 10 rooms"));
    assert.ok(html.includes("On the server: 0 plants, 1 room."));
  });
});
