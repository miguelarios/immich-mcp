import { describe, expect, it } from "vitest";
import { ImmichClient } from "../immich/client.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { BASE, fakeImmich } from "./fakeImmich.js";

const SUGGESTIONS = "/api/search/suggestions";

type Row = { country: string; state?: string; city?: string };

const ROWS: Row[] = [
  { country: "Mexico", state: "Quintana Roo", city: "Cancún" },
  { country: "Mexico", state: "Quintana Roo", city: "Tulum" },
  { country: "Mexico", state: "Yucatán", city: "Mérida" },
  { country: "Mexico" },
  { country: "Spain", state: "Extremadura", city: "Mérida" },
  { country: "Ukraine", state: "Kyiv City", city: "Kyiv" },
  { country: "United Kingdom", state: "England", city: "London" },
];

/** Answers suggestions from rows the way Immich does: exact, case-sensitive scopes. */
function setup(rows: Row[] = ROWS) {
  const fake = fakeImmich();
  fake.respond("GET", SUGGESTIONS, () => {
    const { type, ...scope } = Object.fromEntries(
      fake.calls[fake.calls.length - 1].search,
    ) as Record<string, string>;
    const inScope = rows.filter((row) =>
      Object.entries(scope).every(([key, value]) => row[key as keyof Row] === value),
    );
    return Response.json([
      ...new Set(inScope.map((row) => row[type as keyof Row]).filter(Boolean)),
    ]);
  });
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 1000 }, fake.fetch);
  const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "America/Chicago" });
  const list = (args: { country?: string; state?: string; name?: string; limit?: number } = {}) =>
    library.listPlaces({ limit: 200, ...args });
  const sent = () => fake.callsTo("GET", SUGGESTIONS).map((call) => String(call.search));
  return { fake, library, list, sent };
}

