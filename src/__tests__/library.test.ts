import { afterEach, describe, expect, it, vi } from "vitest";
import { InputError, NotFoundError } from "../errors.js";
import { ImmichClient } from "../immich/client.js";
import type { PersonRef } from "../immich/types.js";
import { PhotoLibrary, type ViewedPhoto, matchingLines, ocrText } from "../library/PhotoLibrary.js";
import { containsPattern, fold } from "../library/text.js";
import {
  ALBUMS,
  ASSETS,
  BASE,
  IDS,
  MATCHES,
  OCR,
  READ_PERMISSIONS,
  TAGS,
  asset,
  fakeImmich,
  stall,
} from "./fakeImmich.js";

function setup(timeZone = "America/Chicago") {
  const fake = fakeImmich();
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
  const library = new PhotoLibrary(client, { publicUrl: "https://share.example.test", timeZone });
  return { fake, library };
}

describe("text helpers", () => {
  it("folds case, accents and whitespace", () => {
    expect(fold("  José   Núñez ")).toBe("jose nunez");
    expect(fold("ZÜRICH")).toBe("zurich");
  });

  it("escapes LIKE wildcards so file names match literally", () => {
    expect(containsPattern("IMG_0033")).toBe("%IMG\\_0033%");
    expect(containsPattern("100%")).toBe("%100\\%%");
    expect(containsPattern("a\\b")).toBe("%a\\\\b%");
  });
});

