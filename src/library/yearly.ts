import { InputError } from "../errors.js";
import { type TakenRange, zonedToUtc } from "./dates.js";

/** Where `everyYear` starts without `taken.from`: before nearly any dated photo. */
const FIRST_YEAR = 1900;
/** Each year is one more condition for Immich, so their number is bounded. */
const MAX_YEARS = 200;
const EVERY_YEAR = /^(\d{2})(?:-(\d{2}))?(?:\.\.(\d{2})(?:-(\d{2}))?)?$/;

export interface YearlyRanges {
  /** One range per year, oldest first. */
  ranges: { gte: string; lt: string }[];
  /** The years in which the first and the last of them start. */
  firstYear: number;
  lastYear: number;
}

/**
 * The same days in every year: "12-25", "07" (all of July) or "12-24..01-02", which runs into the
 * next year. Days are calendar days in the configured zone, as in `takenRange`, whose result is
 * passed as `bounds`: years outside it are left out. In a year without February 29, a range that
 * starts there starts on March 1 and one that ends there ends on the 28th, so the day alone
 * matches leap years only.
 */
export function yearlyRanges(
  everyYear: string,
  bounds: TakenRange | undefined,
  timeZone: string,
  now = new Date(),
): YearlyRanges {
  const bad = (why: string) =>
    new InputError(
      `taken.everyYear "${everyYear}" ${why}. Use a day (12-25, month first), a month (07) or a range (12-24..01-02).`,
    );
  const match = EVERY_YEAR.exec(everyYear.trim());
  if (!match) throw bad("is not a day of the year");
  const [, month, day, endMonth = month, endDay = match[3] ? undefined : day] = match;
  const from = { month: Number(month), day: Number(day ?? 1) };
  const to = { month: Number(endMonth), day: Number(endDay ?? 31) };
  // 2024 is a leap year, so February 29 passes.
  const exists = (at: typeof from) => {
    const last = at.month >= 1 && at.month <= 12 ? daysInMonth(2024, at.month) : 0;
    return at.day >= 1 && at.day <= last;
  };
  if (!exists(from) || !exists(endDay ? to : { ...to, day: 1 })) throw bad("has no such day");
  if (from.month === to.month && from.day > to.day) throw bad("ends before it starts");
  const yearsLater = to.month < from.month ? 1 : 0;

  const earliest = bounds?.gte ? Date.parse(bounds.gte) : undefined;
  const latest = bounds?.lt ?? bounds?.lte;
  // The first instant that is too late to start at.
  const tooLate = latest ? Date.parse(latest) + (bounds?.lt ? 0 : 1) : now.getTime() + 1;
  // A year of margin on each side: for a range that began the year before, and for the zone.
  let year = earliest === undefined ? FIRST_YEAR : new Date(earliest).getUTCFullYear() - 1;
  const lastYear = new Date(tooLate).getUTCFullYear() + 1;

  const years: number[] = [];
  const ranges: YearlyRanges["ranges"] = [];
  for (; year <= lastYear; year++) {
    const start = startOfDay(year, from.month, from.day, timeZone);
    const end = startOfDay(year + yearsLater, to.month, to.day + 1, timeZone);
    if (start >= end || start.getTime() >= tooLate) continue;
    if (earliest !== undefined && end.getTime() <= earliest) continue;
    if (years.length === MAX_YEARS) {
      throw new InputError(
        `taken.everyYear covers at most ${MAX_YEARS} years. Bring taken.from and taken.to closer together.`,
      );
    }
    years.push(year);
    ranges.push({ gte: start.toISOString(), lt: end.toISOString() });
  }
  if (years.length === 0) {
    throw new InputError(
      `taken.everyYear "${everyYear}" does not occur between taken.from (${FIRST_YEAR} if not given) and taken.to (today if not given).`,
    );
  }
  return { ranges, firstYear: years[0], lastYear: years[years.length - 1] };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Local midnight of a day; a day past the end of its month is the first of the next one. */
function startOfDay(year: number, month: number, day: number, timeZone: string): Date {
  if (day <= daysInMonth(year, month)) return zonedToUtc(year, month, day, timeZone);
  return month === 12
    ? zonedToUtc(year + 1, 1, 1, timeZone)
    : zonedToUtc(year, month + 1, 1, timeZone);
}
