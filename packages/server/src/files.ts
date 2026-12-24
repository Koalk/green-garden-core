// SPDX-License-Identifier: AGPL-3.0-only

/**
 * One JSON file per space under the data directory. The file holds the revision counter, the
 * calendar feed token and the AppData in the X5 export format. Writes go to a temp file first and are
 * renamed into place, so a crash never leaves half a file; writes are serialised so the revision
 * check and the write cannot interleave.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FORMAT, brokenList } from "@green-garden/storage";
import { parseReminderState, type ReminderState } from "./reminders.ts";

export interface SpaceFile {
  readonly revision: number;
  /** Secret in the subscribable calendar URL; absent until first asked for. */
  readonly feedToken?: string;
  /** The AppData as an X5 export object. */
  readonly data: unknown;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function validSpaceName(name: string): boolean {
  return NAME.test(name);
}

/**
 * A space file exists (or may exist) but could not be read. Never treat it as "no file": the next write
 * would replace a garden that is still there.
 */
export class UnreadableSpaceError extends Error {
  constructor(name: string, why: string, options?: ErrorOptions) {
    super(`the file of space "${name}" cannot be read: ${why}`, options);
    this.name = "UnreadableSpaceError";
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isMissing(e: unknown): boolean {
  return isObj(e) && e["code"] === "ENOENT";
}

export class SpaceFiles {
  private readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(dir: string) {
    this.dir = dir;
  }

  private path(name: string): string {
    return join(this.dir, `${name}.json`);
  }

  /** The space, or undefined when it has no file yet; throws `UnreadableSpaceError` for anything else. */
  async read(name: string): Promise<SpaceFile | undefined> {
    let text: string;
    try {
      text = await readFile(this.path(name), "utf8");
    } catch (e) {
      if (isMissing(e)) return undefined;
      const code = isObj(e) && typeof e["code"] === "string" ? e["code"] : "read error";
      throw new UnreadableSpaceError(name, code, { cause: e });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new UnreadableSpaceError(name, "not valid JSON", { cause: e });
    }
    if (!isObj(raw)) throw new UnreadableSpaceError(name, "not a space file");
    const { revision, feedToken, data } = raw;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
      throw new UnreadableSpaceError(name, "no valid revision");
    }
    if (feedToken !== undefined && typeof feedToken !== "string") {
      throw new UnreadableSpaceError(name, "no valid feed token");
    }
    if (!isObj(data) || data["format"] !== FORMAT) {
      throw new UnreadableSpaceError(name, "its data is not an export");
    }
    const part = brokenList(data);
    if (part !== undefined) throw new UnreadableSpaceError(name, `${part} is not a list`);
    return { revision, ...(feedToken === undefined ? {} : { feedToken }), data };
  }

  /** The spaces that have a file; none when the data directory does not exist yet. */
  async names(): Promise<string[]> {
    try {
      return (await readdir(this.dir))
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -".json".length))
        .filter(validSpaceName);
    } catch (e) {
      if (isMissing(e)) return [];
      throw e;
    }
  }

  private async writeAtomic(file: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = join(this.dir, `.${file}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
      await rename(tmp, join(this.dir, file));
    } catch (e) {
      // A write that is tried again every minute must not leave a file each time.
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Reminder bookkeeping for a space, kept apart so sending an email never changes the data revision.
   * No file means nothing was sent yet. A file that cannot be read, or only in part, gives what is
   * usable plus the `problem`; it never throws, so it cannot stop the reminders.
   */
  async readState(name: string): Promise<{ state: ReminderState; problem?: string }> {
    let text: string;
    try {
      text = await readFile(join(this.dir, `${name}.reminders.json`), "utf8");
    } catch (e) {
      if (isMissing(e)) return { state: { sent: {} } };
      const code = isObj(e) && typeof e["code"] === "string" ? e["code"] : "read error";
      return { state: { sent: {} }, problem: `the reminder record cannot be read (${code})` };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const { state, damaged } = parseReminderState(raw);
    return damaged ? { state, problem: "the reminder record is damaged" } : { state };
  }

  async writeState(name: string, state: ReminderState): Promise<void> {
    await this.writeAtomic(`${name}.reminders.json`, state);
  }

  /** Runs `fn` after every earlier `update`; whatever it returns is written (undefined writes nothing). */
  update<T>(
    name: string,
    fn: (current: SpaceFile | undefined) => { file?: SpaceFile; result: T },
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const out = fn(await this.read(name));
      if (out.file !== undefined) {
        await this.writeAtomic(`${name}.json`, out.file);
      }
      return out.result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export function newFeedToken(): string {
  return randomBytes(24).toString("base64url");
}