describe("resolvePerson", () => {
  it("matches a full name regardless of case and accents", async () => {
    const { library } = setup();
    await expect(library.resolvePerson("jose nunez")).resolves.toEqual({
      id: IDS.jose,
      name: "José Núñez",
    });
  });

  it("accepts a first name when it is unique", async () => {
    const { library } = setup();
    await expect(library.resolvePerson("ada")).resolves.toEqual({
      id: IDS.ada,
      name: "Ada Lovelace",
    });
  });

  it("refuses an ambiguous name and lists the candidates", async () => {
    const { library } = setup();
    const error = await library.resolvePerson("Núñez").catch((e) => e);
    expect(error).toBeInstanceOf(InputError);
    expect(error.message).toContain("José Núñez, Joseph Núñez");
  });

  it("points at list_people when nobody matches, ignoring unnamed faces", async () => {
    const { library, fake } = setup();
    fake.respond("GET", "/api/search/person", () =>
      Response.json([{ id: "x", name: "", isHidden: false }]),
    );
    const error = await library.resolvePerson("Nobody").catch((e) => e);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toContain("list_people");
  });

  it("refuses two people with the same name rather than picking one", async () => {
    const { library, fake } = setup();
    fake.respond("GET", "/api/search/person", () =>
      Response.json([
        { id: IDS.ada, name: "Ada Lovelace", isHidden: false },
        { id: IDS.jose, name: "Ada Lovelace", isHidden: false },
      ]),
    );
    await expect(library.resolvePerson("ada lovelace")).rejects.toThrow("matches several people");
  });

  it("does not accept a sole candidate that only contains the query mid-word", async () => {
    const { library, fake } = setup();
    fake.respond("GET", "/api/search/person", () =>
      Response.json([{ id: IDS.ada, name: "Olivia Example", isHidden: false }]),
    );
    const error = await library.resolvePerson("li").catch((e) => e);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toContain("closest: Olivia Example");
    await expect(library.resolvePerson("example")).resolves.toMatchObject({ id: IDS.ada });
  });

  it("passes a person id through without a lookup", async () => {
    const { library, fake } = setup();
    await expect(library.resolvePerson(IDS.ada)).resolves.toMatchObject({ id: IDS.ada });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("resolveAlbum and resolvePlace", () => {
  it("prefers an exact album name over a partial match", async () => {
    const { library } = setup();
    await expect(library.resolveAlbum("beach day")).resolves.toMatchObject({ name: "Beach Day" });
    await expect(library.resolveAlbum("trip")).resolves.toEqual({
      id: IDS.trip,
      name: "Beach Trip 2024",
    });
    await expect(library.resolveAlbum("beach")).rejects.toThrow("several albums");
    await expect(library.resolveAlbum("Ski")).rejects.toThrow("list_albums");
  });

  it("refuses two albums with the same name", async () => {
    const { library, fake } = setup();
    fake.respond("GET", "/api/albums", () =>
      Response.json([ALBUMS[0], { ...ALBUMS[0], id: IDS.jose }]),
    );
    await expect(library.resolveAlbum("beach trip 2024")).rejects.toThrow("Pass the album id");
  });

  it("caches the album list", async () => {
    const { library, fake } = setup();
    await library.resolveAlbum("trip");
    await library.resolveAlbum("beach day");
    expect(fake.callsTo("GET", "/api/albums")).toHaveLength(1);
  });

  it("resolves places to every spelling Immich stored for them", async () => {
    const { library } = setup();
    await expect(library.resolvePlace("city", "ciudad de méxico")).resolves.toEqual([
      "Ciudad de México",
      "Ciudad de Mexico",
    ]);
    await expect(library.resolvePlace("city", "ZURICH")).resolves.toEqual(["Zürich"]);
  });

  it("suggests close places when there is no exact one", async () => {
    const { library } = setup();
    const error = await library.resolvePlace("city", "ciudad").catch((e) => e);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toContain("Close matches: Ciudad de México");
    await expect(library.resolvePlace("country", "Atlantis")).rejects.toThrow(
      'No photos have country "Atlantis".',
    );
  });
});

describe("name caches", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loads the tag list once for a cold search with several tags", async () => {
    const { library, fake } = setup();
    const { applied } = await library.buildFilter({
      tags: ["travel", "travel/2024", "family/2024", "recetas"],
    });
    expect(applied.tags).toHaveLength(4);
    expect(fake.callsTo("GET", "/api/tags")).toHaveLength(1);
  });

  it("shares one load per list between parallel searches", async () => {
    const { library, fake } = setup();
    const filters = { album: "trip", place: { city: "zurich" }, camera: { make: "apple" } };
    await Promise.all(Array.from({ length: 10 }, () => library.buildFilter(filters)));
    expect(fake.callsTo("GET", "/api/albums")).toHaveLength(1);
    const kinds = fake.callsTo("GET", "/api/search/suggestions").map((c) => c.search.get("type"));
    expect(kinds.sort()).toEqual(["camera-make", "city"]);
  });

  /** Ten parallel album lookups; each request gets the next answer, and the last one repeats. */
  async function tenLookups(answers: ((init?: RequestInit) => Response | Promise<Response>)[]) {
    vi.useFakeTimers();
    // Fake timers leave AbortSignal.timeout on the real clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const { library, fake } = setup();
    let next = 0;
    fake.respond("GET", "/api/albums", (init) =>
      answers[Math.min(next++, answers.length - 1)](init),
    );
    const start = Date.now();
    const ended: number[] = [];
    const lookups = Array.from({ length: 10 }, () =>
      library.listAlbums().finally(() => ended.push(Date.now() - start)),
    );
    const settled = Promise.allSettled(lookups);
    await vi.runAllTimersAsync();
    const failed = (await settled).filter((r) => r.status === "rejected").map((r) => r.reason.code);
    const requests = () => fake.callsTo("GET", "/api/albums").length;
    return { library, failed, ended, requests };
  }
  const healthy = () => Response.json(ALBUMS);
  const broken = () => Response.json({ message: "boom" }, { status: 500 });
  const dropped = () => {
    throw new TypeError("fetch failed");
  };
  const delayed = (ms: number, answer: () => Response) => () =>
    new Promise<Response>((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(answer());
        } catch (err) {
          reject(err);
        }
      }, ms),
    );
  /** The connection is lost while the body is arriving. */
  const cutShort = () =>
    new Response(
      new ReadableStream({ start: (stream) => stream.error(new TypeError("terminated")) }),
    );

  it.each([
    ["a dropped connection", dropped],
    ["a 500", broken],
    ["a body cut short", cutShort],
  ])("fails only the caller whose request met %s", async (_, fault) => {
    const { library, failed, requests } = await tenLookups([fault, healthy]);
    expect(failed).toHaveLength(1);
    expect(requests()).toBe(2);
    await expect(library.listAlbums()).resolves.toHaveLength(ALBUMS.length);
    expect(requests()).toBe(2);
  });

  it("fails one caller per lost request when several are lost in a row", async () => {
    const { failed, requests } = await tenLookups([dropped, broken, dropped, healthy]);
    expect(failed).toEqual(["CONNECTION_FAILED", "UPSTREAM_ERROR", "CONNECTION_FAILED"]);
    expect(requests()).toBe(4);
  });

  it("asks a second time when the shared request hangs, and does not wait for it", async () => {
    const { failed, ended, requests } = await tenLookups([stall, healthy]);
    expect(failed).toEqual(["TIMEOUT"]);
    expect(ended).toEqual([...Array(9).fill(2_000), 30_000]);
    expect(requests()).toBe(2);
  });

  it("takes the first answer when Immich is slow but healthy", async () => {
    const { failed, ended, requests } = await tenLookups([delayed(5_000, healthy)]);
    expect(failed).toEqual([]);
    expect(ended).toEqual(Array(10).fill(5_000));
    expect(requests()).toBe(2);
  });

  it("falls back on the other request when either of the two is lost late", async () => {
    const firstLost = await tenLookups([delayed(3_000, dropped), delayed(3_000, healthy)]);
    expect(firstLost.failed).toEqual(["CONNECTION_FAILED"]);
    expect(Math.max(...firstLost.ended)).toBe(5_000);
    vi.useRealTimers();
    const secondLost = await tenLookups([delayed(3_000, healthy), dropped]);
    expect(secondLost.failed).toEqual([]);
    expect(Math.max(...secondLost.ended)).toBe(3_000);
  });

  it.each([
    ["refuses connections", dropped, "CONNECTION_FAILED", 0, 10],
    ["fails after 300 ms", delayed(300, broken), "UPSTREAM_ERROR", 900, 3],
    ["fails after a second", delayed(1_000, broken), "UPSTREAM_ERROR", 2_000, 2],
    ["fails after ten seconds", delayed(10_000, broken), "UPSTREAM_ERROR", 12_000, 2],
    ["never answers", stall, "TIMEOUT", 30_000, 2],
  ])("ends within two extra seconds when Immich %s", async (_, fault, code, longest, count) => {
    const { failed, ended, requests } = await tenLookups([fault]);
    expect(failed).toEqual(Array(10).fill(code));
    expect(requests()).toBe(count);
    expect(Math.max(...ended)).toBe(longest);
  });

  it("does not ask again for a caller that was alone", async () => {
    const { library, fake } = setup();
    fake.respond("GET", "/api/albums", broken);
    await expect(library.listAlbums()).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(fake.callsTo("GET", "/api/albums")).toHaveLength(1);
  });

  it("does not ask again with a key Immich rejects", async () => {
    const { failed, requests } = await tenLookups([
      () => Response.json({ message: "Invalid API key" }, { status: 401 }),
    ]);
    expect(failed).toEqual(Array(10).fill("AUTH_FAILED"));
    expect(requests()).toBe(1);
  });

  it("does not let an older request that answers last replace a newer list", async () => {
    const older = () => Response.json([]);
    const { library, failed } = await tenLookups([delayed(4_000, older), healthy]);
    expect(failed).toEqual([]);
    await expect(library.listAlbums()).resolves.toHaveLength(ALBUMS.length);
  });

  it("tells every waiter how to fix a key that cannot read tags, and does not remember it", async () => {
    const { library, fake } = setup();
    fake.apiKeys.set("k", READ_PERMISSIONS);
    const failed = await Promise.allSettled([library.listTags(), library.listTags()]);
    for (const result of failed) {
      expect(result).toMatchObject({ status: "rejected", reason: { code: "FORBIDDEN" } });
      expect(String((result as PromiseRejectedResult).reason)).toContain("lacks tag.read");
    }
    expect(fake.callsTo("GET", "/api/tags")).toHaveLength(1);
    fake.apiKeys.set("k", [...READ_PERMISSIONS, "tag.read"]);
    await expect(library.listTags()).resolves.toHaveLength(TAGS.length);
  });

  it("keeps the same array for five minutes from the start of the load, then loads once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { library, fake } = setup();
    const first = await library.listTags();
    vi.setSystemTime(Date.now() + 5 * 60_000 - 1);
    expect(await library.listTags()).toBe(first);
    vi.setSystemTime(Date.now() + 1);
    const [a, b] = await Promise.all([library.listTags(), library.listTags()]);
    expect(a).not.toBe(first);
    expect(b).toBe(a);
    expect(fake.callsTo("GET", "/api/tags")).toHaveLength(2);
  });
});

