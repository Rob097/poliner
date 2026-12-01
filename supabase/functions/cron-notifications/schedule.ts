// Pure scheduling helpers for cron-notifications.
//
// Rule for every notification: it is sent when its time has passed (within a
// catch-up limit) and it was not sent yet for that occurrence. This does not
// depend on how often the cron runs: with a 1, 5 or 10 minute cadence the
// first run after the scheduled time sends it, the dedup stops the others.
//
// No Deno or Supabase imports here, so the tests can run with `node --test`.

export const ITALY_TIME_ZONE = "Europe/Rome";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export interface ItalyClock {
  /** Italian calendar date, YYYY-MM-DD. */
  date: string;
  /** Italian wall-clock time, HH:MM. */
  time: string;
}

const italyFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: ITALY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function italyClock(now: Date): ItalyClock {
  const parts = new Map(
    italyFormatter.formatToParts(now).map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`,
    time: `${parts.get("hour")}:${parts.get("minute")}`,
  };
}

/** "HH:MM" or "HH:MM:SS" → minutes after midnight. */
export function minutesOfDay(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

/**
 * A daily time (Italian wall clock) is due when it has been reached today and
 * is at most `maxDelayMinutes` old. Only the same Italian day counts: a time
 * after the last run of the day (23:55 with a 5 minute cron) is never due.
 */
export function isDailyTimeDue(
  scheduledTime: string,
  clock: ItalyClock,
  maxDelayMinutes: number,
): boolean {
  const delay = minutesOfDay(clock.time) - minutesOfDay(scheduledTime);
  return delay >= 0 && delay <= maxDelayMinutes;
}

/** Reminder times that are due now: from `now - maxDelayHours` up to `now`. */
export function reminderWindow(
  now: Date,
  maxDelayHours: number,
): { from: Date; to: Date } {
  return { from: new Date(now.getTime() - maxDelayHours * HOUR_MS), to: now };
}

export function isReminderDue(
  reminderAt: Date,
  now: Date,
  maxDelayHours: number,
): boolean {
  const { from, to } = reminderWindow(now, maxDelayHours);
  return reminderAt >= from && reminderAt <= to;
}

/**
 * Dedup reference of a reminder. It includes the reminder time, so a note
 * whose reminder is moved to a new date gets a new occurrence.
 */
export function reminderRefId(noteId: string, reminderAt: string): string {
  return `${noteId}@${new Date(reminderAt).toISOString()}`;
}

/**
 * Start of the hour that contains `now`. Italian offsets are whole hours, so
 * this is also the start of the Italian hour. The hourly sweep claims this
 * slot (public.cron_claim_slot): the first run of each hour gets it.
 */
export function hourSlot(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

export interface DedupKey {
  userId: string;
  category: string;
  refId: string;
}

export function dedupKey(key: DedupKey): string {
  return `${key.userId}|${key.category}|${key.refId}`;
}

/**
 * Keeps the candidates that were not sent yet. If the same key shows up more
 * than once in one run, only the first one is kept.
 */
export function pickUnsent<T extends DedupKey>(
  candidates: T[],
  alreadySent: ReadonlySet<string>,
): T[] {
  const seen = new Set(alreadySent);
  const result: T[] = [];
  for (const candidate of candidates) {
    const key = dedupKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}
