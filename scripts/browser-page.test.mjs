// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectPage } from "./browser-page.mjs";

/** Stands in for the DevTools socket: answers the calls until told to stop, and can be dropped. */
class FakeSocket extends EventTarget {
  static last;
  answering = true;
  constructor() {
    super();
    FakeSocket.last = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  send(data) {
    if (!this.answering) return;
    const { id } = JSON.parse(data);
    const reply = new Event("message");
    reply.data = JSON.stringify({ id, result: {} });
    queueMicrotask(() => this.dispatchEvent(reply));
  }
  drop() {
    this.answering = false;
    this.dispatchEvent(new Event("close"));
  }
  close() {
    this.drop();
  }
}

const connect = async () => {
  const page = await connectPage("ws://unused", FakeSocket);
  return { page, socket: FakeSocket.last };
};
const CLOSED = /DevTools connection closed/;

test(
  "a call that is waiting fails when the DevTools socket closes",
  { timeout: 2000 },
  async () => {
    const { page, socket } = await connect();
    socket.answering = false;
    const call = page.send("Page.navigate", { url: "about:blank" });
    socket.drop();
    await assert.rejects(call, CLOSED);
  },
);

test("a call made after the socket closed fails at once", { timeout: 2000 }, async () => {
  const { page, socket } = await connect();
  socket.drop();
  await assert.rejects(page.send("Page.reload"), CLOSED);
  await assert.rejects(page.evalIn("1"), CLOSED);
});

test("until fails on a closed socket instead of answering false", { timeout: 2000 }, async () => {
  const { page, socket } = await connect();
  socket.answering = false;
  const waiting = page.until("false", 60000);
  socket.drop();
  await assert.rejects(waiting, CLOSED);
});