describe("buildFilter", () => {
  it("defaults to timeline photos and videos only, none from the trash", async () => {
    const { library } = setup();
    const { filter, applied } = await library.buildFilter({});
    expect(filter).toEqual({
      type: { in: ["IMAGE", "VIDEO"] },
      visibility: { in: ["timeline"] },
      trashedAt: { eq: null },
    });
    expect(applied).toEqual({});
  });

  it("sends one alternative per year for everyYear, beside every other filter", async () => {
    const { fake, library } = setup();
    const taken = { everyYear: "12-25", from: "2023", to: "2024" };
    const result = await library.searchByMetadata({ people: ["ada"], taken, limit: 5 });
    const [{ body }] = fake.callsTo("POST", "/api/search/metadata");
    expect(body.filter).toMatchObject({
      personIds: { all: [IDS.ada] },
      takenAt: { gte: "2023-01-01T06:00:00.000Z", lt: "2025-01-01T06:00:00.000Z" },
      or: [
        { takenAt: { gte: "2023-12-25T06:00:00.000Z", lt: "2023-12-26T06:00:00.000Z" } },
        { takenAt: { gte: "2024-12-25T06:00:00.000Z", lt: "2024-12-26T06:00:00.000Z" } },
      ],
      type: { in: ["IMAGE", "VIDEO"] },
      visibility: { in: ["timeline"] },
    });
    expect(result.applied.everyYear).toEqual({ days: "12-25", firstYear: 2023, lastYear: 2024 });

    await library.searchByContext({ query: "snow", taken, limit: 5 });
    await library.searchByText({ text: "menu", taken, limit: 5, includeText: false });
    const smart = fake.callsTo("POST", "/api/search/smart")[0].body;
    const text = fake.callsTo("POST", "/api/search/metadata")[1].body;
    expect(smart.filter.or).toEqual(body.filter.or);
    expect(text.filter.or).toEqual(body.filter.or);
  });

  it("sends no alternatives without everyYear", async () => {
    const { library } = setup();
    const { filter, applied } = await library.buildFilter({ taken: { from: "2024" } });
    expect(filter).not.toHaveProperty("or");
    expect(applied).not.toHaveProperty("everyYear");
  });

  it("translates every filter and reports what it resolved to", async () => {
    const { library } = setup();
    const { filter, applied } = await library.buildFilter({
      people: ["ada", "José Núñez", IDS.ada],
      album: "trip",
      place: { city: "playa example", state: "quintana roo", country: "mexico" },
      taken: { from: "2024-06", to: "2024-06" },
      camera: { make: "apple", model: "IPHONE 15", lens: "xf23mmf2 r wr" },
      tags: ["travel/2024", "recetas", TAGS[3].id],
      minRating: 4,
      mediaType: "video",
      favoritesOnly: true,
      includeArchived: true,
    });
    expect(filter).toEqual({
      personIds: { any: [IDS.ada], all: [IDS.ada, IDS.jose] },
      albumIds: { any: [IDS.trip] },
      city: { in: ["Playa Example"] },
      state: { in: ["Quintana Roo"] },
      country: { in: ["Mexico"] },
      takenAt: { gte: "2024-06-01T05:00:00.000Z", lt: "2024-07-01T05:00:00.000Z" },
      make: { in: ["Apple"] },
      model: { in: ["iPhone 15"] },
      lensModel: { in: ["XF23mmF2 R WR"] },
      tagIds: { any: [TAGS[1].id], all: [TAGS[1].id, TAGS[3].id] },
      rating: { gte: 4 },
      type: { eq: "VIDEO" },
      isFavorite: { eq: true },
      visibility: { in: ["timeline", "archive"] },
      trashedAt: { eq: null },
    });
    expect(applied.people).toEqual([
      { id: IDS.ada, name: "Ada Lovelace" },
      { id: IDS.jose, name: "José Núñez" },
    ]);
    expect(applied).toMatchObject({
      album: { id: IDS.trip, name: "Beach Trip 2024" },
      city: "Playa Example",
      cameraMake: "Apple",
      cameraModel: "iPhone 15",
      lens: "XF23mmF2 R WR",
      tags: [
        { id: TAGS[1].id, name: "Travel/2024" },
        { id: TAGS[3].id, name: "Recetas" },
      ],
      minRating: 4,
      mediaType: "video",
      favoritesOnly: true,
      includeArchived: true,
    });
  });

  it("sends one person or tag as before, also when it is named twice", async () => {
    const { library } = setup();
    const { filter } = await library.buildFilter({ people: ["ada", IDS.ada], tags: ["recetas"] });
    expect(filter.personIds).toEqual({ all: [IDS.ada] });
    expect(filter.tagIds).toEqual({ all: [TAGS[3].id] });
  });

  it("fails the whole search when one name does not resolve", async () => {
    const { library } = setup();
    await expect(
      library.buildFilter({ people: ["ada"], place: { city: "Atlantis" } }),
    ).rejects.toThrow(NotFoundError);
  });

  it("filters for photos with no tag and no rating", async () => {
    const { library } = setup();
    const { filter, applied } = await library.buildFilter({ untagged: true, unrated: true });
    expect(filter).toMatchObject({ hasTags: { eq: false }, rating: { eq: null } });
    expect(applied).toEqual({ untagged: true, unrated: true });
  });

  it("refuses filters that contradict each other", async () => {
    const { library } = setup();
    await expect(library.buildFilter({ untagged: true, tags: ["travel"] })).rejects.toThrow(
      "untagged cannot be combined with tags",
    );
    await expect(library.buildFilter({ unrated: true, minRating: 3 })).rejects.toThrow(
      "unrated cannot be combined with minRating",
    );
  });

  it("offers the close camera models rather than guessing between them", async () => {
    const { library } = setup();
    await expect(library.buildFilter({ camera: { model: "iphone" } })).rejects.toThrow(
      'No photos have camera model "iphone". Close matches: iPhone 15, iPhone 15 Pro.',
    );
  });
});

