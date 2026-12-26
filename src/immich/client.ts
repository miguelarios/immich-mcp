import { ImmichMcpError, InputError, NotFoundError } from "../errors.js";
import type {
  Album,
  ApiKeyInfo,
  Asset,
  ImageBytes,
  MetadataSearchRequest,
  OcrLine,
  PeoplePage,
  PersonRef,
  SearchFilter,
  SearchResponse,
  SmartSearchRequest,
  SuggestionScope,
  SuggestionType,
  Tag,
  ThumbnailSize,
  TimeBucket,
  TimeBucketFilter,
} from "./types.js";

type Fetch = typeof globalThis.fetch;

/** Largest image this server will pass to a model. Immich previews are ~0.1–0.5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * A thin, typed client over the Immich REST API.
 *
 * It holds no state beyond configuration, so one instance is shared by every
 * MCP session. All calls are reads (GETs and the search POSTs) except the two
 * under "changes", which only the opt-in upkeep tools make. Neither can delete
 * for good, and the calls that could (`force`, emptying the trash) are not here
 * on purpose, since the permission they need is the same one.
 */
export interface ImmichClientConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
}

export class ImmichClient {
  private readonly fetchImpl: Fetch;

  constructor(
    private readonly config: ImmichClientConfig,
    fetchImpl: Fetch = globalThis.fetch,
  ) {
    this.fetchImpl = fetchImpl;
  }

