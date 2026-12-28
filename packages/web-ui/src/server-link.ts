// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Keeps the garden in this browser and the one on the optional server the same, without losing either.
 *
 * The browser remembers which garden the server last confirmed (its revision and a fingerprint, see
 * `Agreed`). The stored garden differs from that exactly when there are changes to send, so nothing has
 * to be marked when an edit is made, and a page that is closed at any moment knows it when it starts
 * again. Saves go one at a time and always send the newest garden. When the server has something else
 * than what was agreed:
 *   - it is what this browser sent (another tab did, or the answer was lost): carry on from there;
 *   - nothing changed here: take the server's garden;
 *   - both changed: ask, and send and replace nothing until there is an answer.
 *
 * The record is shared by all tabs, like the garden itself. Kept out of `app.ts` (which needs a page)
 * so it can be tested.
 */
import type { Backend, BackendFailure } from "@green-garden/client";
import { emptyData, type AppData, type KeyValue } from "@green-garden/storage";
import { fingerprint } from "./fingerprint.ts";

export const AGREED_KEY = "green-garden-server-agreed";
/** Sends that may have arrived although no answer came; more than this many are not remembered. */
const SENT_KEPT = 20;

/** What this browser and the server last had in common. */
interface Agreed {
  readonly url: string;
  readonly revision: number;
  /** Fingerprint of the garden at that revision. */
  readonly garden: string;
  /** Fingerprints of gardens sent since, oldest first, whose answer has not come. */
  readonly sent: readonly string[];
}

function parseAgreed(text: string | null, url: string): Agreed | undefined {
  let o: unknown;
  try {
    o = JSON.parse(text ?? "null");
  } catch {
    return undefined;
  }
  if (typeof o !== "object" || o === null) return undefined;
  const { url: at, revision, garden, sent } = o as Record<string, unknown>;
  if (at !== url || typeof revision !== "number" || typeof garden !== "string") return undefined;
  const list = Array.isArray(sent) ? (sent as unknown[]) : [];
  return { url, revision, garden, sent: list.filter((x) => typeof x === "string") };
}

/**
 * The record only means something while the stored garden comes from the one it describes. When that
 * garden is gone or is replaced unread, an empty one in its place would look like a change made here
 * and be sent; without the record the server is met as if for the first time.
 */
export function forgetAgreed(kv: KeyValue): void {
  try {
    kv.removeItem?.(AGREED_KEY);
  } catch {
    // storage was taken away
  }
}

/** The garden to send. `stored`: it is what the browser's storage has, not only the page. */
export interface LocalGarden {
  readonly data: AppData;
  readonly stored: boolean;
}

export interface LinkPage {
  /** The newest garden of this browser; undefined while there is none that may be sent. */
  local(): LocalGarden | undefined;
  /**
   * Shows and stores the server's garden; nothing is lost by it. False: not now, ask again later, which
   * is no answer when the person `asked` for it.
   */
  take(garden: AppData, asked: boolean): boolean;
  /** The same, but keeps a copy of this browser's garden. False: no room, and nothing changed. */
  takeKeeping(garden: AppData): boolean;
  /** Keeps a copy of a garden that is not used. False: no room, and nothing changed. */
  keepAside(garden: AppData): boolean;
  /** `waiting`, `problem` or `question` changed. */
  changed(): void;
  /** The server had no garden yet and now has this one. */
  uploaded(): void;
}

export interface Question {
  readonly theirs: AppData;
  readonly revision: number;
}

export type Choice = "mine" | "theirs";

export class ServerLink {
  /** Why the server could not be used the last time; undefined when it worked. */
  problem: BackendFailure | undefined;
  /** There are changes the server does not have, as far as is known. */
  waiting = false;
  /** Both sides changed, and the person has not chosen yet. */
  question: Question | undefined;