describe("resolveTag", () => {
  it("matches a full path, or a last part when only one tag ends in it", async () => {
    const { library } = setup();
    await expect(library.resolveTag("family/2024")).resolves.toEqual({
      id: TAGS[2].id,
      name: "Family/2024",
    });
    await expect(library.resolveTag("TRAVEL")).resolves.toEqual({ id: TAGS[0].id, name: "Travel" });
    await expect(library.resolveTag("recet")).resolves.toEqual({ id: TAGS[3].id, name: "Recetas" });
  });

  it("asks for the full path when a name is shared, and names what it could have meant", async () => {
    const { library } = setup();
    await expect(library.resolveTag("2024")).rejects.toThrow(
      '"2024" matches several tags: Travel/2024, Family/2024. Pass the full path.',
    );
    await expect(library.resolveTag("nothing")).rejects.toThrow(NotFoundError);
  });

  it("says how to fix a key that cannot read tags, and leaves other filters working", async () => {
    const { fake, library } = setup();
    fake.apiKeys.set("k", READ_PERMISSIONS);
    await expect(library.buildFilter({ tags: ["travel"] })).rejects.toThrow("lacks tag.read");
    await expect(library.buildFilter({ minRating: 5 })).resolves.toMatchObject({
      filter: { rating: { gte: 5 } },
    });
  });
});

describe("list_tags and list_cameras", () => {
  it("lists tags as full paths, filtered by name", async () => {
    const { library } = setup();
    const all = await library.findTags({ limit: 200 });
    expect(all.tags.map((tag) => tag.name)).toEqual([
      "Family/2024",
      "Recetas",
      "Travel",
      "Travel/2024",
    ]);
    expect((await library.findTags({ name: "travel", limit: 200 })).count).toBe(2);
  });

  it("lists the cameras the library has, and one make's models", async () => {
    const { fake, library } = setup();
    expect(await library.listCameras({})).toEqual({
      makes: ["Apple", "FUJIFILM"],
      models: ["iPhone 15", "iPhone 15 Pro", "X-T5"],
      lenses: ["iPhone 15 back camera 6.86mm f/1.78", "XF23mmF2 R WR"],
    });
    const fuji = await library.listCameras({ make: "fujifilm" });
    expect(fuji.makes).toEqual(["FUJIFILM"]);
    expect(fuji.models).toEqual(["X-T5"]);
    const scoped = fake
      .callsTo("GET", "/api/search/suggestions")
      .find((call) => call.search.get("make"));
    expect(scoped?.search.get("make")).toBe("FUJIFILM");
  });
});

describe("searches", () => {
  it("search by context sends the query with filters and exif", async () => {
    const { library, fake } = setup();
    const result = await library.searchByContext({ query: " sunrise ", limit: 7, people: ["ada"] });
    const [call] = fake.callsTo("POST", "/api/search/smart");
    expect(call.body).toEqual({
      query: "sunrise",
      size: 7,
      withExif: true,
      filter: expect.objectContaining({ personIds: { all: [IDS.ada] } }),
    });
    expect(call.body).not.toHaveProperty("page");
    expect(result.count).toBe(2);
    expect(result.photos.map((p) => p.id)).toEqual([IDS.beach, IDS.video]);
  });

  it("search by text filters on OCR and attaches the matching lines", async () => {
    const { library, fake } = setup();
    const result = await library.searchByText({
      text: "receipt total",
      limit: 10,
      includeText: true,
    });
    const [call] = fake.callsTo("POST", "/api/search/metadata");
    expect(call.body.filter.ocr).toEqual({ matches: "receipt total" });
    expect(call.body).toMatchObject({ size: 10, withExif: true, withPeople: true });
    expect(result.nextCursor).toBe("c2");
    expect(result.photos[0].matchedText).toEqual(["Receipt #4411", "TOTAL $12.50"]);
  });

  it("search by text can skip the OCR fetches", async () => {
    const { library, fake } = setup();
    const result = await library.searchByText({ text: "receipt", limit: 10, includeText: false });
    expect(fake.calls.some((c) => c.path.endsWith("/ocr"))).toBe(false);
    expect(result.photos[0]).not.toHaveProperty("matchedText");
  });

  it("search by text treats a photo with no OCR record as no lines", async () => {
    const { library, fake } = setup();
    fake.respond("GET", `/api/assets/${IDS.receipt}/ocr`, () =>
      Response.json({ message: "Not found or no asset.read access" }, { status: 400 }),
    );
    const result = await library.searchByText({ text: "receipt", limit: 10, includeText: true });
    expect(result.photos[0].matchedText).toEqual([]);
  });

  it("search by metadata escapes patterns, sorts by capture time and pages by cursor", async () => {
    const { library, fake } = setup();
    const first = await library.searchByMetadata({
      fileName: "IMG_0003",
      path: "2019/Japan_trip",
      description: "walk",
      limit: 5,
      sort: "oldest",
    });
    const [call] = fake.callsTo("POST", "/api/search/metadata");
    expect(call.body.filter.originalPath).toEqual({ like: "%2019/Japan\\_trip%" });
    expect(call.body.filter.originalFileName).toEqual({ like: "%IMG\\_0003%" });
    expect(call.body.filter.description).toEqual({ like: "%walk%" });
    expect(call.body.orderBy).toEqual({ field: "fileCreatedAt", direction: "asc" });
    expect(first.nextCursor).toBe("c1");

    const second = await library.searchByMetadata({ limit: 5, cursor: "c1" });
    expect(fake.callsTo("POST", "/api/search/metadata")[1].body.cursor).toBe("c1");
    expect(fake.callsTo("POST", "/api/search/metadata")[1].body.orderBy.direction).toBe("desc");
    expect(second.nextCursor).toBeNull();
  });

  it("rejects empty queries before calling Immich", async () => {
    const { library, fake } = setup();
    await expect(library.searchByContext({ query: "  ", limit: 5 })).rejects.toThrow(InputError);
    await expect(library.searchByText({ text: "", limit: 5, includeText: true })).rejects.toThrow(
      InputError,
    );
    expect(fake.calls).toHaveLength(0);
  });
});

