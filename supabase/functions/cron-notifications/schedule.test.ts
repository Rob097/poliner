import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dedupKey,
  hourSlot,
  isDailyTimeDue,
  isReminderDue,
  italyClock,
  pickUnsent,
  reminderRefId,
} from "./schedule.ts";

// December: Italy is UTC+1. July: UTC+2.
const winter = (hhmm: string) => new Date(`2026-12-01T${hhmm}:00+01:00`);
const summer = (hhmm: string) => new Date(`2026-07-01T${hhmm}:00+02:00`);

const REMINDER_MAX_DELAY_HOURS = 12;
const DAILY_MAX_DELAY_MINUTES = 120;

interface Reminder {
  noteId: string;
  at: string;
}

/** One cron run for reminders: due ones, minus the ones already sent. */
function reminderRun(now: Date, reminders: Reminder[], sent: Set<string>): string[] {
  const candidates = reminders
    .filter((r) => isReminderDue(new Date(r.at), now, REMINDER_MAX_DELAY_HOURS))
    .map((r) => ({
      userId: "user-1",
      category: "promemoria",
      refId: reminderRefId(r.noteId, r.at),
    }));
  const toSend = pickUnsent(candidates, sent);
  for (const candidate of toSend) sent.add(dedupKey(candidate));
  return toSend.map((candidate) => candidate.refId);
}

/** One cron run for a daily time-of-day notification (meteo, sunset). */
function dailyRun(now: Date, scheduledTime: string, sent: Set<string>): boolean {
  const clock = italyClock(now);
  if (!isDailyTimeDue(scheduledTime, clock, DAILY_MAX_DELAY_MINUTES)) return false;
  const candidate = { userId: "user-1", category: "meteo", refId: `pollaio-1-${clock.date}` };
  const toSend = pickUnsent([candidate], sent);
  for (const c of toSend) sent.add(dedupKey(c));
  return toSend.length === 1;
}

/** In-memory copy of public.cron_claim_slot: true only for a newer slot. */
function fakeClaimer() {
  let lastSlot: Date | null = null;
  return (now: Date): boolean => {
    const slot = hourSlot(now);
    if (lastSlot !== null && lastSlot >= slot) return false;
    lastSlot = slot;
    return true;
  };
}

describe("italyClock", () => {
  it("converts to Italian time in winter and summer", () => {
    assert.deepEqual(italyClock(new Date("2026-12-01T06:32:00Z")), {
      date: "2026-12-01",
      time: "07:32",
    });
    assert.deepEqual(italyClock(new Date("2026-07-01T05:32:00Z")), {
      date: "2026-07-01",
      time: "07:32",
    });
  });

  it("uses the Italian date around midnight and never prints 24:xx", () => {
    assert.deepEqual(italyClock(new Date("2026-11-30T23:03:00Z")), {
      date: "2026-12-01",
      time: "00:03",
    });
  });
});

describe("reminders", () => {
  const reminder: Reminder = { noteId: "note-1", at: winter("07:32").toISOString() };

  it("a 07:32 reminder is sent by the 07:35 run, only once", () => {
    const sent = new Set<string>();
    assert.deepEqual(reminderRun(winter("07:30"), [reminder], sent), []);
    assert.deepEqual(reminderRun(winter("07:35"), [reminder], sent), [
      reminderRefId("note-1", reminder.at),
    ]);
    assert.deepEqual(reminderRun(winter("07:40"), [reminder], sent), []);
    assert.deepEqual(reminderRun(winter("08:00"), [reminder], sent), []);
  });

  it("no double send on two consecutive runs, even with a 1 minute cadence", () => {
    const sent = new Set<string>();
    const sends = ["07:32", "07:33", "07:34"].flatMap((t) =>
      reminderRun(winter(t), [reminder], sent)
    );
    assert.equal(sends.length, 1);
  });

  it("catch-up limit: after a long stop old reminders are not sent", () => {
    // 12 hours late: still sent.
    assert.equal(isReminderDue(winter("07:32"), winter("19:32"), REMINDER_MAX_DELAY_HOURS), true);
    // A day late: dropped, no burst of old notifications.
    const nextDay = new Date(winter("07:35").getTime() + 24 * 60 * 60 * 1000);
    assert.deepEqual(reminderRun(nextDay, [reminder], new Set()), []);
  });

  it("a reminder moved to a new time is a new occurrence", () => {
    const sent = new Set<string>();
    reminderRun(winter("07:35"), [reminder], sent);
    const moved: Reminder = { noteId: "note-1", at: winter("18:00").toISOString() };
    assert.equal(reminderRun(winter("18:00"), [moved], sent).length, 1);
  });

  it("the reference does not depend on the timestamp format", () => {
    assert.equal(
      reminderRefId("n", "2026-12-01T06:32:00+00:00"),
      reminderRefId("n", "2026-12-01T07:32:00.000+01:00"),
    );
  });
});

