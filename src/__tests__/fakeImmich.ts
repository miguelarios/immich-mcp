/**
 * An in-process stand-in for the Immich REST API, behind a `fetch` function.
 *
 * Tests run the real ImmichClient and PhotoLibrary against it, so request
 * shapes (paths, query strings, filter bodies, headers) are asserted exactly
 * as they would reach a server. Every name and place here is a placeholder.
 */
import type { Album, Asset, OcrLine, PersonRef, Tag, TimeBucket } from "../immich/types.js";

export const IDS = {
  beach: "11111111-1111-4111-8111-111111111111",
  receipt: "22222222-2222-4222-8222-222222222222",
  video: "33333333-3333-4333-8333-333333333333",
  ada: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  jose: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  joseph: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  trip: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  missing: "00000000-0000-4000-8000-000000000000",
};

export const PEOPLE: PersonRef[] = [
  { id: IDS.ada, name: "Ada Lovelace", isHidden: false, birthDate: "1815-12-10" },
  { id: IDS.jose, name: "José Núñez", isHidden: false },
  { id: IDS.joseph, name: "Joseph Núñez", isHidden: false },
  { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", name: "", isHidden: false },
];

export function asset(overrides: Partial<Asset> & { id: string }): Asset {
  return {
    type: "IMAGE",
    originalFileName: "IMG_0001.jpg",
    originalMimeType: "image/jpeg",
    localDateTime: "2024-06-15T07:12:00.000Z",
    fileCreatedAt: "2024-06-15T12:12:00.000Z",
    width: 4032,
    height: 3024,
    duration: null,
    isFavorite: false,
    visibility: "timeline",
    exifInfo: { city: "Playa Example", state: "Quintana Roo", country: "Mexico" },
    people: [],
    tags: [],
    ...overrides,
  };
}

export const ASSETS: Record<string, Asset> = {
  [IDS.beach]: asset({
    id: IDS.beach,
    originalFileName: "IMG_0001.jpg",
    originalPath: "/data/library/ada/2024/Beach Trip/IMG_0001.jpg",
    people: [
      { id: IDS.ada, name: "Ada Lovelace" },
      { id: "ffffffff-ffff-4fff-8fff-ffffffffffff", name: "" },
    ],
    exifInfo: {
      city: "Playa Example",
      state: "Quintana Roo",
      country: "Mexico",
      make: "Apple",
      model: "iPhone 15",
      latitude: 20.5,
      longitude: -87.1,
      description: "  Sunrise walk ",
      timeZone: "UTC-5",
      fileSizeInByte: 1234,
    },
    tags: [{ id: "t1", name: "trip", value: "Travel/2024" }],
  }),
  [IDS.receipt]: asset({
    id: IDS.receipt,
    originalFileName: "IMG_0002.png",
    localDateTime: "2024-07-01T13:00:00.000Z",
    exifInfo: {},
  }),
  [IDS.video]: asset({
    id: IDS.video,
    type: "VIDEO",
    originalFileName: "IMG_0003.MOV",
    duration: 63_290,
  }),
};

export const OCR: Record<string, OcrLine[]> = {
  [IDS.receipt]: [
    line(IDS.receipt, "TOTAL $12.50", 0.1, 0.8),
    line(IDS.receipt, "Corner Bakery", 0.1, 0.1),
    line(IDS.receipt, "Receipt #4411", 0.6, 0.1),
    line(IDS.receipt, "Thank you", 0.1, 0.9),
  ],
};

function line(assetId: string, text: string, x: number, y: number): OcrLine {
  return {
    id: `${assetId}-${text}`,
    assetId,
    text,
    textScore: 0.99,
    boxScore: 0.99,
    x1: x,
    y1: y,
    x2: x + 0.3,
    y2: y,
    x3: x + 0.3,
    y3: y + 0.05,
    x4: x,
    y4: y + 0.05,
  };
}

export const ALBUMS: Album[] = [
  {
    id: IDS.trip,
    albumName: "Beach Trip 2024",
    assetCount: 12,
    startDate: "2024-06-14T00:00:00.000Z",
    endDate: "2024-06-20T00:00:00.000Z",
    shared: false,
  },
  {
    id: "99999999-9999-4999-8999-999999999999",
    albumName: "Beach Day",
    assetCount: 3,
    startDate: null,
    endDate: null,
    shared: true,
  },
];

export const PLACES: Record<string, string[]> = {
  city: ["Playa Example", "Ciudad de México", "Ciudad de Mexico", "Zürich"],
  state: ["Quintana Roo", "Texas"],
  country: ["Mexico", "Switzerland", "United States"],
  "camera-make": ["Apple", "FUJIFILM"],
  "camera-model": ["iPhone 15", "iPhone 15 Pro", "X-T5"],
  "camera-lens-model": ["iPhone 15 back camera 6.86mm f/1.78", "XF23mmF2 R WR"],
};

export const TAGS: Tag[] = [
  { id: "71717171-7171-4717-8717-717171717171", name: "Travel", value: "Travel", parentId: null },
  {
    id: "72727272-7272-4727-8727-727272727272",
    name: "2024",
    value: "Travel/2024",
    parentId: "71717171-7171-4717-8717-717171717171",
  },
  { id: "73737373-7373-4737-8737-737373737373", name: "2024", value: "Family/2024" },
  { id: "74747474-7474-4747-8747-747474747474", name: "Recetas", value: "Recetas" },
];

/** Newest first, as Immich answers. */
export const TIME_BUCKETS: TimeBucket[] = [
  { timeBucket: "2024-07-01", count: 4 },
  { timeBucket: "2024-06-01", count: 30 },
  { timeBucket: "2023-12-01", count: 5 },
  { timeBucket: "2023-01-01", count: 7 },
  { timeBucket: "2021-08-01", count: 2 },
];

export interface Recorded {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Headers;
  body?: any;
}

export interface FakeImmich {
  fetch: typeof globalThis.fetch;
  calls: Recorded[];
  /** Calls to one endpoint, matched on method and path without the query string. */
  callsTo(method: string, path: string): Recorded[];
  /** What `GET /api-keys/me` reports per key; a key not listed here is rejected with 401. */
  apiKeys: Map<string, string[]>;
  /** Accounts that can sign in with a password: email to password. */
  users: Map<string, string>;
  /** Keys created through `POST /api-keys`, newest last. */
  createdKeys: Array<{
    id: string;
    name: string;
    secret: string;
    permissions: string[];
    createdAt: string;
  }>;
  /** The instant `POST /api-keys` stamps on a new key; tests move it to age keys. */
  clock: { now: string };
  /** Session tokens that are signed in right now. */
  sessions: Set<string>;
  /**
   * The photos an id lookup, the trash and a restore work on: `ASSETS` unless a test adds its
   * own. Their owner is "u1", as is every key here, unless `ownerId` says otherwise.
   */
  photos: Map<string, Asset>;
  /** Immich's trash settings. */
  trash: { enabled: boolean; days: number };
  /** Overrides the response for one endpoint; it gets the request's init, signal included. */
  respond(
    method: string,
    path: string,
    response: (init?: RequestInit) => Response | Promise<Response>,
  ): void;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** `total` is the page's own size, as Immich 3.4 answers it: never the number of matches. */
function page(items: Asset[], extra: Record<string, unknown> = {}) {
  return {
    albums: { total: 0, count: 0, items: [], facets: [] },
    assets: {
      total: items.length,
      count: items.length,
      items,
      facets: [],
      nextPage: null,
      nextCursor: null,
      ...extra,
    },
  };
}

/** What `POST /search/statistics` counts, whatever the filter: more than any page here holds. */
export const MATCHES = 4711;

export const READ_PERMISSIONS = ["asset.read", "asset.view", "person.read", "album.read"];
/** What a key created by sign-in holds. */
export const CREATED_PERMISSIONS = [...READ_PERMISSIONS, "tag.read", "asset.statistics"];

export function fakeImmich(): FakeImmich {
  const calls: Recorded[] = [];
  const apiKeys = new Map<string, string[]>([["k", CREATED_PERMISSIONS]]);
  const users = new Map<string, string>();
  const sessions = new Set<string>();
  const createdKeys: FakeImmich["createdKeys"] = [];
  let serial = 0;
  const clock = { now: "2026-11-21T12:00:00.000Z" };
  const overrides = new Map<string, (init?: RequestInit) => Response | Promise<Response>>();
  const photos = new Map(Object.entries(ASSETS).map(([id, photo]) => [id, { ...photo }]));
  const trash = { enabled: true, days: 30 };

  /** Immich checks every id first, and refuses the whole request over one it does not like. */
  const changePhotos = (
    body: any,
    headers: Headers,
    change: (photo: Asset) => void,
  ): Response | undefined => {
    const permissions = apiKeys.get(headers.get("x-api-key") ?? "") ?? [];
    if (!permissions.includes("asset.delete") && !permissions.includes("all")) {
      return json({ message: "Missing required permission: asset.delete" }, 403);
    }
    const chosen = (body.ids as string[]).map((id) => photos.get(id));
    if (chosen.some((photo) => !photo || (photo.ownerId ?? "u1") !== "u1")) {
      return json({ message: "Not found or no asset.delete access" }, 400);
    }
    for (const photo of chosen as Asset[]) change(photo);
    return undefined;
  };

  const route = (
    method: string,
    path: string,
    search: URLSearchParams,
    body: any,
    headers: Headers,
  ): Response => {
    if (method === "POST" && path === "/api/auth/login") {
      const email = typeof body?.email === "string" ? body.email : "";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return json({ message: ["email must be an email"] }, 400);
      }
      // Immich stores and compares emails in lower case.
      if (users.get(email.toLowerCase()) !== body.password) {
        return json({ message: "Incorrect email or password" }, 401);
      }
      const accessToken = `session-${++serial}`;
      sessions.add(accessToken);
      return json({ accessToken, userId: "u1", userEmail: body.email }, 201);
    }
    const session = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    if (method === "POST" && path === "/api/auth/logout") {
      sessions.delete(session);
      return json({ successful: true, redirectUri: "/auth/login" });
    }
    if (path === "/api/api-keys" || /^\/api\/api-keys\/[^/]+$/.test(path)) {
      if (path !== "/api/api-keys/me" && !sessions.has(session)) {
        return json({ message: "Authentication required" }, 401);
      }
    }
    if (method === "GET" && path === "/api/api-keys") {
      return json(createdKeys.map(({ secret: _secret, ...rest }) => rest));
    }
    if (method === "POST" && path === "/api/api-keys") {
      if (!Array.isArray(body?.permissions) || body.permissions.length === 0) {
        return json({ message: ["permissions must contain at least 1 elements"] }, 400);
      }
      const created = {
        id: `key-${++serial}`,
        name: body.name,
        permissions: body.permissions,
        secret: `created-secret-${serial}-0000000000`,
        createdAt: clock.now,
      };
      createdKeys.push(created);
      apiKeys.set(created.secret, created.permissions);
      const { secret, ...apiKey } = created;
      return json({ ...apiKey, secret, apiKey }, 201);
    }
    const keyId = /^\/api\/api-keys\/([^/]+)$/.exec(path);
    if (method === "DELETE" && keyId && keyId[1] !== "me") {
      const at = createdKeys.findIndex((key) => key.id === keyId[1]);
      if (at < 0) return json({ message: "API Key not found" }, 400);
      apiKeys.delete(createdKeys.splice(at, 1)[0].secret);
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && path === "/api/api-keys/me") {
      const permissions = apiKeys.get(headers.get("x-api-key") ?? "");
      if (!permissions) return json({ message: "Invalid API key" }, 401);
      return json({ id: "12121212-1212-4121-8121-121212121212", name: "Claude", permissions });
    }
    if (method === "POST" && path === "/api/search/smart") {
      return json(page([ASSETS[IDS.beach], ASSETS[IDS.video]]));
    }
    if (method === "GET" && path === "/api/server/features") return json({ trash: trash.enabled });
    if (method === "GET" && path === "/api/server/config") return json({ trashDays: trash.days });
    if (method === "DELETE" && path === "/api/assets") {
      const refused = changePhotos(body, headers, (photo) => {
        photo.isTrashed = true;
      });
      return refused ?? new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/api/trash/restore/assets") {
      const refused = changePhotos(body, headers, (photo) => {
        photo.isTrashed = false;
      });
      // As Immich does, it counts what it was sent, not what was in the trash.
      return refused ?? json({ count: body.ids.length });
    }
    if (method === "POST" && path === "/api/search/metadata" && body?.filter?.or?.[0]?.id) {
      const ids: string[] = body.filter.or.map((branch: any) => branch.id.eq);
      const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!ids.every((id) => uuid4.test(id))) return json({ message: ["Invalid UUID"] }, 400);
      const found = [...photos.values()].filter(
        (photo) => ids.includes(photo.id) && body.filter.visibility.in.includes(photo.visibility),
      );
      return json(page(found.slice(0, body.size)));
    }
    if (method === "POST" && path === "/api/search/metadata") {
      if (body?.filter?.ocr) return json(page([ASSETS[IDS.receipt]], { nextCursor: "c2" }));
      return json(page(Object.values(ASSETS), { nextCursor: body?.cursor ? null : "c1" }));
    }
    if (method === "POST" && path === "/api/search/statistics") {
      const permissions = apiKeys.get(headers.get("x-api-key") ?? "") ?? [];
      if (!permissions.includes("asset.statistics") && !permissions.includes("all")) {
        return json({ message: "Missing required permission: asset.statistics" }, 403);
      }
      return json({ total: MATCHES });
    }
    if (method === "GET" && path === "/api/search/person") {
      const wanted = (search.get("name") ?? "")
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase();
      return json(
        PEOPLE.filter((p) =>
          p.name
            .normalize("NFD")
            .replace(/\p{Diacritic}/gu, "")
            .toLowerCase()
            .includes(wanted),
        ),
      );
    }
    if (method === "GET" && path === "/api/people") {
      return json({ total: PEOPLE.length, hidden: 0, hasNextPage: true, people: PEOPLE });
    }
    if (method === "GET" && path === "/api/search/suggestions") {
      const values = PLACES[search.get("type") ?? ""] ?? [];
      // Models are scoped by make, as in Immich.
      if (search.get("type") === "camera-model" && search.get("make")) {
        const apple = search.get("make") === "Apple";
        return json(values.filter((model) => model.startsWith("iPhone") === apple));
      }
      return json(values);
    }
    if (method === "GET" && path === "/api/timeline/buckets") {
      // As Immich does: other people's photos cannot be combined with favorites.
      if (search.get("withPartners") === "true" && search.has("isFavorite")) {
        return json({ message: "Only non-favorited assets can be requested for other users" }, 400);
      }
      return json(TIME_BUCKETS);
    }
    if (method === "GET" && path === "/api/tags") {
      const permissions = apiKeys.get(headers.get("x-api-key") ?? "") ?? [];
      if (!permissions.includes("tag.read") && !permissions.includes("all")) {
        return json({ message: "Missing required permission: tag.read" }, 403);
      }
      return json(TAGS);
    }
    if (method === "GET" && path === "/api/albums") {
      if (search.get("assetId") === IDS.beach) return json([ALBUMS[0]]);
      if (search.get("assetId")) return json([]);
      return json(ALBUMS);
    }
    const ocr = /^\/api\/assets\/([^/]+)\/ocr$/.exec(path);
    if (method === "GET" && ocr) return json(OCR[ocr[1]] ?? []);
    const thumb = /^\/api\/assets\/([^/]+)\/thumbnail$/.exec(path);
    if (method === "GET" && thumb) {
      const size = search.get("size");
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { "content-type": size === "thumbnail" ? "image/webp" : "image/jpeg" },
      });
    }
    const one = /^\/api\/assets\/([^/]+)$/.exec(path);
    if (method === "GET" && one) {
      const found = ASSETS[one[1]];
      return found ? json(found) : json({ message: "Not found or no asset.read access" }, 400);
    }
    return json({ message: `fake: no route for ${method} ${path}` }, 500);
  };

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({
      method,
      path: url.pathname,
      search: url.searchParams,
      headers: new Headers(init?.headers),
      body,
    });
    const override = overrides.get(`${method} ${url.pathname}`);
    if (override) return override(init);
    return route(method, url.pathname, url.searchParams, body, new Headers(init?.headers));
  }) as typeof globalThis.fetch;

  return {
    fetch,
    calls,
    apiKeys,
    users,
    createdKeys,
    sessions,
    photos,
    trash,
    clock,
    callsTo: (method, path) => calls.filter((c) => c.method === method && c.path === path),
    respond: (method, path, response) => overrides.set(`${method} ${path}`, response),
  };
}

/** A response that never comes: the request hangs until its signal aborts it. */
export const stall = (init?: RequestInit): Promise<Response> =>
  new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

export const BASE = "https://photos.example.test";