describe("total", () => {
  const COUNT = "/api/search/statistics";
  const METADATA = "/api/search/metadata";

  it("is what Immich counts for the very filter that was searched, not the page size", async () => {
    const { library, fake } = setup();
    const metadata = await library.searchByMetadata({
      people: ["ada"],
      fileName: "IMG",
      path: "2024",
      description: "walk",
      limit: 1,
    });
    const text = await library.searchByText({ text: "receipt", limit: 1, includeText: true });
    for (const result of [metadata, text]) {
      expect(result.total).toBe(MATCHES);
      expect(result).not.toHaveProperty("totalNote");
    }
    const searched = fake.callsTo("POST", METADATA).map((call) => call.body.filter);
    expect(fake.callsTo("POST", COUNT).map((call) => call.body)).toEqual(
      searched.map((filter) => ({ filter })),
    );
    expect(searched[1].ocr).toEqual({ matches: "receipt" });
  });

  it("is counted on a later page too, the last one included", async () => {
    const { library } = setup();
    const last = await library.searchByMetadata({ limit: 5, cursor: "c1" });
    expect(last).toMatchObject({ nextCursor: null, total: MATCHES });
  });

  it("does not wait for the count when the first page holds everything", async () => {
    const { library, fake } = setup();
    fake.respond("POST", COUNT, stall);
    fake.respond("POST", METADATA, () =>
      Response.json({
        assets: {
          total: 1,
          count: 1,
          items: [ASSETS[IDS.beach]],
          nextPage: null,
          nextCursor: null,
        },
      }),
    );
    const start = performance.now();
    const result = await library.searchByMetadata({ limit: 5 });
    expect(performance.now() - start).toBeLessThan(500);
    expect(result.total).toBe(1);
    expect(result).not.toHaveProperty("totalNote");
  });

  it("says it is a minimum, and how to fix it, when the key may not count; and asks only once", async () => {
    const { library, fake } = setup();
    fake.apiKeys.set("k", READ_PERMISSIONS);
    for (let i = 0; i < 3; i++) {
      const result = await library.searchByMetadata({ limit: 3 });
      expect(result.photos).toHaveLength(3);
      // Three on the page and a next page: at least four.
      expect(result.total).toBe(4);
      expect(result.totalNote).toMatch(/^NOT the total: at least 4 match.*asset\.statistics/);
    }
    expect(fake.callsTo("POST", COUNT)).toHaveLength(1);
  });

  it("counts again some time after a refusal, since a key can be given the permission", async () => {
    const fake = fakeImmich();
    const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
    const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "UTC", cacheTtlMs: 0 });
    fake.apiKeys.set("k", READ_PERMISSIONS);
    expect((await library.searchByMetadata({ limit: 3 })).total).toBe(4);
    fake.apiKeys.set("k", [...READ_PERMISSIONS, "asset.statistics"]);
    expect((await library.searchByMetadata({ limit: 3 })).total).toBe(MATCHES);
  });

  it.each<[string, () => Response]>([
    ["a 500", () => new Response("boom", { status: 500 })],
    ["an answer without a number", () => Response.json({})],
    [
      "a dropped connection",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("never fails the search: %s, and the next call counts again", async (_, answer) => {
    const { library, fake } = setup();
    fake.respond("POST", COUNT, answer);
    for (let i = 0; i < 2; i++) {
      const result = await library.searchByMetadata({ limit: 3 });
      expect(result.photos).toHaveLength(3);
      expect(result.total).toBe(4);
      expect(result.totalNote).toContain("did not give a count this time");
    }
    expect(fake.callsTo("POST", COUNT)).toHaveLength(2);
  });

  it("holds a finished search for a hung count about a second, and the next ones not at all", async () => {
    const { library, fake } = setup();
    fake.respond("POST", COUNT, stall);
    const start = performance.now();
    const result = await library.searchByText({ text: "receipt", limit: 1, includeText: true });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(result.photos[0].matchedText).toContain("Receipt #4411");
    expect(result).toMatchObject({ total: 2, totalNote: expect.stringContaining("NOT the total") });
    const again = performance.now();
    const next = await library.searchByMetadata({ limit: 3 });
    expect(performance.now() - again).toBeLessThan(500);
    expect(next).toMatchObject({ total: 4, totalNote: expect.stringContaining("NOT the total") });
    expect(fake.callsTo("POST", COUNT)).toHaveLength(1);
  });

  it("reports the search's own error when both requests fail", async () => {
    const { library, fake } = setup();
    fake.respond("POST", COUNT, () => new Response("count", { status: 500 }));
    fake.respond("POST", METADATA, () => new Response("search", { status: 502 }));
    await expect(library.searchByMetadata({ limit: 3 })).rejects.toThrow("502: search");
  });
});

describe("summaries and details", () => {
  it("summarizes an asset compactly, with named people only and a public link", async () => {
    const { library } = setup();
    const { photos } = await library.searchByMetadata({ limit: 5 });
    expect(photos[0]).toEqual({
      id: IDS.beach,
      type: "photo",
      takenAt: "2024-06-15T07:12:00",
      fileName: "IMG_0001.jpg",
      location: "Playa Example, Quintana Roo, Mexico",
      description: "Sunrise walk",
      people: ["Ada Lovelace"],
      isFavorite: false,
      url: `https://share.example.test/photos/${IDS.beach}`,
    });
    expect(photos[1]).not.toHaveProperty("location");
    expect(photos[2]).toMatchObject({ type: "video", durationSeconds: 63 });
  });

  it("get_photo gathers exif, albums, tags and the OCR text in reading order", async () => {
    const { library } = setup();
    const beach = await library.getPhoto(IDS.beach, true);
    expect(beach.path).toBe("/data/library/ada/2024/Beach Trip/IMG_0001.jpg");
    expect(beach).toMatchObject({
      takenAtUtc: "2024-06-15T12:12:00.000Z",
      timeZone: "UTC-5",
      coordinates: { latitude: 20.5, longitude: -87.1 },
      camera: "Apple iPhone 15",
      dimensions: "4032x3024",
      fileSizeBytes: 1234,
      albums: ["Beach Trip 2024"],
      tags: ["Travel/2024"],
      isArchived: false,
      text: "",
    });
    const receipt = await library.getPhoto(IDS.receipt, true);
    expect(receipt.text).toBe("Corner Bakery\nReceipt #4411\nTOTAL $12.50\nThank you");
    expect(receipt).not.toHaveProperty("camera");
    expect(await library.getPhoto(IDS.receipt, false)).not.toHaveProperty("text");
  });

  it("rejects something that is not a photo id", async () => {
    const { library } = setup();
    await expect(library.getPhoto("IMG_0001.jpg", true)).rejects.toThrow("not a photo id");
    await expect(library.viewPhoto("../etc", "preview")).rejects.toThrow("not a photo id");
  });

  it("matchingLines returns only lines containing a query word, never filler", () => {
    const lines = OCR[IDS.receipt];
    expect(matchingLines(lines, "bakery")).toEqual(["Corner Bakery"]);
    expect(matchingLines(lines, "zzz")).toEqual([]);
    expect(ocrText([])).toBe("");
  });

  it("get_photo drops tags with no name instead of failing its schema", async () => {
    const { library, fake } = setup();
    fake.respond("GET", `/api/assets/${IDS.receipt}`, () =>
      Response.json({
        ...ASSETS[IDS.receipt],
        tags: [
          { id: "t", name: "" },
          { id: "u", name: "Kept" },
        ],
      }),
    );
    expect((await library.getPhoto(IDS.receipt, false)).tags).toEqual(["Kept"]);
  });

  it("surfaces a permission error from a side lookup instead of reporting no text", async () => {
    const { library, fake } = setup();
    fake.respond("GET", `/api/assets/${IDS.receipt}/ocr`, () =>
      Response.json({ message: "Missing required permission: asset.read" }, { status: 403 }),
    );
    await expect(library.getPhoto(IDS.receipt, true)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      library.searchByText({ text: "receipt", limit: 5, includeText: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("side lookups that are slow or fail", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Runs a call on a fake clock, request timeouts included, and says how long it took. */
  async function timed<T>(call: () => Promise<T>) {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("late", "TimeoutError")), ms);
      return controller.signal;
    });
    const started = Date.now();
    let ms = 0;
    const result = call().finally(() => {
      ms = Date.now() - started;
    });
    result.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    return { value: await result, ms };
  }

  const status = (code: number) => () => Response.json({ message: "no" }, { status: code });
  const drop = () => {
    throw new TypeError("fetch failed");
  };
  const inMs = (ms: number, body: unknown) => () =>
    new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json(body)), ms));
  const idOf = (i: number) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const ocrPath = (id: string) => `/api/assets/${id}/ocr`;

  /** A text search with `count` hits, each with a line that matches, read in `ms(i)`. */
  function hits(count: number, ms: (i: number) => number = () => 40) {
    const { fake, library } = setup();
    const items = Array.from({ length: count }, (_, i) => asset({ id: idOf(i) }));
    fake.respond("POST", "/api/search/metadata", () =>
      Response.json({ assets: { total: count, count, items, nextCursor: null } }),
    );
    items.forEach(({ id }, i) => fake.respond("GET", ocrPath(id), inMs(ms(i), OCR[IDS.receipt])));
    const search = () => library.searchByText({ text: "receipt", limit: 50, includeText: true });
    const lookups = () => fake.calls.filter((call) => call.path.endsWith("/ocr")).length;
    return { fake, search, lookups };
  }

  it("a slow but healthy Immich loses no lines, however long they take together", async () => {
    const paces: [string, (i: number) => number][] = [
      ["1 s", () => 1_000],
      ["2.9 s", () => 2_900],
      ["just past 3 s", () => 3_100],
      ["uneven around 3 s", (i) => 2_500 + (i % 8) * 200],
      ["20 s", () => 20_000],
      ["fast, then slow", (i) => (i < 20 ? 10 : 4_000)],
    ];
    for (const [pace, ms] of paces) {
      for (const count of [1, 20, 50]) {
        const { value } = await timed(hits(count, ms).search);
        const whole = value.photos.filter((p) => p.matchedText?.length === 1 && !p.unavailable);
        expect(whole.length, `${count} hits, ${pace}`).toBe(count);
      }
    }
  });

  it("a search answers without the lines of the one photo that failed, and says so", async () => {
    for (const failure of [stall, drop, status(500), status(429)]) {
      for (const index of [3, 49]) {
        const { fake, search } = hits(50);
        fake.respond("GET", ocrPath(idOf(index)), failure);
        const { value, ms } = await timed(search);
        expect(ms).toBeLessThan(3_500);
        expect(value.photos).toHaveLength(50);
        expect(value.photos[index].unavailable).toEqual(["matchedText"]);
        expect(value.photos[index]).not.toHaveProperty("matchedText");
        const rest = value.photos.filter((_, i) => i !== index);
        expect(rest.every((p) => p.matchedText?.length === 1 && !p.unavailable)).toBe(true);
      }
    }
  });

  it("when most lookups are stuck, answers after one request timeout and starts no more", async () => {
    for (const answered of [0, 1, 3]) {
      const { fake, search, lookups } = hits(50);
      for (let i = answered; i < 50; i++) fake.respond("GET", ocrPath(idOf(i)), stall);
      const { value, ms } = await timed(search);
      expect(value.photos.filter((p) => p.matchedText)).toHaveLength(answered);
      expect(value.photos.filter((p) => p.unavailable)).toHaveLength(50 - answered);
      expect(ms).toBeLessThan(30_500);
      expect(lookups()).toBe(8 + answered);
    }
  });

  it("a rejected key ends the call and starts no more lookups", async () => {
    const { fake, search, lookups } = hits(50);
    fake.respond("GET", ocrPath(idOf(7)), status(401));
    await expect(search()).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lookups()).toBe(8);
  });

  it("an answer that is not JSON fails the call rather than reading as unavailable", async () => {
    const { fake, search } = hits(2);
    fake.respond("GET", ocrPath(idOf(0)), () => new Response("<html>"));
    await expect(search()).rejects.toThrow(/JSON/);
  });

  it("get_photo names the albums or text it could not read", async () => {
    for (const failure of [stall, drop, status(503)]) {
      const { library, fake } = setup();
      fake.respond("GET", "/api/albums", failure);
      const noAlbums = await timed(() => library.getPhoto(IDS.receipt, true));
      expect(noAlbums.ms).toBeLessThan(3_500);
      expect(noAlbums.value).toMatchObject({
        albums: [],
        unavailable: ["albums"],
        text: expect.any(String),
      });

      fake.respond("GET", ocrPath(IDS.receipt), failure);
      const neither = await timed(() => library.getPhoto(IDS.receipt, true));
      expect(neither.value).not.toHaveProperty("text");
      expect(neither.value.unavailable).toEqual(["albums", "text"]);
      // Text that was not asked for is not "unavailable".
      const unasked = await timed(() => library.getPhoto(IDS.receipt, false));
      expect(unasked.value.unavailable).toEqual(["albums"]);
    }
  });

  it("get_photo waits for albums and text when the photo itself is as slow", async () => {
    const { library, fake } = setup();
    const answer = (path: string, body: unknown) => fake.respond("GET", path, inMs(5_000, body));
    answer(`/api/assets/${IDS.receipt}`, asset({ id: IDS.receipt }));
    answer("/api/albums", [{ id: IDS.beach, albumName: "Trip" }]);
    answer(ocrPath(IDS.receipt), OCR[IDS.receipt]);
    const { value } = await timed(() => library.getPhoto(IDS.receipt, true));
    expect(value).toMatchObject({ albums: ["Trip"], text: expect.any(String) });
    expect(value).not.toHaveProperty("unavailable");
  });

  it("get_photo still fails without the photo itself", async () => {
    const { library, fake } = setup();
    fake.respond("GET", `/api/assets/${IDS.receipt}`, status(500));
    await expect(library.getPhoto(IDS.receipt, true)).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
    });
  });
});

