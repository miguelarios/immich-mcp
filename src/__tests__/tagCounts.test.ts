import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { describe, expect, it } from "vitest";
import { ImmichClient } from "../immich/client.js";
import type { AssetVisibility, SearchFilter, Tag } from "../immich/types.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { countPhotosByTag } from "../library/tagCounts.js";
import { createServer } from "../main.js";
import { ASSETS, BASE, IDS, READ_PERMISSIONS, TAGS, fakeImmich, stall } from "./fakeImmich.js";

const BUCKETS = "/api/timeline/buckets";
const [TRAVEL, TRAVEL_2024, FAMILY_2024, RECETAS] = TAGS.map((tag) => tag.id);

interface Photo {
  month: string;
  tags: string[];
  visibility: AssetVisibility;
  trashed?: boolean;
}

const photo = (tags: string[], month = "2024-06-01", visibility: AssetVisibility = "timeline") => ({
  tags,
  month,
  visibility,
});

/** Tagged photos, answered the way Immich 3.2 to 3.4 does: a tag includes the ones nested under it. */
function setup(photos: Photo[], tagList: Tag[] = TAGS) {
  const fake = fakeImmich();
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
  const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "UTC" });
  const carries = (item: Photo, id: string) =>
    item.tags.some((own) => own === id || tagList.find((tag) => tag.id === own)?.parentId === id);
  let running = 0;
  const load = { most: 0 };
  fake.respond("GET", "/api/tags", () => Response.json(tagList));
  fake.respond("GET", BUCKETS, async () => {
    const { search } = fake.calls[fake.calls.length - 1];
    load.most = Math.max(load.most, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    const months = new Map<string, number>();
    for (const item of photos) {
      if (item.trashed || item.visibility !== search.get("visibility")) continue;
      if (!carries(item, search.get("tagId") ?? "")) continue;
      months.set(item.month, (months.get(item.month) ?? 0) + 1);
    }
    return Response.json([...months].map(([timeBucket, count]) => ({ timeBucket, count })));
  });
  fake.respond("POST", "/api/search/metadata", () => {
    const filter = fake.calls[fake.calls.length - 1].body.filter as SearchFilter;
    const items = photos
      .filter((item) => filter.visibility?.in.includes(item.visibility))
      .filter((item) => (filter.tagIds?.all ?? []).every((id) => carries(item, id)))
      .map(() => ASSETS[IDS.beach]);
    return Response.json({
      assets: { total: items.length, count: items.length, items, nextPage: null, nextCursor: null },
    });
  });
  return { fake, client, library, load };
}

const PHOTOS = [
  photo([TRAVEL_2024]),
  photo([TRAVEL_2024, TRAVEL], "2024-07-01"),
  photo([TRAVEL], "2019-01-01"),
  photo([RECETAS], "2020-01-01", "archive"),
  photo([TRAVEL, RECETAS], "2020-01-01", "hidden"),
];

const many = (n: number): Tag[] =>
  Array.from({ length: n }, (_, i) => {
    const name = `Tag ${String(i).padStart(5, "0")}`;
    return { id: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, name, value: name };
  });