describe("daily times (meteo, sunset)", () => {
  it("is due from the scheduled time up to the catch-up limit", () => {
    const at = (t: string) => isDailyTimeDue("20:00", italyClock(winter(t)), DAILY_MAX_DELAY_MINUTES);
    assert.equal(at("19:55"), false);
    assert.equal(at("20:00"), true);
    assert.equal(at("20:03"), true);
    assert.equal(at("22:00"), true);
    assert.equal(at("22:05"), false);
  });

  it("accepts HH:MM:SS from Postgres time columns", () => {
    assert.equal(isDailyTimeDue("20:00:00", italyClock(winter("20:05")), 120), true);
  });

  it("a 16:43 sunset is sent by the 16:45 run (exact minute match missed it)", () => {
    const sent = new Set<string>();
    assert.equal(dailyRun(winter("16:40"), "16:43", sent), false);
    assert.equal(dailyRun(winter("16:45"), "16:43", sent), true);
    assert.equal(dailyRun(winter("16:50"), "16:43", sent), false);
  });

  it("works the same in summer time", () => {
    assert.equal(isDailyTimeDue("20:00", italyClock(summer("20:05")), 120), true);
    assert.equal(isDailyTimeDue("20:00", italyClock(summer("19:55")), 120), false);
  });

  it("the next day is a new occurrence", () => {
    const sent = new Set<string>();
    assert.equal(dailyRun(winter("20:00"), "20:00", sent), true);
    const nextDay = new Date(winter("20:00").getTime() + 24 * 60 * 60 * 1000);
    assert.equal(dailyRun(nextDay, "20:00", sent), true);
  });
});

describe("hourly sweep", () => {
  it("the slot is the start of the hour", () => {
    assert.equal(hourSlot(winter("10:03")).toISOString(), winter("10:00").toISOString());
    assert.equal(hourSlot(winter("10:59")).toISOString(), winter("10:00").toISOString());
    assert.equal(hourSlot(winter("11:00")).toISOString(), winter("11:00").toISOString());
  });

  it("runs on the first run of the hour, even at minute 03", () => {
    const claim = fakeClaimer();
    assert.equal(claim(winter("09:05")), true);
    assert.equal(claim(winter("10:03")), true);
    assert.equal(claim(winter("10:08")), false);
    assert.equal(claim(winter("10:58")), false);
    assert.equal(claim(winter("11:00")), true);
  });

  it("an hour with a missed first run still gets its sweep", () => {
    const claim = fakeClaimer();
    assert.equal(claim(winter("10:00")), true);
    // The 11:00 and 11:05 runs failed: 11:10 is the first useful run.
    assert.equal(claim(winter("11:10")), true);
    assert.equal(claim(winter("11:15")), false);
  });
});

describe("pickUnsent", () => {
  it("drops keys already sent and duplicates in the same run", () => {
    const a = { userId: "u1", category: "meteo", refId: "p1-2026-12-02" };
    const b = { userId: "u2", category: "meteo", refId: "p1-2026-12-02" };
    const sent = new Set([dedupKey(a)]);
    assert.deepEqual(pickUnsent([a, b, { ...b }], sent), [b]);
  });
});