describe("browsing", () => {
  it("lists only named, visible people", async () => {
    const { library, fake } = setup();
    const all = await library.listPeople({ limit: 50, page: 1 });
    expect(all.people.map((p) => p.name)).toEqual(["Ada Lovelace", "José Núñez", "Joseph Núñez"]);
    expect(all.people[0]).toEqual({ id: IDS.ada, name: "Ada Lovelace", birthDate: "1815-12-10" });
    expect(all.nextPage).toBe(2);
    expect(fake.callsTo("GET", "/api/people")[0].search.get("size")).toBe("50");

    const named = await library.listPeople({ name: "nunez", limit: 1, page: 1 });
    expect(named.people.map((p) => p.name)).toEqual(["José Núñez"]);
    expect(named.nextPage).toBeNull();
  });

  describe("paging through people", () => {
    type Face = { name?: string; favorite?: boolean; hidden?: boolean };

    /** `GET /people` as Immich answers it: hidden left out, then favorites, named, the rest. */
    function peopleLibrary(faces: Face[], edit: (person: PersonRef) => PersonRef = (p) => p) {
      const sorted = faces
        .map((face, i) => ({
          id: `person-${i}`,
          name: face.name ?? "",
          isFavorite: face.favorite ?? false,
          isHidden: face.hidden ?? false,
        }))
        .filter((person) => !person.isHidden)
        .sort(
          (a, b) =>
            Number(b.isFavorite) - Number(a.isFavorite) || Number(!a.name) - Number(!b.name),
        );
      const fetchPeople = async (input: RequestInfo | URL) => {
        const { searchParams } = new URL(String(input));
        expect(searchParams.get("withHidden")).toBe("false");
        const size = Number(searchParams.get("size"));
        const skip = (Number(searchParams.get("page")) - 1) * size;
        return Response.json({
          total: sorted.length,
          hidden: 0,
          hasNextPage: sorted.length > skip + size,
          people: sorted.slice(skip, skip + size).map(edit),
        });
      };
      const client = new ImmichClient(
        { baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 },
        fetchPeople as typeof fetch,
      );
      return new PhotoLibrary(client, { publicUrl: "https://share.example.test", timeZone: "UTC" });
    }

    /** Follows nextPage to the end, as a model does; returns the names on each page. */
    async function walk(library: PhotoLibrary, limit: number) {
      const pages: string[][] = [];
      for (let page: number | null = 1; page !== null; ) {
        const result = await library.listPeople({ limit, page });
        pages.push(result.people.map((person) => person.name));
        page = result.nextPage;
      }
      return pages;
    }

    const named = (n: number, extra: Face = {}): Face[] =>
      Array.from({ length: n }, (_, i) => ({ name: `Ada ${i}`, ...extra }));
    const unnamed = (n: number, extra: Face = {}): Face[] =>
      Array.from({ length: n }, () => ({ ...extra }));

    it("stops at the page where the names end", async () => {
      const pages = await walk(peopleLibrary([...unnamed(500), ...named(12)]), 5);
      expect(pages.map((names) => names.length)).toEqual([5, 5, 2]);
    });

    it("needs one more page when the last name fills a page exactly", async () => {
      const pages = await walk(peopleLibrary([...named(10), ...unnamed(500)]), 5);
      expect(pages.map((names) => names.length)).toEqual([5, 5, 0]);
    });

    it("goes on past unnamed favorites, even a whole page of them", async () => {
      const faces = [...named(1, { favorite: true }), ...unnamed(9, { favorite: true })];
      const pages = await walk(peopleLibrary([...faces, ...named(3), ...unnamed(50)]), 4);
      expect(pages.map((names) => names.length)).toEqual([1, 0, 2, 1]);
    });

    it("leaves hidden people out without ending early", async () => {
      const faces = [...named(3, { hidden: true }), ...unnamed(9, { hidden: true }), ...named(6)];
      const pages = await walk(peopleLibrary([...faces, ...unnamed(50)]), 5);
      expect(pages.map((names) => names.length)).toEqual([5, 1]);
    });

    it("follows Immich's own paging when isFavorite is missing", async () => {
      const library = peopleLibrary([...named(1), ...unnamed(9)], ({ isFavorite: _, ...p }) => p);
      expect(await walk(library, 5)).toHaveLength(2);
    });

    it("follows Immich's own paging when a name comes after an unnamed face", async () => {
      const library = peopleLibrary([...named(2), ...unnamed(8)], (person) =>
        person.name === "Ada 0" ? { ...person, name: "" } : person,
      );
      expect((await library.listPeople({ limit: 5, page: 1 })).nextPage).toBe(2);
    });

    it("never loses a name, whatever the mix and page size", async () => {
      let seed = 7;
      const below = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      for (let round = 0; round < 300; round++) {
        const [names, favorites] = [below(10), below(10)];
        const faces = Array.from({ length: below(40) }, (_, i) => ({
          name: below(10) < names ? `Ada ${i}` : "",
          favorite: below(10) < favorites,
          hidden: below(8) === 0,
        }));
        const wanted = faces.filter((face) => face.name && !face.hidden).map((face) => face.name);
        const found = (await walk(peopleLibrary(faces), 1 + below(12))).flat();
        expect(found.sort()).toEqual(wanted.sort());
      }
    });
  });

  it("lists albums newest first with links, filtered by name", async () => {
    const { library } = setup();
    const { albums } = await library.findAlbums({ limit: 10 });
    expect(albums.map((a) => a.name)).toEqual(["Beach Trip 2024", "Beach Day"]);
    expect(albums[0]).toEqual({
      id: IDS.trip,
      name: "Beach Trip 2024",
      photoCount: 12,
      from: "2024-06-14",
      to: "2024-06-20",
      shared: false,
      url: `https://share.example.test/albums/${IDS.trip}`,
    });
    expect((await library.findAlbums({ name: "day", limit: 10 })).count).toBe(1);
  });
});

