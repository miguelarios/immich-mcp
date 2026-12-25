import { describe, expect, it } from "vitest";
import { ImmichClient } from "../immich/client.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { dispatchTool } from "../mcp/tools.js";
import { PHOTO_TOOLS } from "../tools/index.js";
import { BASE, IDS, TAGS, fakeImmich, stall } from "./fakeImmich.js";

const BUCKETS = "/api/timeline/buckets";

function setup(timeoutMs = 30_000) {
  const fake = fakeImmich();
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs }, fake.fetch);
  // A zone far from UTC: months must come out as Immich names them, not shifted.
  const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "Pacific/Auckland" });
  const queries = () =>
    fake.callsTo("GET", BUCKETS).map((call) => Object.fromEntries(call.search.entries()));
  return { fake, library, queries };
}

describe("countByDate", () => {
  it("counts every month in one request, oldest first", async () => {
    const { fake, library, queries } = setup();
    const result = await library.countByDate({ groupBy: "month" });
    expect(Object.entries(result.counts)).toEqual([
      ["2021-08", 2],
      ["2023-01", 7],
      ["2023-12", 5],
      ["2024-06", 30],
      ["2024-07", 4],
    ]);
    expect(result).toMatchObject({ total: 48, busiest: { period: "2024-06", count: 30 } });
    expect(result.applied).toEqual({});
    expect(queries()).toEqual([{ visibility: "timeline", withPartners: "true" }]);
    expect(fake.calls).toHaveLength(1);
  });

  it("adds months up to years", async () => {
    const { library } = setup();
    const result = await library.countByDate({ groupBy: "year" });
    expect(result.counts).toEqual({ "2021": 2, "2023": 12, "2024": 34 });
    expect(result).toMatchObject({ total: 48, busiest: { period: "2024", count: 34 } });
  });

  it("resolves the person, album and tag, and reports what they were", async () => {
    const { library, queries } = setup();
    const { applied } = await library.countByDate({
      groupBy: "year",
      person: "ada",
      album: "beach trip 2024",
      tag: "recetas",
    });
    expect(applied).toEqual({
      people: [{ id: IDS.ada, name: "Ada Lovelace" }],
      album: { id: IDS.trip, name: "Beach Trip 2024" },
      tags: [{ id: TAGS[3].id, name: "Recetas" }],
    });
    expect(queries()).toEqual([
      {
        visibility: "timeline",
        withPartners: "true",
        personId: IDS.ada,
        albumId: IDS.trip,
        tagId: TAGS[3].id,
      },
    ]);
  });

  it("leaves partners out for favorites, which Immich refuses to combine", async () => {
    const { library, queries } = setup();
    const { applied } = await library.countByDate({ groupBy: "year", favoritesOnly: true });
    expect(applied).toEqual({ favoritesOnly: true });
    expect(queries()).toEqual([{ visibility: "timeline", isFavorite: "true" }]);
  });

  it("narrows to whole years or months, both ends included", async () => {
    const { library } = setup();
    const months = async (taken: { from?: string; to?: string }) => {
      const { counts, total, applied } = await library.countByDate({ groupBy: "month", taken });
      return { months: Object.keys(counts), total, applied };
    };
    expect(await months({ from: "2023", to: "2023" })).toEqual({
      months: ["2023-01", "2023-12"],
      total: 12,
      applied: { months: { from: "2023-01", to: "2023-12" } },
    });
    expect((await months({ from: "2023-12", to: "2024-06" })).months).toEqual([
      "2023-12",
      "2024-06",
    ]);
    expect((await months({ to: "2022" })).months).toEqual(["2021-08"]);
  });

  it("refuses a range that ends before it starts, without asking Immich", async () => {
    const { fake, library } = setup();
    await expect(
      library.countByDate({ groupBy: "year", taken: { from: "2024", to: "2023-05" } }),
    ).rejects.toThrow("from (2024) must not be after to (2023-05)");
    expect(fake.calls).toHaveLength(0);
  });

  it("answers no photos as zero, with no busiest period", async () => {
    const { fake, library } = setup();
    fake.respond("GET", BUCKETS, () => new Response("[]"));
    expect(await library.countByDate({ groupBy: "month" })).toEqual({
      counts: {},
      total: 0,
      applied: {},
    });
  });

  it("lists at most 240 periods and says so, with total and busiest over all of them", async () => {
    const { fake, library } = setup();
    const months = Array.from({ length: 300 }, (_, i) => ({
      timeBucket: `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`,
      count: i === 0 ? 9 : 1,
    }));
    fake.respond("GET", BUCKETS, () => new Response(JSON.stringify(months.reverse())));
    const result = await library.countByDate({ groupBy: "month" });
    expect(Object.keys(result.counts)).toHaveLength(240);
    expect(Object.keys(result.counts)[0]).toBe("2005-01");
    expect(result).toMatchObject({ total: 308, busiest: { period: "2000-01", count: 9 } });
    expect(result.countsNote).toContain("60 earlier periods are not listed");
  });
});

describe("count_photos_by_date failures", () => {
  const call = (library: PhotoLibrary, args: Record<string, unknown>) =>
    dispatchTool(PHOTO_TOOLS, "count_photos_by_date", args, library).then((result) => ({
      isError: result.isError,
      ...JSON.parse((result.content as Array<{ text: string }>)[0].text),
    }));

  it("does not count everything when a name is unknown", async () => {
    const { fake, library } = setup();
    expect(await call(library, { groupBy: "year", person: "Nobody" })).toMatchObject({
      isError: true,
      error: "NOT_FOUND",
    });
    expect(fake.callsTo("GET", BUCKETS)).toHaveLength(0);
  });

  it("reports a lost connection and a hang as retryable, and works on the next call", async () => {
    const { fake, library } = setup(20);
    fake.respond("GET", BUCKETS, () => Promise.reject(new TypeError("fetch failed")));
    expect(await call(library, { groupBy: "year" })).toMatchObject({
      isError: true,
      error: "CONNECTION_FAILED",
      retryable: true,
    });
    fake.respond("GET", BUCKETS, stall);
    expect(await call(library, { groupBy: "year" })).toMatchObject({
      isError: true,
      error: "TIMEOUT",
      retryable: true,
    });
    fake.respond("GET", BUCKETS, () => new Response("[]"));
    expect(await call(library, { groupBy: "year" })).toMatchObject({ total: 0 });
  });
});
