import { afterEach, describe, expect, it, vi } from "vitest";
import { InputError, NotFoundError } from "../errors.js";
import { ImmichClient } from "../immich/client.js";
import type { Asset, PersonRef } from "../immich/types.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { dispatchTool } from "../mcp/tools.js";
import { PHOTO_TOOLS } from "../tools/index.js";
import { BASE, IDS, asset, fakeImmich } from "./fakeImmich.js";

const ADA: PersonRef = { id: IDS.ada, name: "Ada Lovelace", isHidden: false };
const JOSE: PersonRef = { id: IDS.jose, name: "José Núñez", isHidden: false };
const JOSEPH: PersonRef = { id: IDS.joseph, name: "Joseph Núñez", isHidden: false };
const HIDDEN: PersonRef = { id: "hidden", name: "Hidden Example", isHidden: true };
const UNNAMED: PersonRef = { id: "unnamed", name: "", isHidden: false };

/** Photos as Immich pages them; `each` runs before a page is answered. */
function setup(photos: PersonRef[][] | Asset[], each?: (page: number) => void) {
  const fake = fakeImmich();
  const assets = photos.map((entry, i) =>
    Array.isArray(entry) ? asset({ id: `photo-${i}`, people: entry }) : entry,
  );
  fake.respond("POST", "/api/search/metadata", (init) => {
    const { size, cursor } = JSON.parse(String(init?.body));
    const start = Number(cursor ?? 0);
    each?.(start / size + 1);
    const items = assets.slice(start, start + size);
    const nextCursor = start + size < assets.length ? String(start + size) : null;
    return Response.json({
      assets: { total: items.length, count: items.length, items, nextCursor },
    });
  });
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
  const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "UTC" });
  const pages = () => fake.callsTo("POST", "/api/search/metadata");
  return { fake, library, pages };
}

const shares = (result: { people: { name: string; sharedPhotos: number }[] }) =>
  result.people.map((person) => [person.name, person.sharedPhotos]);

afterEach(() => vi.useRealTimers());

describe("people who share photos with someone", () => {
  it("counts photos, most first, leaving out unnamed and hidden people", async () => {
    const { library, pages } = setup([
      [ADA, JOSE, UNNAMED],
      [ADA],
      [JOSEPH, ADA, HIDDEN],
      // Two faces of one person, as in a mirror or a collage, are one photo.
      [ADA, JOSEPH, JOSEPH, ADA],
    ]);
    const result = await library.listCompanions({ with: "ada", limit: 100 });
    expect(result).toEqual({
      people: [
        { id: IDS.joseph, name: "Joseph Núñez", sharedPhotos: 2 },
        { id: IDS.jose, name: "José Núñez", sharedPhotos: 1 },
      ],
      count: 2,
      nextPage: null,
      with: { id: IDS.ada, name: "Ada Lovelace", photosRead: 4 },
    });
    expect(pages().map((call) => call.body)).toEqual([
      {
        size: 1000,
        filter: {
          personIds: { all: [IDS.ada] },
          type: { in: ["IMAGE", "VIDEO"] },
          visibility: { in: ["timeline"] },
          trashedAt: { eq: null },
        },
        orderBy: { field: "fileCreatedAt", direction: "desc" },
        withPeople: true,
      },
    ]);
  });

  it("adds up every page and counts a photo that comes back twice once", async () => {
    const photos = Array.from({ length: 2500 }, (_, i) =>
      asset({ id: `photo-${i === 1000 ? 999 : i}`, people: i % 5 ? [ADA] : [ADA, JOSE] }),
    );
    const { library, pages } = setup(photos);
    const result = await library.listCompanions({ with: IDS.ada.toUpperCase(), limit: 100 });
    expect(shares(result)).toEqual([["José Núñez", 499]]);
    expect(result.with).toMatchObject({ name: "Ada Lovelace", photosRead: 2499 });
    expect(result).not.toHaveProperty("note");
    expect(pages().map((call) => call.body.cursor)).toEqual([undefined, "1000", "2000"]);
  });

  it("reads exactly 20,000 photos in full, and says so when there are more", async () => {
    const full = setup(Array.from({ length: 20_000 }, () => [ADA, JOSE]));
    const whole = await full.library.listCompanions({ with: "ada", limit: 100 });
    expect(shares(whole)).toEqual([["José Núñez", 20_000]]);
    expect(whole).not.toHaveProperty("note");

    const over = setup(Array.from({ length: 20_001 }, () => [ADA, JOSE]));
    const partial = await over.library.listCompanions({ with: "ada", limit: 100 });
    expect(over.pages()).toHaveLength(20);
    expect(partial.note).toMatch(/^Partial: only the newest 20000 photos of Ada Lovelace/);
  });

  it("starts no page after 15 seconds and says the answer is partial", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { library, pages } = setup(
      Array.from({ length: 5000 }, () => [ADA, JOSE]),
      () => vi.setSystemTime(Date.now() + 8_000),
    );
    const result = await library.listCompanions({ with: "ada", limit: 100 });
    expect(pages()).toHaveLength(2);
    expect(shares(result)).toEqual([["José Núñez", 2000]]);
    expect(result.note).toContain("newest 2000 photos");
  });

  it("says when limit cut the list", async () => {
    const { library } = setup([
      [ADA, JOSE],
      [ADA, JOSE, JOSEPH],
    ]);
    const result = await library.listCompanions({ with: "ada", limit: 1 });
    expect(shares(result)).toEqual([["José Núñez", 2]]);
    expect(result.note).toContain("first 1 of 2 people");
  });

  it("answers with nobody when no photo is shared", async () => {
    const { library } = setup([[ADA], [ADA, UNNAMED]]);
    const result = await library.listCompanions({ with: "ada", limit: 100 });
    expect(result).toMatchObject({ people: [], count: 0, with: { photosRead: 2 } });
  });

  it("fails as a whole when a later page fails", async () => {
    const { library } = setup(
      Array.from({ length: 1500 }, () => [ADA, JOSE]),
      (page) => {
        if (page === 2) throw new TypeError("fetch failed");
      },
    );
    await expect(library.listCompanions({ with: "ada", limit: 100 })).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });
  });

  it("refuses an unknown or ambiguous name before reading any photo", async () => {
    const { library, pages } = setup([[ADA]]);
    const ask = (name: string) => library.listCompanions({ with: name, limit: 100 });
    await expect(ask("Grace")).rejects.toThrow(NotFoundError);
    await expect(ask("Núñez")).rejects.toThrow(InputError);
    expect(pages()).toHaveLength(0);
  });

  it("is refused together with name or page", async () => {
    const { library, pages } = setup([[ADA, JOSE]]);
    const ask = (args: Record<string, unknown>) =>
      dispatchTool(PHOTO_TOOLS, "list_people", { with: "ada", ...args }, library);
    for (const extra of [{ name: "jose" }, { page: 2 }]) {
      expect((await ask(extra)).isError).toBe(true);
    }
    expect(pages()).toHaveLength(0);
    expect((await ask({ page: 1 })).structuredContent).toMatchObject({
      people: [{ sharedPhotos: 1 }],
    });
  });
});