  /** The same client, whose calls also end when `signal` does. */
  until(signal: AbortSignal): ImmichClient {
    return new ImmichClient(this.config, (url, init) =>
      this.fetchImpl(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }),
    );
  }

  /** The key this client calls with: its name and what it is allowed to do. */
  currentApiKey(): Promise<ApiKeyInfo> {
    return this.json("GET", "/api-keys/me");
  }

  smartSearch(body: SmartSearchRequest): Promise<SearchResponse> {
    return retryDropped(() => this.json("POST", "/search/smart", body));
  }

  metadataSearch(body: MetadataSearchRequest): Promise<SearchResponse> {
    return retryDropped(() => this.json("POST", "/search/metadata", body));
  }

  /** How many assets a filter matches, over all pages. Needs `asset.statistics`. */
  countAssets(filter: SearchFilter): Promise<{ total: number }> {
    return this.json("POST", "/search/statistics", { filter });
  }

  getAsset(id: string): Promise<Asset> {
    return this.json("GET", `/assets/${encodeURIComponent(id)}`);
  }

  getAssetOcr(id: string): Promise<OcrLine[]> {
    return retryDropped(() => this.json("GET", `/assets/${encodeURIComponent(id)}/ocr`));
  }

  /** Albums the asset belongs to. */
  getAlbumsForAsset(assetId: string): Promise<Album[]> {
    return retryDropped(() => this.json("GET", `/albums?assetId=${encodeURIComponent(assetId)}`));
  }

  listAlbums(): Promise<Album[]> {
    return this.json("GET", "/albums");
  }

  /** Named people whose name matches; Immich matches accent- and case-insensitively. */
  searchPeople(name: string): Promise<PersonRef[]> {
    return this.json("GET", `/search/person?name=${encodeURIComponent(name)}&withHidden=false`);
  }

  listPeople(page: number, size: number): Promise<PeoplePage> {
    return this.json("GET", `/people?page=${page}&size=${size}&withHidden=false`);
  }

  /** How many timeline photos each month has. Months without any are left out. */
  timeBuckets(filter: TimeBucketFilter): Promise<TimeBucket[]> {
    const query = new URLSearchParams({ visibility: "timeline" });
    for (const [key, value] of Object.entries(filter)) {
      if (value !== undefined) query.set(key, String(value));
    }
    // Partners shown in the timeline count, as in the searches. Immich refuses to combine them
    // with favorites, which are each person's own.
    if (!filter.isFavorite) query.set("withPartners", "true");
    return this.json("GET", `/timeline/buckets?${query}`);
  }

  /** The distinct values the library has for a place or camera field, optionally within a make. */
  suggestions(type: SuggestionType, scope: SuggestionScope = {}): Promise<string[]> {
    const query = new URLSearchParams({ type });
    // URLSearchParams would send an absent value as the text "undefined".
    for (const [key, value] of Object.entries(scope)) if (value) query.set(key, value);
    return this.json("GET", `/search/suggestions?${query}`);
  }

  /**
   * How many timeline assets carry a tag or one nested under it, trashed ones left out. Summed
   * over the timeline's months, because this needs only `asset.read` and `tag.read`, where
   * `/search/statistics` needs a permission that keys made by signing in may lack.
   */
  async countTimelineAssets(tagId: string): Promise<number> {
    const query = new URLSearchParams({ tagId, visibility: "timeline" });
    const months = await this.json<{ count: number }[]>("GET", `/timeline/buckets?${query}`);
    const total = Array.isArray(months)
      ? months.reduce((sum, month) => sum + month.count, 0)
      : Number.NaN;
    if (!Number.isInteger(total)) {
      throw new ImmichMcpError("UPSTREAM_ERROR", "Immich answered a tag's count without numbers.");
    }
    return total;
  }

  /** Every tag of the key's owner. Needs `tag.read`. */
  listTags(): Promise<Tag[]> {
    return this.json("GET", "/tags");
  }

  /**
   * Whether trashed photos are kept, and for how many days. With the trash off, or kept for 0
   * days, Immich deletes them for good the next night. Needs no permission.
   */
  async trashPolicy(): Promise<{ enabled: boolean; days: number }> {
    const [features, config] = await Promise.all([
      retryDropped(() => this.json<{ trash: boolean }>("GET", "/server/features")),
      retryDropped(() => this.json<{ trashDays: number }>("GET", "/server/config")),
    ]);
    // Anything but a clear yes is a no: what follows is moving photos there.
    return {
      enabled: features.trash === true,
      days: Number.isInteger(config.trashDays) ? config.trashDays : 0,
    };
  }

  // ----- changes ------------------------------------------------------------

  /**
   * Moves assets to the trash. Needs `asset.delete`. Immich refuses the whole request over one id
   * that is unknown or someone else's.
   */
  async trashAssets(ids: string[]): Promise<void> {
    await this.request("DELETE", "/assets", { ids, force: false }, "application/json");
  }

  /** Takes assets back out of the trash. Needs `asset.delete`; refuses as `trashAssets` does. */
  async restoreAssets(ids: string[]): Promise<void> {
    await this.request("POST", "/trash/restore/assets", { ids }, "application/json");
  }

  // ----- images -------------------------------------------------------------

  async thumbnail(
    id: string,
    size: ThumbnailSize,
    maxBytes = MAX_IMAGE_BYTES,
  ): Promise<ImageBytes> {
    const response = await this.request(
      "GET",
      `/assets/${encodeURIComponent(id)}/thumbnail?size=${size}`,
      undefined,
      "image/*",
    );
    const mimeType = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!mimeType.startsWith("image/")) {
      await response.body?.cancel().catch(() => undefined);
      throw new ImmichMcpError(
        "UPSTREAM_ERROR",
        `Immich returned "${mimeType || "no content type"}" for the ${size} image, not an image.`,
      );
    }
    const tooBig = (bytes: number) =>
      new ImmichMcpError(
        "UPSTREAM_ERROR",
        `The ${size} image is over the ${maxBytes}-byte limit (${bytes}+ bytes).`,
      );
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw tooBig(declared);
    }
    const data = await readCapped(response, maxBytes, tooBig).catch((err) => {
      throw err instanceof ImmichMcpError ? err : this.networkError(err);
    });
    return { mimeType, data };
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, body, "application/json");
    // Read apart from parsing: a connection can also drop halfway through the body.
    const text = await response.text().catch((err) => {
      throw this.networkError(err);
    });
    return JSON.parse(text) as T;
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    accept: string,
  ): Promise<Response> {
    const url = `${this.config.baseUrl}/api${path}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          "x-api-key": this.config.apiKey,
          accept,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (err) {
      throw this.networkError(err);
    }

    if (response.ok) return response;
    throw await toHttpError(response);
  }

  /** What `fetch`, or reading its body, throws when no whole answer arrived. */
  private networkError(err: unknown): ImmichMcpError {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return new ImmichMcpError(
        "TIMEOUT",
        `Immich did not answer within ${this.config.timeoutMs} ms.`,
        true,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    const failure = new ImmichMcpError(
      "CONNECTION_FAILED",
      `Could not reach Immich: ${message}`,
      true,
    );
    failure.cause = err;
    return failure;
  }
}

/**
 * Runs a read again, once, when its connection dropped: a kept-alive connection
 * that Immich had just closed, or a restart. Never after a timeout, connecting
 * included, which would double the wait. Only for calls that change nothing;
 * sign-in, which creates keys, has its own fetch and does not come through here.
 */
async function retryDropped<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof ImmichMcpError) || err.code !== "CONNECTION_FAILED") throw err;
    const { code } = ((err.cause as Error | undefined)?.cause ?? {}) as { code?: unknown };
    if (/TIMEOUT|TIMEDOUT/.test(String(code))) throw err;
    return read();
  }
}

/**
 * Reads a body with a running byte count, aborting as soon as it passes `max`.
 * The Content-Length check alone does not bound memory: a chunked response has
 * none, and `arrayBuffer()` would buffer all of it before any check ran.
 */
async function readCapped(
  response: Response,
  max: number,
  tooBig: (bytes: number) => Error,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooBig(total);
    }
    chunks.push(value);
  }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

async function upstreamMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    const message = parsed.message;
    if (Array.isArray(message)) return message.join("; ");
    if (typeof message === "string") return message;
  } catch {
    // not JSON; fall through
  }
  return text.slice(0, 300) || response.statusText;
}

async function toHttpError(response: Response): Promise<ImmichMcpError> {
  const message = await upstreamMessage(response);
  switch (response.status) {
    case 401:
      return new ImmichMcpError("AUTH_FAILED", `Immich rejected the API key: ${message}`);
    case 403:
      return new ImmichMcpError(
        "FORBIDDEN",
        `The API key lacks a permission for this call: ${message}`,
      );
    case 404:
      return new NotFoundError(message);
    case 400:
      // Immich answers 400, not 404, for an asset that does not exist or is not visible.
      if (/not found|no .*access/i.test(message)) return new NotFoundError(message);
      return new InputError(`Immich rejected the request: ${message}`);
    default:
      return new ImmichMcpError(
        "UPSTREAM_ERROR",
        `Immich answered ${response.status}: ${message}`,
        response.status >= 500 || response.status === 429,
      );
  }
}