describe("photos per tag", () => {
  it("counts what search_photo_metadata finds for the same tag, nested tags included", async () => {
    const { library } = setup(PHOTOS);
    const { tags, countNote } = await library.findTagsWithCounts({ limit: 200 });
    expect(countNote).toBeUndefined();
    expect(tags.map((tag) => [tag.name, (tag as { photoCount?: number }).photoCount])).toEqual([
      ["Family/2024", 0],
      ["Recetas", 0],
      ["Travel", 3],
      ["Travel/2024", 2],
    ]);
    for (const tag of tags) {
      const found = await library.searchByMetadata({ tags: [tag.id], limit: 100 });
      expect(tag).toMatchObject({ photoCount: found.total });
    }
  });

  it("leaves trashed photos out", async () => {
    const { library } = setup([{ ...photo([FAMILY_2024]), trashed: true }, photo([FAMILY_2024])]);
    const { tags } = await library.findTagsWithCounts({ name: "family", limit: 200 });
    expect(tags).toEqual([{ id: FAMILY_2024, name: "Family/2024", photoCount: 1 }]);
  });

  it("unusedOnly lists exactly the tags with no photo", async () => {
    const { library } = setup(PHOTOS);
    expect(await library.findTagsWithCounts({ limit: 200, unusedOnly: true })).toEqual({
      tags: [
        { id: FAMILY_2024, name: "Family/2024", photoCount: 0 },
        { id: RECETAS, name: "Recetas", photoCount: 0 },
      ],
      count: 2,
    });
  });

  it("looks past the limit for unused tags, and stops once it has enough", async () => {
    const tagList = many(300);
    const used = tagList.slice(0, 250).map((tag) => photo([tag.id]));
    const { library, fake, load } = setup(used, tagList);
    const all = await library.findTagsWithCounts({ limit: 200, unusedOnly: true });
    expect(all.tags.map((tag) => tag.name)).toEqual(tagList.slice(250).map((tag) => tag.name));
    expect(all.countNote).toBeUndefined();
    expect(load.most).toBe(4);

    fake.calls.length = 0;
    const few = await library.findTagsWithCounts({ limit: 5, unusedOnly: true });
    expect(few.tags.map((tag) => tag.name)).toEqual(tagList.slice(250, 255).map((tag) => tag.name));
    expect(few.countNote).toContain("more tags may be unused");
    expect(fake.callsTo("GET", BUCKETS).length).toBeLessThan(260);
  });

  it("says so when it found more unused tags than the limit, though all were checked", async () => {
    const { library } = setup(PHOTOS);
    const one = await library.findTagsWithCounts({ limit: 1, unusedOnly: true });
    expect(one.tags).toHaveLength(1);
    expect(one.countNote).toContain("Stopped at limit");
  });

  it.each<[string, () => Response]>([
    ["a 500", () => new Response("boom", { status: 500 })],
    ["an answer without numbers", () => Response.json([{ timeBucket: "2024-06-01" }])],
    ["an answer that is no list", () => Response.json({})],
    [
      "a dropped connection",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("a tag that could not be counted is unknown, never unused: %s", async (_, answer) => {
    const { client, fake, library } = setup([]);
    const count = client.countTimelineAssets.bind(client);
    const broken = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, async () =>
      answer(),
    );
    client.countTimelineAssets = (id) =>
      id === RECETAS ? broken.countTimelineAssets(id) : count(id);

    const all = await library.findTagsWithCounts({ limit: 200 });
    expect(all.count).toBe(4);
    expect(all.tags.find((tag) => tag.id === RECETAS)).toEqual({ id: RECETAS, name: "Recetas" });
    expect(all.countNote).toMatch(/^1 of 4 tags have no photoCount: unknown, NOT zero/);

    const unused = await library.findTagsWithCounts({ limit: 200, unusedOnly: true });
    expect(unused.tags.map((tag) => tag.name)).toEqual(["Family/2024", "Travel", "Travel/2024"]);
    expect(unused.countNote).toMatch(/^INCOMPLETE: 1 of 4 tags could not be checked/);
    expect(fake.callsTo("GET", BUCKETS)).toHaveLength(6);
  });

  it("still lists the names when nothing can be counted, but does not claim none is unused", async () => {
    const { fake, library } = setup(PHOTOS);
    fake.respond("GET", BUCKETS, () => Response.json({ message: "no" }, { status: 403 }));
    const all = await library.findTagsWithCounts({ limit: 200 });
    expect(all.tags.map((tag) => tag.name)).toHaveLength(4);
    expect(all.countNote).toContain("4 of 4");
    await expect(library.findTagsWithCounts({ limit: 200, unusedOnly: true })).rejects.toThrow(
      "lacks a permission",
    );
  });

  it("stops asking once Immich refuses the key", async () => {
    const tagList = many(100);
    const { fake, client } = setup([], tagList);
    fake.respond("GET", BUCKETS, () => Response.json({ message: "no" }, { status: 401 }));
    const { counts, error } = await countPhotosByTag(
      client,
      tagList.map((tag) => tag.id),
    );
    expect(counts.size).toBe(0);
    expect(error?.code).toBe("AUTH_FAILED");
    expect(fake.callsTo("GET", BUCKETS)).toHaveLength(4);
  });

  it("leaves out a tag deleted since the list was cached", async () => {
    const { client, library } = setup(PHOTOS);
    const count = client.countTimelineAssets.bind(client);
    const missing = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, async () =>
      Response.json({ message: "Not found or no tag.read access" }, { status: 400 }),
    );
    client.countTimelineAssets = (id) =>
      id === FAMILY_2024 ? missing.countTimelineAssets(id) : count(id);
    const unused = await library.findTagsWithCounts({ limit: 200, unusedOnly: true });
    expect(unused.tags.map((tag) => tag.name)).toEqual(["Recetas"]);
    expect(unused).not.toHaveProperty("countNote");
  });

  it("gives up on a hung Immich after one wait, and at the time limit on a slow one", async () => {
    const ids = many(1000).map((tag) => tag.id);
    const { fake, client } = setup([]);
    fake.respond("GET", BUCKETS, stall);
    let start = performance.now();
    const hung = await countPhotosByTag(client, ids, { requestMs: 50 });
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(hung.counts.size).toBe(0);
    expect(hung.error?.code).toBe("TIMEOUT");
    expect(fake.callsTo("GET", BUCKETS)).toHaveLength(4);

    fake.respond("GET", BUCKETS, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json([]);
    });
    start = performance.now();
    const slow = await countPhotosByTag(client, ids, { totalMs: 200 });
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(slow.counts.size).toBeGreaterThan(0);
    expect(slow.counts.size).toBeLessThan(ids.length);
    expect(slow.error?.code).toBe("TIMEOUT");
  });
});