describe("viewPhotos", () => {
  const id = (n: number) => `99999999-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const ids = (count: number) => Array.from({ length: count }, (_, n) => id(n));
  const path = (n: number) => `/api/assets/${id(n)}/thumbnail`;
  const image = (bytes: number) => () =>
    new Response(new Uint8Array(bytes), { headers: { "content-type": "image/webp" } });
  const reasons = (photos: ViewedPhoto[]) =>
    photos.map((photo) => ("missing" in photo ? photo.missing : "shown"));

  it("keeps the order asked, and reads a repeated photo once", async () => {
    const { library, fake } = setup();
    fake.respond("GET", path(0), async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return image(3)();
    });
    const photos = await library.viewPhotos([...ids(8), id(0)]);
    expect(photos.map((photo) => photo.id)).toEqual(ids(8));
    expect(reasons(photos)).toEqual(Array(8).fill("shown"));
    expect(fake.calls).toHaveLength(8);
  });

  it("reports each kind of failure in place without losing the others", async () => {
    const { library, fake } = setup();
    fake.respond("GET", path(0), () => Response.json({ message: "gone" }, { status: 404 }));
    fake.respond("GET", path(1), () => {
      throw new TypeError("fetch failed");
    });
    fake.respond("GET", path(2), () => Response.json({ message: "boom" }, { status: 500 }));
    fake.respond("GET", path(3), () => Response.json({}));
    fake.respond("GET", path(4), image(1024 * 1024 + 1));
    expect(reasons(await library.viewPhotos(ids(6)))).toEqual([
      "gone",
      "Could not reach Immich: fetch failed; ask for it again",
      "Immich answered 500: boom; ask for it again",
      'Immich returned "application/json" for the thumbnail image, not an image',
      "The thumbnail image is over the 1048576-byte limit (1048577+ bytes)",
      "shown",
    ]);
  });

  it("returns what it has when some photos hang", async () => {
    const { library, fake } = setup();
    fake.respond("GET", path(1), stall);
    const photos = await library.viewPhotos(ids(3), 50);
    expect(reasons(photos)).toEqual(["shown", "not read in time; ask for it again", "shown"]);
  });

  it("fails as a timeout, starting no more downloads, when all of them hang", async () => {
    const { library, fake } = setup();
    for (let n = 0; n < 25; n++) fake.respond("GET", path(n), stall);
    await expect(library.viewPhotos(ids(25), 50)).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      message: "None of the 25 photos could be read: Immich did not answer within 50 ms.",
    });
    expect(fake.calls).toHaveLength(6);
  });

  it("stops at 2 MB of images and says which to ask for again", async () => {
    const { library, fake } = setup();
    for (let n = 0; n < 25; n++) fake.respond("GET", path(n), image(900 * 1024));
    const photos = await library.viewPhotos(ids(25));
    const shown = photos.filter((photo) => "image" in photo);
    expect(shown).toHaveLength(2);
    expect(reasons(photos).filter((reason) => reason !== "shown")).toEqual(
      Array(23).fill("no room left in this result; ask for it again"),
    );
    // Six at a time: the batch in flight when it filled up, and no more.
    expect(fake.calls.length).toBeLessThanOrEqual(12);
  });

  it("fails at once when the key is rejected", async () => {
    const { library, fake } = setup();
    for (let n = 0; n < 25; n++) fake.respond("GET", path(n), stall);
    fake.respond("GET", path(2), () => Response.json({ message: "no" }, { status: 401 }));
    await expect(library.viewPhotos(ids(25))).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("is an error when not one photo could be read", async () => {
    const { library, fake } = setup();
    for (const n of [0, 1]) {
      fake.respond("GET", path(n), () => Response.json({ message: "gone" }, { status: 404 }));
    }
    await expect(library.viewPhotos(ids(2))).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "None of the 2 photos could be read: gone",
    });
  });
});
