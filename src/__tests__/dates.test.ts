import { describe, expect, it } from "vitest";
import { InputError } from "../errors.js";
import { takenRange, wallClock, zonedToUtc } from "../library/dates.js";
import { yearlyRanges } from "../library/yearly.js";

const CHICAGO = "America/Chicago";

describe("zonedToUtc", () => {
  it("converts local midnight on both sides of DST", () => {
    expect(zonedToUtc(2024, 1, 15, CHICAGO).toISOString()).toBe("2024-01-15T06:00:00.000Z");
    expect(zonedToUtc(2024, 7, 15, CHICAGO).toISOString()).toBe("2024-07-15T05:00:00.000Z");
  });

  it("handles the DST transition days themselves", () => {
    // 2024-03-10: clocks jump 02:00 -> 03:00; midnight is still CST.
    expect(zonedToUtc(2024, 3, 10, CHICAGO).toISOString()).toBe("2024-03-10T06:00:00.000Z");
    expect(zonedToUtc(2024, 3, 11, CHICAGO).toISOString()).toBe("2024-03-11T05:00:00.000Z");
    // 2024-11-03: clocks fall back; midnight is still CDT.
    expect(zonedToUtc(2024, 11, 3, CHICAGO).toISOString()).toBe("2024-11-03T05:00:00.000Z");
    expect(zonedToUtc(2024, 11, 4, CHICAGO).toISOString()).toBe("2024-11-04T06:00:00.000Z");
  });

  it("is the identity in UTC and works east of it", () => {
    expect(zonedToUtc(2024, 6, 1, "UTC").toISOString()).toBe("2024-06-01T00:00:00.000Z");
    expect(zonedToUtc(2024, 6, 1, "Asia/Tokyo").toISOString()).toBe("2024-05-31T15:00:00.000Z");
  });
});

describe("takenRange", () => {
  it("is undefined when neither bound is given", () => {
    expect(takenRange(undefined, undefined, CHICAGO)).toBeUndefined();
    expect(takenRange("", "", CHICAGO)).toBeUndefined();
  });

  it("treats a bare year, month or day as a whole local period, both ends inclusive", () => {
    expect(takenRange("2024", "2024", CHICAGO)).toEqual({
      gte: "2024-01-01T06:00:00.000Z",
      lt: "2025-01-01T06:00:00.000Z",
    });
    expect(takenRange("2024-12", "2024-12", "UTC")).toEqual({
      gte: "2024-12-01T00:00:00.000Z",
      lt: "2025-01-01T00:00:00.000Z",
    });
    expect(takenRange("2024-02-29", "2024-02-29", "UTC")).toEqual({
      gte: "2024-02-29T00:00:00.000Z",
      lt: "2024-03-01T00:00:00.000Z",
    });
  });

  it("accepts open-ended ranges", () => {
    expect(takenRange("2024-06", undefined, "UTC")).toEqual({ gte: "2024-06-01T00:00:00.000Z" });
    expect(takenRange(undefined, "2024-06-30", "UTC")).toEqual({ lt: "2024-07-01T00:00:00.000Z" });
  });

  it("keeps an explicit offset and reads a bare timestamp in the configured zone", () => {
    expect(takenRange("2024-06-15T18:00:00Z", "2024-06-15T20:30:00+02:00", CHICAGO)).toEqual({
      gte: "2024-06-15T18:00:00.000Z",
      lte: "2024-06-15T18:30:00.000Z",
    });
    expect(takenRange("2024-06-15T18:00", undefined, CHICAGO)).toEqual({
      gte: "2024-06-15T23:00:00.000Z",
    });
  });

  it.each(["June 2024", "2024-13", "2024-02-30", "24-06-01", "2024/06/01", "yesterday", "0024"])(
    "rejects %s with a hint at the accepted forms",
    (value) => {
      expect(() => takenRange(value, undefined, "UTC")).toThrow(InputError);
      expect(() => takenRange(value, undefined, "UTC")).toThrow(/YYYY-MM-DD/);
    },
  );

  it("rejects an inverted range", () => {
    expect(() => takenRange("2025", "2024", "UTC")).toThrow("must be before");
  });
});

