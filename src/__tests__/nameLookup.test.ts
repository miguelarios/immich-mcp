import { describe, expect, it } from "vitest";
import { ImmichClient } from "../immich/client.js";
import type { Album, Tag } from "../immich/types.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { fold } from "../library/text.js";
import { ALBUMS, BASE, TAGS, fakeImmich } from "./fakeImmich.js";

/**
 * The lookups as plain scans that fold every name on every call. The library folds a list once
 * and reuses it; whatever it answers must be what these answer.
 */
const scan = {
  album(albums: Album[], ref: string): string {
    const value = ref.trim();
    if (!value) return "An album name cannot be empty.";
    const wanted = fold(value);
    const exact = albums.filter((album) => fold(album.albumName) === wanted);
    if (exact.length === 1) return exact[0].id;
    if (exact.length > 1) {
      return `${exact.length} albums are named "${exact[0].albumName}". Pass the album id from list_albums.`;
    }
    const partial = albums.filter((album) => fold(album.albumName).includes(wanted));
    if (partial.length === 1) return partial[0].id;
    if (partial.length === 0) {
      return `No album is named "${value}". Call list_albums to see them.`;
    }
    const names = partial.slice(0, 10).map((album) => album.albumName);
    return `"${value}" matches several albums: ${names.join(", ")}.`;
  },
  tag(tags: Tag[], ref: string): string {
    const value = ref.trim();
    if (!value) return "A tag cannot be empty.";
    const wanted = fold(value);
    for (const found of [
      tags.filter((tag) => fold(tag.value) === wanted),
      tags.filter((tag) => fold(tag.name) === wanted),
      tags.filter((tag) => fold(tag.value).includes(wanted)),
    ]) {
      if (found.length === 1) return found[0].id;
      if (found.length > 1) {
        const paths = found.slice(0, 10).map((tag) => tag.value);
        return `"${value}" matches several tags: ${paths.join(", ")}. Pass the full path.`;
      }
    }
    return `No tag matches "${value}". Call list_tags to see them.`;
  },
  city(known: string[], ref: string): string | string[] {
    const value = ref.trim();
    if (!value) return "city cannot be empty.";
    const wanted = fold(value);
    const exact = known.filter((entry) => fold(entry) === wanted);
    if (exact.length > 0) return exact;
    const close = known.filter((entry) => fold(entry).includes(wanted)).slice(0, 10);
    const hint = close.length > 0 ? ` Close matches: ${close.join(", ")}.` : "";
    return `No photos have city "${value}".${hint}`;
  },
  albumList(albums: Album[], name: string, limit: number): string[] {
    const wanted = name.trim() ? fold(name) : undefined;
    return albums
      .filter((album) => !wanted || fold(album.albumName).includes(wanted))
      .sort((a, b) => (b.endDate ?? "").localeCompare(a.endDate ?? ""))
      .slice(0, limit)
      .map((album) => album.id);
  },
  tagList(tags: Tag[], name: string, limit: number): string[] {
    const wanted = name.trim() ? fold(name) : undefined;
    return tags
      .filter((tag) => !wanted || fold(tag.value).includes(wanted))
      .sort((a, b) => a.value.localeCompare(b.value))
      .slice(0, limit)
      .map((tag) => tag.id);
  },
};