  private readonly backend: Backend;
  private readonly kv: KeyValue;
  private readonly url: string;
  private readonly page: LinkPage;
  private agreed: Agreed | undefined;
  /** The stored record as last read or written here: when it differs, another tab wrote it. */
  private seen: string | null | undefined;
  /**
   * Gardens of this browser that other tabs' records spoke of, oldest first. Two tabs that write at the
   * same moment replace each other's record, so the stored one may not have them all.
   */
  private heard: readonly string[] = [];
  /** This page has compared its garden with the server's. */
  private met = false;
  private again = false;
  /** The person asked for the server's garden, see `load`. */
  private wanted = false;
  private running: Promise<void> | undefined;
  private stopped = false;
  private uploading = false;

  constructor(backend: Backend, kv: KeyValue, url: string, page: LinkPage) {
    this.backend = backend;
    this.kv = kv;
    this.url = url;
    this.page = page;
  }

  /** The person chose another place for the data: answers still under way are ignored. */
  stop(): void {
    this.stopped = true;
  }

  /** Brings both sides together; also called after every change. Settles when there is no more to do. */
  sync(): Promise<void> {
    this.again = true;
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** For a timer, or when the network is back: tries again if the last time did not finish. */
  async retry(): Promise<void> {
    if (this.problem !== undefined || !this.met) await this.sync();
  }

  /** What another tab just wrote as the record (null: removed it), which may be replaced already. */
  learn(record: string | null): void {
    const theirs = parseAgreed(record, this.url);
    if (theirs === undefined) this.heard = [];
    else this.hear(theirs);
  }

  /** What was sent before the agreed garden is settled, as in `agree`. */
  private hear({ garden, sent }: Agreed): void {
    const later = this.heard.slice(this.heard.lastIndexOf(garden) + 1);
    this.heard = [...new Set([...later, garden, ...sent])].slice(-SENT_KEPT);
  }

  /** Another tab wrote the record: it may have answered the question. */
  async otherTab(): Promise<void> {
    if (this.question === undefined || !this.wroteElsewhere()) return;
    this.askAgain();
    await this.sync();
  }

  /** The person asks for the server's garden: changes here that were not sent are asked about first. */
  load(): Promise<void> {
    this.wanted = true;
    return this.sync();
  }

  /** Before the person replaces a stored garden that was not read whole, see `forgetAgreed`. */
  forget(): void {
    forgetAgreed(this.kv);
    this.agreed = undefined;
    this.heard = [];
    this.seen = this.stored();
    this.askAgain();
  }

  /** The answer to `question`. False: no room for the copy of the other garden, and nothing changed. */
  choose(choice: Choice): boolean {
    const q = this.question;
    if (q === undefined) return true;
    if (this.wroteElsewhere()) {
      void this.otherTab();
      return true;
    }
    const kept =
      choice === "mine" ? this.page.keepAside(q.theirs) : this.page.takeKeeping(q.theirs);
    if (!kept) return false;
    this.question = undefined;
    // With "mine" there is now a difference from what was agreed, and `sync` sends it.
    this.agree(q.revision, fingerprint(q.theirs));
    this.page.changed();
    void this.sync();
    return true;
  }

  /** This browser's garden, to describe it next to the server's. */
  mine(): AppData | undefined {
    return this.page.local()?.data;
  }

  private askAgain(): void {
    this.question = undefined;
    this.met = false;
    this.page.changed();
  }

  private stored(): string | null {
    try {
      return this.kv.getItem(AGREED_KEY);
    } catch {
      return this.seen ?? null;
    }
  }

  private wroteElsewhere(): boolean {
    return this.stored() !== this.seen;
  }

  private read(): Agreed | undefined {
    const text = this.stored();
    if (text !== this.seen) {
      this.seen = text;
      this.agreed = parseAgreed(text, this.url);
    }
    return this.agreed;
  }

  /**
   * `persist` only while the stored garden comes from this one: otherwise the next start would take an
   * older stored garden for a change made on top of it.
   */
  private write(next: Agreed, persist: boolean): void {
    this.agreed = next;
    if (!persist) return;
    const text = JSON.stringify(next);
    if (text === this.seen) return;
    try {
      this.kv.setItem(AGREED_KEY, text);
      this.seen = text;
    } catch {
      // no room: this page still knows; after a reload the person may be asked once more
    }
  }

  private agree(revision: number, garden: string): void {
    const sent = this.read()?.sent ?? [];
    // What was sent before this one is settled; what another tab sent after it is not.
    const rest = sent.slice(sent.lastIndexOf(garden) + 1);
    const next = { url: this.url, revision, garden, sent: rest };
    this.write(next, this.page.local()?.stored === true);
    this.heard = this.heard.slice(this.heard.lastIndexOf(garden) + 1);
  }

  private async run(): Promise<void> {
    while (this.again && !this.stopped) {
      this.again = false;
      while (await this.step());
    }
    if (!this.stopped) this.page.changed();
  }

  private halted(): boolean {
    return this.stopped || this.question !== undefined;
  }

  /** One exchange with the server. True when there is more to do. */
  private async step(): Promise<boolean> {
    if (this.halted()) return false;
    const mine = this.page.local();
    if (mine === undefined) return false;
    const agreed = this.read();
    if (agreed === undefined || !this.met || this.wanted) return this.meet();
    const here = fingerprint(mine.data);
    if (mine.stored) this.write(agreed, true);
    this.waiting = here !== agreed.garden;
    if (!this.waiting) {
      this.problem = undefined;
      return false;
    }
    const sent = [...agreed.sent.filter((x) => x !== here), here].slice(-SENT_KEPT);
    this.write({ ...agreed, sent }, mine.stored);
    const r = await this.backend.save(mine.data, agreed.revision);
    if (this.halted()) return false;
    if (r.ok) {
      if (this.uploading) this.page.uploaded();
      this.uploading = false;
      const now = this.read();
      // Another tab may have saved after this one, and have its answer already.
      if (now !== undefined && now.revision > r.revision) return true;
      // The record was forgotten meanwhile: what is stored now need not come from what was sent.
      if (now?.sent.includes(here) !== true) return this.meet();
      this.agree(r.revision, here);
      return true;
    }
    if (r.reason === "conflict") return this.meet();
    this.problem = r.reason;
    return false;
  }

  /** Compares both gardens and decides. True when this browser's is to be sent. */
  private async meet(): Promise<boolean> {
    const asked = this.wanted;
    this.wanted = false;
    const r = await this.backend.load();
    if (this.halted()) return false;
    // Read after the answer: the person may have gone on meanwhile.
    const mine = this.page.local();
    if (mine === undefined) return false;
    const agreed = this.read();
    const here = fingerprint(mine.data);
    if (!r.ok) {
      this.problem = r.reason;
      this.waiting = agreed !== undefined && here !== agreed.garden;
      return false;
    }
    this.met = true;
    this.problem = undefined;
    const theirs = fingerprint(r.data);
    if (here === theirs) {
      this.waiting = false;
      if (asked) this.page.take(r.data, true);
      this.agree(r.revision, theirs);
      return false;
    }
    const nothingThere = r.revision === 0;
    const ours =
      agreed !== undefined && [agreed.garden, ...agreed.sent, ...this.heard].includes(theirs);
    if (nothingThere || (ours && !asked)) {
      this.uploading = nothingThere;
      this.agree(r.revision, theirs);
      return true;
    }
    // A server that went back to an older revision (a restored backup) is not simply newer.
    const nothingHere =
      agreed === undefined
        ? here === fingerprint(emptyData())
        : here === agreed.garden && (asked || r.revision >= agreed.revision);
    if (nothingHere) {
      this.waiting = false;
      if (this.page.take(r.data, asked)) this.agree(r.revision, theirs);
      else this.met = false;
      return false;
    }
    this.waiting = true;
    this.question = { theirs: r.data, revision: r.revision };
    return false;
  }
}