describe("list_tags over the wire", () => {
  async function connect() {
    const { fake, library } = setup(PHOTOS);
    // No permission beyond the ones every connection already has.
    fake.apiKeys.set("k", [...READ_PERMISSIONS, "tag.read"]);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serveStdio(() => createServer(library), { transport: serverTransport });
    const client = new Client({ name: "tag-counts-test", version: "0.0.0" });
    await client.connect(clientTransport);
    const list = async (args: Record<string, unknown>) =>
      (await client.callTool({ name: "list_tags", arguments: args })).structuredContent as any;
    return { client, fake, list };
  }

  it("counts on request, with a name or for unused tags, and a plain list asks nothing more", async () => {
    const { client, fake, list } = await connect();
    const plain = await list({});
    expect(plain.tags[0]).toEqual({ id: FAMILY_2024, name: "Family/2024" });
    await list({ name: "travel", photoCounts: false });
    expect(fake.callsTo("GET", BUCKETS)).toHaveLength(0);

    expect((await list({ photoCounts: true })).tags[2].photoCount).toBe(3);
    expect((await list({ name: "travel" })).tags[1].photoCount).toBe(2);
    expect((await list({ unusedOnly: true })).count).toBe(2);
    await client.close();
  });

  it("holds up a list narrowed by name for about a second when Immich hangs", async () => {
    const { client, fake, list } = await connect();
    fake.respond("GET", BUCKETS, stall);
    const start = performance.now();
    const hung = await list({ name: "travel" });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(hung.tags.map((tag: { name: string }) => tag.name)).toEqual(["Travel", "Travel/2024"]);
    expect(hung.tags[0]).not.toHaveProperty("photoCount");
    expect(hung.countNote).toContain("NOT zero");
    await client.close();
  });
});
