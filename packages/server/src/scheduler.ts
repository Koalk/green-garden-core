// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The impure shell around the reminder core: reads each space, asks the core what is due, sends
 * through a `MailTransport` and records it. Clock and transport are injected, so tests drive it with a
 * fixed `now` and a fake transport. Reminder state lives beside the space file and never touches the
 * data revision.
 *
 * One mail a day: ticks never overlap, and what was sent is also kept in memory, so a record that cannot
 * be written does not repeat the mail. The record is written after the mail, never before: a crash
 * between the two repeats a mail, the other order would lose one without a trace.
 */
import { importData, type ReminderSettings } from "@green-garden/storage";
import { localDate, localMinutes } from "./clock.ts";
import type { SpaceFiles } from "./files.ts";
import type { MailMessage, MailTransport } from "./mail.ts";
import { dueReminder, recordSent, type ReminderState } from "./reminders.ts";

export interface TickDeps {
  readonly files: SpaceFiles;
  /** The SMTP password from the server's environment. */
  readonly password: string;
  readonly makeTransport: (smtp: ReminderSettings["smtp"], password: string) => MailTransport;
  /** Gives up on a mail server that never answers, so one stuck send cannot stop all later ones. */
  readonly sendTimeoutMs?: number;
}

export interface TickResult {
  readonly sent: readonly { readonly space: string; readonly plantIds: readonly string[] }[];
  readonly errors: readonly string[];
}

/** What this process knows about a space's reminders, for when the file cannot say. */
interface Known {
  readonly state: ReminderState;
  /** The state is newer than the file: writing it failed. */
  readonly unsaved: boolean;
}

/** Longer than a slow but working mail server needs; the socket has its own, shorter idle timeout. */
const SEND_TIMEOUT_MS = 5 * 60_000;

const reason = (e: unknown, fallback: string): string =>
  e instanceof Error ? e.message : fallback;

async function sendWithin(ms: number, transport: MailTransport, mail: MailMessage): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("no answer from the mail server"));
    }, ms);
  });
  try {
    await Promise.race([transport.send(mail), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The reminder run of one server process. Call the returned function every minute; a call while the
 * previous one is still busy does nothing, the next one catches up.
 */
export function createReminderTick(deps: TickDeps): (now: Date) => Promise<TickResult> {
  const { files, password, makeTransport, sendTimeoutMs = SEND_TIMEOUT_MS } = deps;
  const known = new Map<string, Known>();
  const reported = new Map<string, string>();
  let busy = false;

  /** Writes the record; a failure keeps it in memory for the next tick to try again. */
  async function save(space: string, state: ReminderState): Promise<string | undefined> {
    try {
      await files.writeState(space, state);
      known.set(space, { state, unsaved: false });
      return undefined;
    } catch (e) {
      known.set(space, { state, unsaved: true });
      return reason(e, "write failed");
    }
  }

  async function currentState(space: string, errors: string[]): Promise<ReminderState> {
    const memory = known.get(space);
    if (memory?.unsaved === true) {
      await save(space, memory.state);
      return memory.state;
    }
    const { state, problem } = await files.readState(space);
    if (problem === undefined) {
      reported.delete(space);
      known.set(space, { state, unsaved: false });
      return state;
    }
    if (reported.get(space) !== problem) {
      reported.set(space, problem);
      errors.push(`${space}: ${problem}`);
    }
    return memory?.state ?? state;
  }

  async function runSpace(
    space: string,
    now: Date,
    sent: { space: string; plantIds: readonly string[] }[],
    errors: string[],
  ): Promise<void> {
    const file = await files.read(space);
    if (file === undefined) return;
    const data = importData(JSON.stringify(file.data)).data;
    const settings = data.settings.reminders;
    if (settings === undefined) return;
    const state = await currentState(space, errors);
    const today = localDate(now);
    const due = dueReminder({ data, today, minutes: localMinutes(now), state });
    if (due === undefined) return;
    const n = due.names.length;
    await sendWithin(sendTimeoutMs, makeTransport(settings.smtp, password), {
      to: settings.email,
      from: settings.smtp.from ?? settings.smtp.user ?? settings.email,
      subject: `Water ${String(n)} ${n === 1 ? "plant" : "plants"} today`,
      text: `Water today:\n${due.names.map((x) => `- ${x}`).join("\n")}\n`,
    });
    sent.push({ space, plantIds: due.plantIds });
    const failed = await save(space, recordSent(state, due.plantIds, today));
    if (failed !== undefined) {
      errors.push(
        `${space}: the mail went out, but its record could not be saved (${failed}); ` +
          "trying again every minute, a restart before that can repeat the mail",
      );
    }
  }

  return async (now) => {
    const sent: { space: string; plantIds: readonly string[] }[] = [];
    const errors: string[] = [];
    if (busy) return { sent, errors };
    busy = true;
    try {
      for (const space of await files.names()) {
        try {
          await runSpace(space, now, sent, errors);
        } catch (e) {
          errors.push(`${space}: ${reason(e, "reminder failed")}`);
        }
      }
    } finally {
      busy = false;
    }
    return { sent, errors };
  };
}

/** Runs a tick every `intervalMs`; returns a function that stops it. Not unit-tested: it is a timer. */
export function startScheduler(
  deps: TickDeps,
  log: (line: string) => void,
  intervalMs = 60_000,
): () => void {
  const tick = createReminderTick(deps);
  const timer = setInterval(() => {
    tick(new Date()).then(
      (r) => {
        for (const s of r.sent)
          log(`reminder sent for ${s.space}: ${String(s.plantIds.length)} plants`);
        for (const e of r.errors) log(`reminder problem: ${e}`);
      },
      (e: unknown) => {
        log(`reminder tick failed: ${reason(e, "unknown error")}`);
      },
    );
  }, intervalMs);
  return () => {
    clearInterval(timer);
  };
}