/** Repeatable pseudo-random numbers (mulberry32), so a failure can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

// Few pieces, so names repeat, contain each other, and differ only in case, accents or spaces.
const PIECES = [
  ..."aAáñnbBß^`´¨~_2/—İı山",
  ...["a\u0301", " ", "  ", "\t", "\u00a0", "trip", "Tríp", "TRIP"],
];

function setup(lists: { albums?: Album[]; tags?: Tag[]; cities?: string[] }, cacheTtlMs?: number) {
  const fake = fakeImmich();
  if (lists.albums) fake.respond("GET", "/api/albums", () => Response.json(lists.albums));
  if (lists.tags) fake.respond("GET", "/api/tags", () => Response.json(lists.tags));
  if (lists.cities) {
    fake.respond("GET", "/api/search/suggestions", () => Response.json(lists.cities));
  }
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
  return new PhotoLibrary(client, { publicUrl: "https://x.test", timeZone: "UTC", cacheTtlMs });
}

const idOrMessage = (lookup: Promise<{ id: string }>) =>
  lookup.then(
    (found) => found.id,
    (error) => error.message,
  );

describe("name lookups over a list folded once", () => {
  it("answer exactly as folding every name on every call does", async () => {
    const kinds = { found: 0, refused: 0 };
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      const text = (max: number) =>
        Array.from({ length: 1 + next(max) }, () => PIECES[next(PIECES.length)]).join("");
      const size = 1 + next(40);
      const albums: Album[] = Array.from({ length: size }, (_, i) => ({
        id: `album-${i}`,
        albumName: text(4),
        assetCount: i,
        // Few dates, some missing, so many albums tie.
        endDate: next(4) === 0 ? null : `20${10 + next(4)}-06-20T00:00:00.000Z`,
        shared: false,
      }));
      const tags: Tag[] = Array.from({ length: size }, (_, i) => {
        const name = text(3);
        return { id: `tag-${i}`, name, value: next(2) ? `${text(2)}/${name}` : name };
      });
      const cities = Array.from({ length: size }, () => text(3));
      const library = setup({ albums, tags, cities });

      for (let i = 0; i < 40; i++) {
        const stored = [albums[next(size)].albumName, tags[next(size)].value, cities[next(size)]];
        const ref = next(3) ? stored[next(3)] : text(3);
        const limit = 1 + next(size);
        const album = await idOrMessage(library.resolveAlbum(ref));
        expect(album).toBe(scan.album(albums, ref));
        expect(await idOrMessage(library.resolveTag(ref))).toBe(scan.tag(tags, ref));
        const city = await library.resolvePlace("city", ref).catch((error) => error.message);
        expect(city).toEqual(scan.city(cities, ref));
        const listed = await library.findAlbums({ name: ref, limit });
        expect(listed.albums.map((entry) => entry.id)).toEqual(scan.albumList(albums, ref, limit));
        const listedTags = await library.findTags({ name: ref, limit });
        expect(listedTags.tags.map((tag) => tag.id)).toEqual(scan.tagList(tags, ref, limit));
        if (album.startsWith("album-")) kinds.found++;
        else kinds.refused++;
      }
      const all = await library.findAlbums({ limit: size });
      expect(all.albums.map((entry) => entry.id)).toEqual(scan.albumList(albums, "", size));
      const allTags = await library.findTags({ limit: size });
      expect(allTags.tags.map((tag) => tag.id)).toEqual(scan.tagList(tags, "", size));
    }
    // The generated names exercise both outcomes, not just one.
    expect(kinds.found).toBeGreaterThan(200);
    expect(kinds.refused).toBeGreaterThan(200);
  });

  it("follow a reloaded list: renamed, added and re-dated entries, never the old names", async () => {
    const lists = {
      albums: [ALBUMS[0], ALBUMS[1]],
      tags: [TAGS[0], TAGS[3]],
      cities: ["Zürich"],
    };
    const library = setup(lists, 0);
    await library.resolveAlbum("beach trip 2024");
    await library.resolveTag("recetas");
    await library.resolvePlace("city", "zurich");
    expect((await library.findAlbums({ limit: 5 })).albums[0].name).toBe("Beach Trip 2024");
    expect((await library.findTags({ limit: 5 })).tags[0].name).toBe("Recetas");

    lists.albums = [
      { ...ALBUMS[0], albumName: "Ski" },
      { ...ALBUMS[1], endDate: "2025-01-01T00:00:00.000Z" },
    ];
    lists.tags = [{ ...TAGS[0], name: "Año", value: "Año" }, TAGS[3]];
    lists.cities = ["Genève"];
    await expect(library.resolveAlbum("ski")).resolves.toMatchObject({ id: ALBUMS[0].id });
    await expect(library.resolveAlbum("beach trip 2024")).rejects.toThrow("No album is named");
    await expect(library.resolveTag("ano")).resolves.toMatchObject({ id: TAGS[0].id });
    await expect(library.resolveTag("travel")).rejects.toThrow("No tag matches");
    await expect(library.resolvePlace("city", "geneve")).resolves.toEqual(["Genève"]);
    await expect(library.resolvePlace("city", "zurich")).rejects.toThrow("No photos have city");
    expect((await library.findAlbums({ limit: 5 })).albums[0].name).toBe("Beach Day");
    expect((await library.findTags({ limit: 5 })).tags[0].name).toBe("Año");
  });

  it("keep two callers' names apart", async () => {
    const ada = setup({ albums: [ALBUMS[0]] });
    const jose = setup({ albums: [ALBUMS[1]] });
    await expect(ada.resolveAlbum("beach")).resolves.toMatchObject({ id: ALBUMS[0].id });
    await expect(jose.resolveAlbum("beach")).resolves.toMatchObject({ id: ALBUMS[1].id });
    await expect(jose.resolveAlbum("beach trip 2024")).rejects.toThrow("No album is named");
  });

  it("fold a list once, however many calls use it", async () => {
    let reads = 0;
    const counted = ALBUMS.map((album) => ({
      ...album,
      get albumName() {
        reads++;
        return album.albumName;
      },
    }));
    const library = setup({});
    library.client.listAlbums = async () => counted;
    await library.resolveAlbum("nowhere").catch(() => undefined);
    expect(reads).toBe(ALBUMS.length);
    for (let i = 0; i < 5; i++) await library.resolveAlbum("nowhere").catch(() => undefined);
    expect(reads).toBe(ALBUMS.length);
  });
});