describe("list_places", () => {
  it("lists the countries in one request, and none while they are cached", async () => {
    const { list, sent } = setup();
    const expected = {
      countries: ["Mexico", "Spain", "Ukraine", "United Kingdom"],
      totals: { countries: 4 },
    };
    expect(await list()).toEqual(expected);
    expect(await list()).toEqual(expected);
    expect(sent()).toEqual(["type=country"]);
  });

  it("shares the cached countries with the place filter", async () => {
    const { library, list, sent } = setup();
    await library.resolvePlace("country", "spain");
    await list();
    expect(sent()).toEqual(["type=country"]);
  });

  it("lists only the states and cities of a country", async () => {
    const { list, sent } = setup();
    expect(await list({ country: "MEXICO" })).toEqual({
      states: ["Quintana Roo", "Yucatán"],
      cities: ["Cancún", "Mérida", "Tulum"],
      totals: { states: 2, cities: 3 },
    });
    expect(sent()).toEqual([
      "type=country",
      "type=state&country=Mexico",
      "type=city&country=Mexico",
    ]);
  });

  it("lists the cities of a state, within the country when one is given", async () => {
    const { list } = setup([...ROWS, { country: "Spain", state: "Yucatán", city: "Elsewhere" }]);
    expect(await list({ state: "yucatan", country: "mexico" })).toEqual({
      cities: ["Mérida"],
      totals: { cities: 1 },
    });
    expect((await list({ state: "yucatan" })).cities).toEqual(["Elsewhere", "Mérida"]);
  });

  it("covers every stored spelling of a country, each place once", async () => {
    const { list } = setup([
      { country: "México", state: "Jalisco", city: "Tequila" },
      { country: "Mexico", state: "Jalisco", city: "Chapala" },
    ]);
    expect(await list({ country: "mexico" })).toEqual({
      states: ["Jalisco"],
      cities: ["Chapala", "Tequila"],
      totals: { states: 1, cities: 2 },
    });
    expect((await list({ country: "mexico", state: "jalisco" })).totals).toEqual({ cities: 2 });
  });

  it("filters by name, through every kind of place when no country is given", async () => {
    const { list } = setup();
    expect(await list({ name: "yucatan" })).toEqual({
      countries: [],
      states: ["Yucatán"],
      cities: [],
      totals: { countries: 0, states: 1, cities: 0 },
    });
    expect((await list({ country: "spain", name: "meri" })).cities).toEqual(["Mérida"]);
  });

  it("says so when it lists only part, and how many there are", async () => {
    const { list } = setup(
      Array.from({ length: 1200 }, (_, i) => ({
        country: "Mexico",
        state: "S",
        city: `City ${i}`,
      })),
    );
    const result = await list({ country: "mexico" });
    expect(result.cities).toHaveLength(200);
    expect(result.totals).toEqual({ states: 1, cities: 1200 });
    expect(result.note).toContain("Not complete: lists 200 of 1200 cities.");
    expect(await list({ country: "mexico", name: "city 7", limit: 200 })).not.toHaveProperty(
      "note",
    );
  });

  it("answers an empty library with empty lists", async () => {
    const { list } = setup([]);
    expect(await list()).toEqual({ countries: [], totals: { countries: 0 } });
    await expect(list({ country: "Mexico" })).rejects.toThrow(
      'No photos have country "Mexico". No photos have any country.',
    );
  });

  it("refuses a state the country does not have, naming the ones it has", async () => {
    const { list } = setup();
    await expect(list({ country: "Mexico", state: "Texas" })).rejects.toThrow(
      'No photos have state "Texas" in Mexico. Every state in Mexico with photos: Quintana Roo, Yucatán.',
    );
  });

  it("refuses a blank country or state rather than dropping it", async () => {
    const { list, sent } = setup();
    await expect(list({ country: " " })).rejects.toThrow("country cannot be empty.");
    await expect(list({ country: "Mexico", state: " " })).rejects.toThrow("state cannot be empty.");
    expect(sent()).toEqual([]);
  });

  it("never sends an absent scope as text", async () => {
    const { fake, sent } = setup();
    const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 1000 }, fake.fetch);
    await client.suggestions("city", { country: "Spain", state: undefined });
    expect(sent()).toEqual(["type=city&country=Spain"]);
  });

  it("fails rather than listing a part when Immich fails, and recovers", async () => {
    const { fake, list } = setup();
    await list();
    const { fake: healthy } = setup();
    const down = () => Response.json({ message: "boom" }, { status: 500 });
    fake.respond("GET", SUGGESTIONS, down);
    await expect(list({ country: "Mexico" })).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    fake.respond("GET", SUGGESTIONS, () =>
      healthy.fetch(`${BASE}${SUGGESTIONS}?${fake.calls[fake.calls.length - 1].search}`),
    );
    expect((await list({ country: "Mexico" })).totals).toEqual({ states: 2, cities: 3 });
  });
});

describe("a place name that matches nothing", () => {
  it("is answered with every country when they are few", async () => {
    const { library } = setup();
    await expect(library.buildFilter({ place: { country: "UK" } })).rejects.toThrow(
      'No photos have country "UK". Close matches: Ukraine. ' +
        "Every country with photos: Mexico, Spain, Ukraine, United Kingdom.",
    );
  });

  it("points to list_places when they are many", async () => {
    const { library } = setup(
      Array.from({ length: 51 }, (_, i) => ({ country: `Country ${i}`, city: `City ${i}` })),
    );
    await expect(library.buildFilter({ place: { country: "USA" } })).rejects.toThrow(
      'No photos have country "USA". Call list_places to see the countries.',
    );
    await expect(library.buildFilter({ place: { city: "NYC" } })).rejects.toThrow(
      'No photos have city "NYC". Call list_places with a country to see its states and cities.',
    );
  });

  it("leaves the camera errors as they were", async () => {
    const { library } = setup();
    await expect(library.buildFilter({ camera: { make: "Nope" } })).rejects.toThrow(
      /^No photos have camera make "Nope"\.$/,
    );
  });
});
