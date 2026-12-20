// Dates on invoices are calendar dates with no zone, so they are handled as
// "YYYY-MM-DD" strings and only converted to instants at the edges.

const DAY_MS = 86_400_000;

// Saudi Arabia's weekend is Friday-Saturday. The UAE moved to Saturday-Sunday in 2022.
const WEEKEND_DAYS: Record<string, number[]> = { SA: [5, 6] };
const DEFAULT_WEEKEND = [0, 6];

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/** The calendar date of an instant in a time zone, e.g. 21:30Z on the 20th is the 21st in Riyadh. */
export function localDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The instant a calendar day starts in a time zone, e.g. 2026-12-20 in Riyadh is 21:00Z on the 19th. */
export function startOfDay(date: string, timeZone: string): Date {
  const guess = new Date(`${date}T00:00:00Z`);
  // The zone's offset at the guessed instant; correct for every zone that does not
  // change its clocks within a few hours of midnight, which covers the ones clerk uses.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(guess);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const local = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return new Date(guess.getTime() - (local - guess.getTime()));
}

export function addDays(date: string, days: number): string {
  const t = new Date(`${date}T00:00:00Z`).getTime() + days * DAY_MS;
  return new Date(t).toISOString().slice(0, 10);
}

export function isBusinessDay(date: string, country: string): boolean {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return !(WEEKEND_DAYS[country] ?? DEFAULT_WEEKEND).includes(weekday);
}

/** The given date if it is a business day in the country, otherwise the next one. */
export function nextBusinessDay(date: string, country: string): string {
  let d = date;
  while (!isBusinessDay(d, country)) d = addDays(d, 1);
  return d;
}

export function daysBetween(from: string, to: string): number {
  return Math.round(
    (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / DAY_MS,
  );
}