describe("yearlyRanges", () => {
  const NOW = new Date("2026-12-25T12:00:00Z");
  const yearly = (days: string, from?: string, to?: string, zone = "UTC", now = NOW) =>
    yearlyRanges(days, takenRange(from, to, zone), zone, now);
  const spans = (...args: Parameters<typeof yearly>) =>
    yearly(...args).ranges.map(({ gte, lt }) => `${gte.slice(0, 10)} ${lt.slice(0, 10)}`);

  it("covers every year from 1900 to today without bounds", () => {
    const { ranges, firstYear, lastYear } = yearly("12-25");
    expect(ranges).toHaveLength(127);
    expect([firstYear, lastYear]).toEqual([1900, 2026]);
    expect(ranges[126]).toEqual({
      gte: "2026-12-25T00:00:00.000Z",
      lt: "2026-12-26T00:00:00.000Z",
    });
    // The day has not come yet this year.
    expect(yearly("12-26").lastYear).toBe(2025);
  });

  it("takes a day, a month and a range of either", () => {
    expect(spans("07-04", "2024", "2025")).toEqual([
      "2024-07-04 2024-07-05",
      "2025-07-04 2025-07-05",
    ]);
    expect(spans("12", "2024", "2024")).toEqual(["2024-12-01 2025-01-01"]);
    expect(spans("12-24..12-31", "2024", "2024")).toEqual(["2024-12-24 2025-01-01"]);
    expect(spans("06..08-15", "2024", "2024")).toEqual(["2024-06-01 2024-08-16"]);
  });

  it("runs across New Year, from the year before the bounds when that reaches into them", () => {
    const { firstYear, lastYear } = yearly("12-24..01-02", "2018", "2019");
    expect(spans("12-24..01-02", "2018", "2019")).toEqual([
      "2017-12-24 2018-01-03",
      "2018-12-24 2019-01-03",
      "2019-12-24 2020-01-03",
    ]);
    expect([firstYear, lastYear]).toEqual([2017, 2019]);
  });

  it("leaves out years outside the bounds, to the day", () => {
    expect(spans("01-01", "2024", "2025")).toEqual([
      "2024-01-01 2024-01-02",
      "2025-01-01 2025-01-02",
    ]);
    expect(spans("07-04", "2023-07-05", "2025-07-03")).toEqual(["2024-07-04 2024-07-05"]);
  });

  it("finds February 29 in leap years only, and keeps ranges around it inside the month", () => {
    expect(spans("02-29", "2023", "2028")).toEqual([
      "2024-02-29 2024-03-01",
      "2028-02-29 2028-03-01",
    ]);
    expect(spans("02-20..02-29", "2023", "2024")).toEqual([
      "2023-02-20 2023-03-01",
      "2024-02-20 2024-03-01",
    ]);
    expect(spans("02-29..03-02", "2023", "2023")).toEqual(["2023-03-01 2023-03-03"]);
    expect(spans("02", "2023", "2023")).toEqual(["2023-02-01 2023-03-01"]);
  });

  it("uses calendar days of the configured zone, DST included", () => {
    expect(yearly("07-04", "2024", "2024", CHICAGO).ranges).toEqual([
      { gte: "2024-07-04T05:00:00.000Z", lt: "2024-07-05T05:00:00.000Z" },
    ]);
    expect(yearly("11-03", "2024", "2024", CHICAGO).ranges).toEqual([
      { gte: "2024-11-03T05:00:00.000Z", lt: "2024-11-04T06:00:00.000Z" },
    ]);
    // Still December 31 in Chicago, already January 1 in Tokyo.
    const now = new Date("2026-12-31T20:00:00Z");
    expect(yearly("01-01", undefined, undefined, CHICAGO, now).lastYear).toBe(2026);
    expect(yearly("01-01", undefined, undefined, "Asia/Tokyo", now).lastYear).toBe(2027);
  });

  it.each([
    "07/04",
    "Christmas",
    "7-4",
    "13",
    "00-10",
    "02-30",
    "04-31",
    "12-24..13",
    "2024-07-04",
  ])("rejects %s with a hint at the accepted forms", (value) => {
    expect(() => yearly(value)).toThrow(InputError);
    expect(() => yearly(value)).toThrow(/12-25, month first/);
  });

  it("rejects a reversed range within a month, bounds it never falls in, and too many years", () => {
    expect(() => yearly("07-10..07-04")).toThrow("ends before it starts");
    expect(() => yearly("02-29", "2023", "2023")).toThrow("does not occur between");
    expect(() => yearly("07-04", undefined, "1890")).toThrow("1900 if not given");
    expect(() => yearly("07-04", "1700")).toThrow("at most 200 years");
    expect(yearly("07-04", "1827").ranges).toHaveLength(200);
  });
});

describe("wallClock", () => {
  it("drops the misleading zone and the milliseconds", () => {
    expect(wallClock("2024-06-15T07:12:00.123Z")).toBe("2024-06-15T07:12:00");
    expect(wallClock("2024-06-15T07:12:00+00:00")).toBe("2024-06-15T07:12:00");
    expect(wallClock("2024-06-15T07:12:00")).toBe("2024-06-15T07:12:00");
  });
});
