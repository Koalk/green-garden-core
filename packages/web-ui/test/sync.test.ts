// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { setLocale } from "@green-garden/i18n";
import { SYNC_KEY, loadSyncConfig, saveSyncConfig, syncHtml } from "../src/index.ts";

afterEach(() => {
  setLocale("en-GB");
});

function kv(): {
  store: Map<string, string>;
  api: {
    getItem(k: string): string | null;
    setItem(k: string, v: string): void;
    removeItem(k: string): void;
  };
} {
  const store = new Map<string, string>();
  return {
    store,
    api: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, v);
      },
      removeItem: (k) => {
        store.delete(k);
      },
    },
  };
}

describe("server connection settings", () => {
  it("round-trips the server address and token, and forgets them again", () => {
    const { api, store } = kv();
    assert.equal(loadSyncConfig(api), undefined);
    saveSyncConfig(api, { url: "http://localhost:8080", token: "tok" });
    assert.deepEqual(loadSyncConfig(api), { url: "http://localhost:8080", token: "tok" });
    saveSyncConfig(api, undefined);
    assert.equal(loadSyncConfig(api), undefined);
    assert.equal(store.size, 0);
  });

  it("ignores a damaged entry", () => {
    const { api } = kv();
    api.setItem(SYNC_KEY, "{nope");
    assert.equal(loadSyncConfig(api), undefined);
    api.setItem(SYNC_KEY, JSON.stringify({ url: "", token: "x" }));
    assert.equal(loadSyncConfig(api), undefined);
  });
});

describe("server settings in the UI", () => {
  it("shows the form when local and the address (never the token) when connected", () => {
    const local = syncHtml(undefined);
    assert.ok(local.includes('data-form="server"'));
    const remote = syncHtml({ url: "http://localhost:8080", token: "super-secret" });
    assert.ok(remote.includes("http://localhost:8080"));
    assert.ok(!remote.includes("super-secret"));
    assert.ok(remote.includes('data-action="server-pull"'));
    assert.ok(remote.includes('data-action="server-off"'));
  });
});
