import { ImmichMcpError, InputError, NotFoundError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type {
  Album,
  Asset,
  AssetType,
  AssetVisibility,
  ImageBytes,
  OcrLine,
  PersonRef,
  SearchAssetPage,
  SearchFilter,
  SearchOrderField,
  SuggestionScope,
  SuggestionType,
  Tag,
  ThumbnailSize,
} from "../immich/types.js";
import { takenRange, wallClock } from "./dates.js";
import { countPhotosByTag, tagCountNote } from "./tagCounts.js";
import { containsPattern, fold, isUuid } from "./text.js";
import { type Skipped, type TrashPlan, planTrash, restore, trash } from "./trash.js";
import { yearlyRanges } from "./yearly.js";

/** The filters every search tool accepts, in the words a model uses. */
export interface CommonFilters {
  /** Names (or person ids) that must all appear in the photo. */
  people?: string[];
  /** Album name or id. */
  album?: string;
  /** Where it was taken. */
  place?: { city?: string; state?: string; country?: string };
  /** When it was taken: calendar periods or timestamps, both ends inclusive. */
  taken?: { from?: string; to?: string; everyYear?: string };
  /** What it was taken with. */
  camera?: { make?: string; model?: string; lens?: string };
  /** Tag names, paths or ids that must all be on the photo. */
  tags?: string[];
  /** Only photos with no tag at all. */
  untagged?: boolean;
  /** At least this many stars (1-5). */
  minRating?: number;
  /** Only photos with no star rating. */
  unrated?: boolean;
  mediaType?: "photo" | "video" | "any";
  favoritesOnly?: boolean;
  includeArchived?: boolean;
}

/** Immich's largest page. */
const COMPANION_PAGE = 1000;
const COMPANION_MAX_PAGES = 20;
/** No further page is started after this; one already running still has the request timeout. */
const COMPANION_BUDGET_MS = 15_000;

export interface PhotoSummary {
  id: string;
  type: "photo" | "video" | "other";
  /** Wall-clock time where it was taken, `YYYY-MM-DDTHH:mm:ss`, no zone. */
  takenAt: string;
  fileName: string;
  location?: string;
  description?: string;
  people?: string[];
  isFavorite: boolean;
  durationSeconds?: number;
  url: string;
}

/** One photo of a `viewPhotos` call: its thumbnail, or why there is none. */
export type ViewedPhoto = { id: string; image: ImageBytes } | { id: string; missing: string };

/** What a search resolved the caller's names to, so the model can see what was matched. */
export interface AppliedFilters {
  people?: { id: string; name: string }[];
  album?: { id: string; name: string };
  city?: string;
  state?: string;
  country?: string;
  takenAt?: { gte?: string; lt?: string; lte?: string };
  /** The days searched in each year, and the first and last year they were searched in. */
  everyYear?: { days: string; firstYear: number; lastYear: number };
  cameraMake?: string;
  cameraModel?: string;
  lens?: string;
  tags?: { id: string; name: string }[];
  untagged?: boolean;
  minRating?: number;
  unrated?: boolean;
  mediaType?: "photo" | "video";
  favoritesOnly?: boolean;
  includeArchived?: boolean;
}

/** A search result with the OCR lines that matched, or a note that they could not be read. */
export interface TextMatch extends PhotoSummary {
  matchedText?: string[];
  unavailable?: "matchedText"[];
}

export interface LibraryOptions {
  publicUrl: string;
  timeZone: string;
  /** How long album and place lists are cached. */
  cacheTtlMs?: number;
}

/** How long a caller waits for a request someone else started before a second one starts. */
const SHARED_WAIT_MS = 2_000;
/** How long after a first lost request callers may share yet another; the first retry is free. */
const SHARED_RETRY_MS = 500;

/** A name list as it was last loaded, and the request that is loading it now. */
interface Cached<T> {
  list?: T;
  expires: number;
  loading?: { list: Promise<T>; since: number };
}

/** How long a finished search waits for its count, which runs beside it. */
const COUNT_GRACE_MS = 1_000;
/** After a count that slow, how long searches do without one, so that not each of them waits. */
const COUNT_PAUSE_MS = 60_000;

/** The number of matches, or, with a note saying so, the fewest there can be. */
interface MatchTotal {
  total: number;
  totalNote?: string;
}

const OCR_CONCURRENCY = 8;
/** A side lookup is never given up sooner than this... */
const SIDE_LOOKUP_MS = 3_000;
/** ...nor before it has taken this many times as long as the slowest one that was answered. */
const SLOWER_THAN_ANSWERED = 3;
/** With more than this many waiting at once, it is Immich that stalls, not a lookup. */
const STUCK_AT_MOST = OCR_CONCURRENCY / 2;
const SIDE_LOOKUP_TICK_MS = 100;

/**
 * Something derived from a cached list, computed on first use and kept as long as that very
 * array: a reloaded list is a new array, so it is never answered from an old one. Lists passed
 * here must not be changed in place.
 */
function oncePerList<T, R extends object>(derive: (list: T[]) => R): (list: T[]) => R {
  const derived = new WeakMap<T[], R>();
  return (list) => {
    let value = derived.get(list);
    if (!value) {
      value = derive(list);
      derived.set(list, value);
    }
    return value;
  };
}

// Folded names by position, and display order as positions, so each costs one array per list.
const albumKeys = oncePerList((albums: Album[]) => albums.map((album) => fold(album.albumName)));
const tagKeys = oncePerList((tags: Tag[]) => tags.map((tag) => fold(tag.value)));
const tagNameKeys = oncePerList((tags: Tag[]) => tags.map((tag) => fold(tag.name)));
const knownKeys = oncePerList((known: string[]) => known.map((entry) => fold(entry)));
const albumsNewestFirst = oncePerList((albums: Album[]) =>
  [...albums.keys()].sort((a, b) =>
    (albums[b].endDate ?? "").localeCompare(albums[a].endDate ?? ""),
  ),
);
const tagsByPath = oncePerList((tags: Tag[]) =>
  [...tags.keys()].sort((a, b) => tags[a].value.localeCompare(tags[b].value)),
);

/** Most photos one `viewPhotos` call takes: a full default page of any search. */
export const MAX_VIEW_PHOTOS = 25;
const VIEW_CONCURRENCY = 6;
/** How long one `viewPhotos` call may take; photos not read by then are reported as missing. */
const VIEW_PHOTOS_MS = 15_000;
/**
 * Image bytes one `viewPhotos` call returns, and the largest single image in it. Immich's default
 * thumbnails are 10-30 KB, so these only bite when an admin has raised the thumbnail size.
 */
const VIEW_PHOTOS_BYTES = 2 * 1024 * 1024;
const VIEW_PHOTOS_IMAGE_BYTES = 1024 * 1024;

/**
 * The workflows behind the tools. It turns what a person would say ("photos of
 * Ada at the beach in Cancún, summer 2024") into Immich's filter language —
 * names to ids, places to the exact spelling Immich stored, dates to instants —
 * and shapes results into something a model can read without the 40-field
 * asset payload.
 */
export class PhotoLibrary {
  private readonly cacheTtlMs: number;
  private readonly albums: Cached<Album[]> = { expires: 0 };
  private readonly tags: Cached<Tag[]> = { expires: 0 };
  private readonly known = new Map<SuggestionType, Cached<string[]>>();
  /** Until when counting is not tried, because Immich refused it to this key or was too slow. */
  private countRefusedUntil = 0;
  private countPausedUntil = 0;

  constructor(
    readonly client: ImmichClient,
    private readonly options: LibraryOptions,
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? 5 * 60_000;
  }

  get timeZone(): string {
    return this.options.timeZone;
  }

  // ----- resolution ---------------------------------------------------------

  async resolvePerson(ref: string): Promise<{ id: string; name: string }> {
    const value = ref.trim();
    if (!value) throw new InputError("A person name cannot be empty.");
    if (isUuid(value)) return { id: value, name: value };

    const matches = (await this.client.searchPeople(value)).filter(
      (person) => person.name && !person.isHidden,
    );
    if (matches.length === 0) {
      throw new NotFoundError(
        `No named person matches "${value}". Call list_people to see the names Immich knows.`,
      );
    }
    const wanted = fold(value);
    const ambiguous = (candidates: PersonRef[]) =>
      new InputError(
        `"${value}" matches several people: ${candidates
          .slice(0, 10)
          .map((person) => person.name)
          .join(", ")}. Pass the full name or the person id.`,
      );
    const exact = matches.filter((person) => fold(person.name) === wanted);
    if (exact.length === 1) return pick(exact[0]);
    if (exact.length > 1) throw ambiguous(exact);
    // "Jose" for "José Núñez": a unique match on the first name is what the user meant.
    const byFirst = matches.filter((person) => fold(person.name).split(" ")[0] === wanted);
    if (byFirst.length === 1) return pick(byFirst[0]);
    // A sole candidate is accepted only when the query starts one of its words, so
    // "nunez" finds "José Núñez" but "li" does not silently become "Olivia".
    const byWord = matches.filter((person) =>
      fold(person.name)
        .split(" ")
        .some((word) => word.startsWith(wanted)),
    );
    if (byWord.length === 1) return pick(byWord[0]);
    if (matches.length > 1 || byWord.length > 1)
      throw ambiguous(byWord.length > 1 ? byWord : matches);
    throw new NotFoundError(
      `No named person matches "${value}" (closest: ${matches[0].name}). Pass the full name or call list_people.`,
    );
  }

  async resolveAlbum(ref: string): Promise<{ id: string; name: string }> {
    const value = ref.trim();
    if (!value) throw new InputError("An album name cannot be empty.");
    const albums = await this.listAlbums();
    if (isUuid(value)) {
      const album = albums.find((entry) => entry.id === value);
      return { id: value, name: album?.albumName ?? value };
    }
    const wanted = fold(value);
    const keys = albumKeys(albums);
    const exact = albums.filter((_, i) => keys[i] === wanted);
    if (exact.length === 1) return { id: exact[0].id, name: exact[0].albumName };
    if (exact.length > 1) {
      throw new InputError(
        `${exact.length} albums are named "${exact[0].albumName}". Pass the album id from list_albums.`,
      );
    }
    const partial = albums.filter((_, i) => keys[i].includes(wanted));
    if (partial.length === 1) return { id: partial[0].id, name: partial[0].albumName };
    if (partial.length > 1) {
      const names = partial.slice(0, 10).map((album) => album.albumName);
      throw new InputError(`"${value}" matches several albums: ${names.join(", ")}.`);
    }
    throw new NotFoundError(`No album is named "${value}". Call list_albums to see them.`);
  }

  /**
   * Immich filters places and camera fields by exact, case-sensitive value, so
   * "cancun" finds nothing when it stored "Cancún". Resolve against the values
   * the library actually has.
   */
  async resolveKnown(kind: SuggestionType, label: string, ref: string): Promise<string[]> {
    const value = ref.trim();
    if (!value) throw new InputError(`${label} cannot be empty.`);
    const known = await this.knownValues(kind);
    const wanted = fold(value);
    const keys = knownKeys(known);
    // Every stored spelling that folds equal is searched: geocoding and EXIF can
    // store both "Cancún" and "Cancun" for the same place.
    const exact = known.filter((_, i) => keys[i] === wanted);
    if (exact.length > 0) return exact;
    const close = known.filter((_, i) => keys[i].includes(wanted)).slice(0, 10);
    const hint = close.length > 0 ? ` Close matches: ${close.join(", ")}.` : "";
    throw new NotFoundError(`No photos have ${label} "${value}".${hint}`);
  }

  resolvePlace(kind: "city" | "state" | "country", ref: string): Promise<string[]> {
    return this.resolveKnown(kind, kind, ref);
  }

  /** As resolvePlace, but a name that matches nothing is answered with what would. */
  private async placeOrHint(kind: PlaceKind, ref: string): Promise<string[]> {
    try {
      return await this.resolvePlace(kind, ref);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
      throw new NotFoundError(err.message + placeHint(kind, await this.knownValues(kind)));
    }
  }

  /** A tag by id, full path ("Travel/2024") or, when only one tag ends in it, its last part. */
  async resolveTag(ref: string): Promise<{ id: string; name: string }> {
    const value = ref.trim();
    if (!value) throw new InputError("A tag cannot be empty.");
    const tags = await this.listTags();
    if (isUuid(value)) {
      const tag = tags.find((entry) => entry.id === value);
      return { id: value, name: tag?.value ?? value };
    }
    const wanted = fold(value);
    const several = (candidates: Tag[]) =>
      new InputError(
        `"${value}" matches several tags: ${candidates
          .slice(0, 10)
          .map((tag) => tag.value)
          .join(", ")}. Pass the full path.`,
      );
    const keyed = (keys: string[], matches: (key: string) => boolean) =>
      tags.filter((_, i) => matches(keys[i]));
    for (const find of [
      () => keyed(tagKeys(tags), (key) => key === wanted),
      () => keyed(tagNameKeys(tags), (key) => key === wanted),
      () => keyed(tagKeys(tags), (key) => key.includes(wanted)),
    ]) {
      const candidates = find();
      if (candidates.length === 1) return { id: candidates[0].id, name: candidates[0].value };
      if (candidates.length > 1) throw several(candidates);
    }
    throw new NotFoundError(`No tag matches "${value}". Call list_tags to see them.`);
  }

  /**
   * Callers that need a list while it is loading share that request. One lost
   * request must not fail them all, so when it fails they share another, and when
   * it takes over {@link SHARED_WAIT_MS} they take the first answer of two. The
   * caller that started a request gets its error, so a caller starts at most one
   * and there are never more than without sharing. Failures are not cached.
   */
  private async cached<T>(
    cache: Cached<T>,
    load: () => Promise<T>,
    retryUntil?: number,
  ): Promise<T> {
    const running = cache.loading;
    const first = this.joinOrLoad(cache, load);
    if (!running || first !== running.list) return first;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise<undefined>((resolve) => {
      const wait = running.since + SHARED_WAIT_MS - Date.now();
      timer = setTimeout(() => resolve(undefined), wait);
    });
    try {
      const list = await Promise.race([first, patience]);
      if (list) return list;
    } catch (err) {
      if (isRefusal(err) || (retryUntil && Date.now() >= retryUntil)) throw err;
      return this.cached(cache, load, retryUntil ?? Date.now() + SHARED_RETRY_MS);
    } finally {
      clearTimeout(timer);
    }
    // Compared by request, not by age: the timer may fire a moment early.
    const second =
      cache.loading === running ? this.load(cache, load) : this.joinOrLoad(cache, load);
    return Promise.race([answerOr(first, second), answerOr(second, first)]);
  }

  /** The cached list, else a request that is still young, else a new request. */
  private joinOrLoad<T>(cache: Cached<T>, load: () => Promise<T>): Promise<T> {
    const { list, expires, loading } = cache;
    const now = Date.now();
    if (list && expires > now) return Promise.resolve(list);
    if (loading && now - loading.since < SHARED_WAIT_MS) return loading.list;
    return this.load(cache, load);
  }

  private load<T>(cache: Cached<T>, load: () => Promise<T>): Promise<T> {
    const since = Date.now();
    const expires = since + this.cacheTtlMs;
    const run = async () => {
      try {
        const list = await load();
        // An older request that answers last must not replace the newer list.
        if (expires >= cache.expires) Object.assign(cache, { list, expires });
        return list;
      } finally {
        if (cache.loading === loading) cache.loading = undefined;
      }
    };
    const loading = { list: run(), since };
    cache.loading = loading;
    return loading.list;
  }

  listAlbums(): Promise<Album[]> {
    return this.cached(this.albums, () => this.client.listAlbums());
  }

  listTags(): Promise<Tag[]> {
    return this.cached(this.tags, async () => {
      try {
        return await this.client.listTags();
      } catch (err) {
        if (err instanceof ImmichMcpError && err.code === "FORBIDDEN") {
          throw new ImmichMcpError(
            "FORBIDDEN",
            "This connection's Immich API key cannot read tags (it lacks tag.read). " +
              "Tell the user to reconnect the connector and sign in again, which creates a key that can; " +
              "every other filter works meanwhile.",
          );
        }
        throw err;
      }
    });
  }

  private knownValues(kind: SuggestionType): Promise<string[]> {
    let cache = this.known.get(kind);
    if (!cache) {
      cache = { expires: 0 };
      this.known.set(kind, cache);
    }
    return this.cached(cache, async () => (await this.client.suggestions(kind)).filter(Boolean));
  }

  /** Builds Immich's `filter` object and reports what each name resolved to. */
  async buildFilter(
    filters: CommonFilters,
  ): Promise<{ filter: SearchFilter; applied: AppliedFilters }> {
    const filter: SearchFilter = {};
    const applied: AppliedFilters = {};

    if (filters.untagged && filters.tags?.length) {
      throw new InputError(
        "untagged cannot be combined with tags: a photo has tags or it has none.",
      );
    }
    if (filters.unrated && filters.minRating !== undefined) {
      throw new InputError("unrated cannot be combined with minRating.");
    }

    const { place = {}, camera = {} } = filters;
    const [people, album, city, state, country, make, model, lens, tags] = await Promise.all([
      filters.people?.length
        ? Promise.all(filters.people.map((ref) => this.resolvePerson(ref)))
        : undefined,
      filters.album ? this.resolveAlbum(filters.album) : undefined,
      place.city ? this.placeOrHint("city", place.city) : undefined,
      place.state ? this.placeOrHint("state", place.state) : undefined,
      place.country ? this.placeOrHint("country", place.country) : undefined,
      camera.make ? this.resolveKnown("camera-make", "camera make", camera.make) : undefined,
      camera.model ? this.resolveKnown("camera-model", "camera model", camera.model) : undefined,
      camera.lens ? this.resolveKnown("camera-lens-model", "lens", camera.lens) : undefined,
      filters.tags?.length
        ? Promise.all(filters.tags.map((ref) => this.resolveTag(ref)))
        : undefined,
    ]);

    if (people) {
      // The same person given twice (by name and by id) counts once, keeping
      // the resolved name rather than the bare id.
      const byId = new Map<string, { id: string; name: string }>();
      for (const person of people) {
        const seen = byId.get(person.id);
        if (!seen || seen.name === seen.id) byId.set(person.id, person);
      }
      const unique = [...byId.values()];
      filter.personIds = everyId(unique);
      applied.people = unique;
    }
    if (album) {
      filter.albumIds = { any: [album.id] };
      applied.album = album;
    }
    if (city) {
      filter.city = { in: city };
      applied.city = city.join(" / ");
    }
    if (state) {
      filter.state = { in: state };
      applied.state = state.join(" / ");
    }
    if (country) {
      filter.country = { in: country };
      applied.country = country.join(" / ");
    }

    const taken = takenRange(filters.taken?.from, filters.taken?.to, this.options.timeZone);
    if (taken) {
      filter.takenAt = taken;
      applied.takenAt = taken;
    }
    const everyYear = filters.taken?.everyYear?.trim();
    if (everyYear) {
      const { ranges, ...years } = yearlyRanges(everyYear, taken, this.options.timeZone);
      filter.or = ranges.map((takenAt) => ({ takenAt }));
      applied.everyYear = { days: everyYear, ...years };
    }

    if (make) {
      filter.make = { in: make };
      applied.cameraMake = make.join(" / ");
    }
    if (model) {
      filter.model = { in: model };
      applied.cameraModel = model.join(" / ");
    }
    if (lens) {
      filter.lensModel = { in: lens };
      applied.lens = lens.join(" / ");
    }

    if (tags) {
      const unique = [...new Map(tags.map((tag) => [tag.id, tag])).values()];
      filter.tagIds = everyId(unique);
      applied.tags = unique;
    }
    if (filters.untagged) {
      filter.hasTags = { eq: false };
      applied.untagged = true;
    }

    if (filters.minRating !== undefined) {
      filter.rating = { gte: filters.minRating };
      applied.minRating = filters.minRating;
    }
    if (filters.unrated) {
      filter.rating = { eq: null };
      applied.unrated = true;
    }

    const mediaType = filters.mediaType ?? "any";
    if (mediaType !== "any") {
      filter.type = { eq: (mediaType === "video" ? "VIDEO" : "IMAGE") as AssetType };
      applied.mediaType = mediaType;
    }
    // Excludes stills from the AUDIO/OTHER bucket and, by visibility below, the
    // hidden video halves of Live Photos, which would otherwise show up as
    // duplicate "videos" of every match.
    if (mediaType === "any") filter.type = { in: ["IMAGE", "VIDEO"] };

    if (filters.favoritesOnly) {
      filter.isFavorite = { eq: true };
      applied.favoritesOnly = true;
    }

    const visibility: AssetVisibility[] = filters.includeArchived
      ? ["timeline", "archive"]
      : ["timeline"];
    filter.visibility = { in: visibility };
    if (filters.includeArchived) applied.includeArchived = true;
    // Unlike the old search fields, `filter` leaves trashed items in unless told otherwise.
    filter.trashedAt = { eq: null };

    return { filter, applied };
  }

  // ----- searches -----------------------------------------------------------

  /**
   * Smart search returns one ranked page: since Immich 3.2 the `filter` object
   * cannot be combined with the deprecated `page`, and smart search has no
   * cursor, so "more results" means a larger limit or narrower filters.
   */
  async searchByContext(args: { query: string; limit: number } & CommonFilters) {
    const query = args.query.trim();
    if (!query) throw new InputError("query cannot be empty.");
    const { filter, applied } = await this.buildFilter(args);
    const response = await this.client.smartSearch({
      query,
      size: args.limit,
      filter,
      withExif: true,
    });
    const page = response.assets;
    return {
      photos: page.items.map((asset) => this.summarize(asset)),
      count: page.count,
      applied,
    };
  }

  async searchByText(
    args: { text: string; limit: number; cursor?: string; includeText: boolean } & CommonFilters,
  ) {
    const text = args.text.trim();
    if (!text) throw new InputError("text cannot be empty.");
    const { filter, applied } = await this.buildFilter(args);
    filter.ocr = { matches: text };
    const totalFor = this.countMatches(filter, args.cursor);
    const response = await this.client.metadataSearch({
      size: args.limit,
      cursor: args.cursor,
      filter,
      withExif: true,
      withPeople: true,
    });
    const page = response.assets;
    const photos: TextMatch[] = page.items.map((asset) => this.summarize(asset));
    if (args.includeText) {
      const side = new SideLookups();
      const lines = await mapLimit(page.items, OCR_CONCURRENCY, (asset) =>
        side.read([] as OcrLine[], () => this.client.getAssetOcr(asset.id)),
      );
      photos.forEach((photo, index) => {
        const found = lines[index];
        if (found) photo.matchedText = matchingLines(found, text);
        else photo.unavailable = ["matchedText"];
      });
    }
    return {
      photos,
      count: page.count,
      ...(await totalFor(page)),
      nextCursor: page.nextCursor || null,
      applied,
    };
  }

  async searchByMetadata(
    args: {
      fileName?: string;
      path?: string;
      description?: string;
      limit: number;
      cursor?: string;
      sort?: "newest" | "oldest";
    } & CommonFilters,
  ) {
    const { filter, applied } = await this.buildFilter(args);
    if (args.fileName?.trim()) filter.originalFileName = { like: containsPattern(args.fileName) };
    if (args.path?.trim()) filter.originalPath = { like: containsPattern(args.path) };
    if (args.description?.trim()) filter.description = { like: containsPattern(args.description) };
    const totalFor = this.countMatches(filter, args.cursor);
    const field: SearchOrderField = "fileCreatedAt";
    const response = await this.client.metadataSearch({
      size: args.limit,
      cursor: args.cursor,
      filter,
      orderBy: { field, direction: args.sort === "oldest" ? "asc" : "desc" },
      withExif: true,
      withPeople: true,
    });
    const page = response.assets;
    return {
      photos: page.items.map((asset) => this.summarize(asset)),
      count: page.count,
      ...(await totalFor(page)),
      nextCursor: page.nextCursor || null,
      applied,
    };
  }

  /**
   * Starts counting what `filter` matches and returns how to get the total for a page of it.
   * Immich's searches report only the page's own size as `total`, so the count is a request of
   * its own, sent beside the search. The search never fails because of it, and waits for it
   * only `COUNT_GRACE_MS`; without a count, `total` is what the page proves and says so.
   */
  private countMatches(
    filter: SearchFilter,
    cursor: string | undefined,
  ): (page: SearchAssetPage) => Promise<MatchTotal> {
    const counting = this.count(filter);
    return async (page) => {
      if (!cursor && !page.nextCursor) return { total: page.items.length };
      const counted = await within(counting, COUNT_GRACE_MS);
      if (typeof counted === "number") return { total: counted };
      if (counted === undefined) this.countPausedUntil = Date.now() + COUNT_PAUSE_MS;
      const atLeast = page.items.length + (page.nextCursor ? 1 : 0);
      const why =
        counted === "refused"
          ? "This connection's Immich API key cannot count (it lacks asset.statistics). If the user wants a " +
            "number, tell them to reconnect the connector and sign in again, which creates a key that can, " +
            "or to add that permission to their own key."
          : "Immich did not give a count this time; calling again later may.";
      return {
        total: atLeast,
        totalNote: `NOT the total: at least ${atLeast} match, the real number is unknown. ${why}`,
      };
    };
  }

  /** The number of matches, or why there is none. Never rejects: nobody may be waiting. */
  private async count(filter: SearchFilter): Promise<number | "refused" | "failed"> {
    if (this.countRefusedUntil > Date.now()) return "refused";
    if (this.countPausedUntil > Date.now()) return "failed";
    try {
      const { total } = await this.client.countAssets(filter);
      return typeof total === "number" ? total : "failed";
    } catch (err) {
      if (!(err instanceof ImmichMcpError) || err.code !== "FORBIDDEN") return "failed";
      // Not forever: the permission can be added to a key while this server runs.
      this.countRefusedUntil = Date.now() + this.cacheTtlMs;
      return "refused";
    }
  }

  // ----- single photo -------------------------------------------------------

  async getPhoto(id: string, includeText: boolean) {
    if (!isUuid(id)) throw new InputError(`"${id}" is not a photo id (a UUID from a search).`);
    const side = new SideLookups();
    const [asset, albums, ocr] = await Promise.all([
      side.timed(this.client.getAsset(id)),
      side.read([] as Album[], () => this.client.getAlbumsForAsset(id)),
      includeText ? side.read([] as OcrLine[], () => this.client.getAssetOcr(id)) : undefined,
    ]);
    const unavailable = [
      ...(albums ? [] : ["albums" as const]),
      ...(includeText && !ocr ? ["text" as const] : []),
    ];
    const exif = asset.exifInfo ?? {};
    const camera = [exif.make, exif.model].filter(Boolean).join(" ") || undefined;
    const coordinates =
      typeof exif.latitude === "number" && typeof exif.longitude === "number"
        ? { latitude: exif.latitude, longitude: exif.longitude }
        : undefined;
    const width = exif.exifImageWidth ?? asset.width ?? undefined;
    const height = exif.exifImageHeight ?? asset.height ?? undefined;
    return {
      ...this.summarize(asset),
      takenAtUtc: asset.fileCreatedAt,
      timeZone: exif.timeZone ?? undefined,
      ...(coordinates ? { coordinates } : {}),
      ...(camera ? { camera } : {}),
      ...(exif.lensModel ? { lens: exif.lensModel } : {}),
      ...(width && height ? { dimensions: `${width}x${height}` } : {}),
      ...(exif.fileSizeInByte ? { fileSizeBytes: exif.fileSizeInByte } : {}),
      ...(asset.originalMimeType ? { mimeType: asset.originalMimeType } : {}),
      ...(asset.originalPath ? { path: asset.originalPath } : {}),
      ...(typeof exif.rating === "number" ? { rating: exif.rating } : {}),
      // Always present: clients may hold results to a schema they cached, where it is required.
      albums: (albums ?? []).map((album) => album.albumName),
      tags: (asset.tags ?? [])
        .map((tag) => tag.value || tag.name)
        .filter((tag): tag is string => Boolean(tag)),
      isArchived: asset.visibility === "archive",
      ...(ocr ? { text: ocrText(ocr) } : {}),
      ...(unavailable.length > 0 ? { unavailable } : {}),
    };
  }

  async viewPhoto(id: string, size: ThumbnailSize) {
    if (!isUuid(id)) throw new InputError(`"${id}" is not a photo id (a UUID from a search).`);
    const [asset, image] = await Promise.all([
      this.client.getAsset(id),
      this.client.thumbnail(id, size),
    ]);
    return { photo: this.summarize(asset), image };
  }

  /**
   * The thumbnails of several photos, in the order asked. A photo that cannot be read is reported
   * in its place and never costs the others; only a rejected key, or not one photo read, throws.
   */
  async viewPhotos(ids: string[], limitMs = VIEW_PHOTOS_MS): Promise<ViewedPhoto[]> {
    const unique = [...new Set(ids)];
    const deadline = AbortSignal.timeout(limitMs);
    const rejected = new AbortController();
    const client = this.client.until(AbortSignal.any([deadline, rejected.signal]));
    const errors: ImmichMcpError[] = [];
    let bytes = 0;
    let full = false;

    const view = async (id: string): Promise<ViewedPhoto> => {
      if (deadline.aborted) return { id, missing: "not read in time; ask for it again" };
      if (full) return { id, missing: "no room left in this result; ask for it again" };
      try {
        if (!isUuid(id)) throw new InputError("not a photo id (a UUID from a search)");
        const image = await client.thumbnail(id, "thumbnail", VIEW_PHOTOS_IMAGE_BYTES);
        const size = image.data.byteLength;
        if (bytes + size > VIEW_PHOTOS_BYTES) {
          full = true;
          return { id, missing: "no room left in this result; ask for it again" };
        }
        bytes += size;
        return { id, image };
      } catch (err) {
        const error = toImmichError(err);
        // The key is the problem, not this photo: no other photo will do better.
        if (error.code === "AUTH_FAILED" || error.code === "FORBIDDEN") {
          rejected.abort();
          throw error;
        }
        errors.push(error);
        if (deadline.aborted) return { id, missing: "not read in time; ask for it again" };
        const reason = error.message.replace(/\.$/, "");
        return { id, missing: error.retryable ? `${reason}; ask for it again` : reason };
      }
    };

    const photos = await mapLimit(unique, VIEW_CONCURRENCY, view);
    if (errors.length > 0 && photos.every((photo) => "missing" in photo)) {
      const cause = errors.find((error) => error.retryable) ?? errors[0];
      const message = deadline.aborted
        ? `Immich did not answer within ${limitMs} ms.`
        : cause.message;
      throw new ImmichMcpError(
        cause.code,
        `None of the ${photos.length} photos could be read: ${message}`,
        cause.retryable,
      );
    }
    return photos;
  }

  // ----- browsing -----------------------------------------------------------

  /**
   * The named people who share photos with one person, most shared first. Immich has no such
   * count, so it reads that person's photos, newest first, and tallies who else is in them.
   */
  async listCompanions(args: { with: string; limit: number; name?: string; page?: number }) {
    if (args.name !== undefined || (args.page ?? 1) > 1) {
      throw new InputError("with cannot be combined with name or page.");
    }
    const { filter, applied } = await this.buildFilter({ people: [args.with] });
    // Unlike the old search fields, `filter` leaves trashed items in unless told otherwise.
    filter.trashedAt = { eq: null };
    const person = applied.people?.[0] as { id: string; name: string };
    const giveUpAt = Date.now() + COMPANION_BUDGET_MS;
    const read = new Set<string>();
    const shared = new Map<string, { person: PersonRef; photos: number }>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const { items, nextCursor } = (
        await this.client.metadataSearch({
          size: COMPANION_PAGE,
          cursor,
          filter,
          orderBy: { field: "fileCreatedAt", direction: "desc" },
          withPeople: true,
        })
      ).assets;
      for (const asset of items) {
        // A photo uploaded meanwhile shifts the pages, so one can come back twice.
        if (read.has(asset.id)) continue;
        read.add(asset.id);
        // Someone with two faces in a photo still shares one photo.
        for (const other of new Map((asset.people ?? []).map((ref) => [ref.id, ref])).values()) {
          if (other.id === person.id.toLowerCase()) {
            person.name = other.name || person.name;
          } else if (other.name && !other.isHidden) {
            const seen = shared.get(other.id);
            if (seen) seen.photos++;
            else shared.set(other.id, { person: other, photos: 1 });
          }
        }
      }
      cursor = nextCursor || undefined;
    } while (cursor && ++pages < COMPANION_MAX_PAGES && Date.now() < giveUpAt);

    const ranked = [...shared.values()].sort(
      (a, b) => b.photos - a.photos || a.person.name.localeCompare(b.person.name),
    );
    const people = ranked
      .slice(0, args.limit)
      .map((entry) => ({ ...personEntry(entry.person), sharedPhotos: entry.photos }));
    const notes = [
      cursor &&
        `Partial: only the newest ${read.size} photos of ${person.name} were read and there are more, so the counts are minimums and people may be missing.`,
      ranked.length > people.length &&
        `Only the first ${people.length} of ${ranked.length} people are listed; raise limit for more.`,
    ].filter(Boolean);
    return {
      people,
      count: people.length,
      nextPage: null,
      with: { ...person, photosRead: read.size },
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  }

  async listPeople(args: { name?: string; limit: number; page: number }) {
    if (args.name?.trim()) {
      const people = (await this.client.searchPeople(args.name.trim()))
        .filter((person) => person.name && !person.isHidden)
        .slice(0, args.limit);
      return { people: people.map(personEntry), count: people.length, nextPage: null };
    }
    // Unnamed face clusters outnumber named people many times over and are
    // useless as a filter, so page through and keep only the named ones.
    const response = await this.client.listPeople(args.page, args.limit);
    const people = response.people.filter((person) => person.name && !person.isHidden);
    return {
      people: people.map(personEntry),
      count: people.length,
      nextPage: response.hasNextPage && !namesEnd(response.people) ? args.page + 1 : null,
    };
  }

  /**
   * Counts photos per month or year from Immich's timeline, which has the count of every month
   * in one answer. A month is the one on the clock where the photo was taken.
   */
  async countByDate(args: {
    groupBy: "year" | "month";
    person?: string;
    album?: string;
    tag?: string;
    favoritesOnly?: boolean;
    taken?: { from?: string; to?: string };
  }) {
    // Months compare as text; padding a bare year makes it reach from January to December.
    const from = args.taken?.from?.padEnd(7, "-01");
    const to = args.taken?.to?.padEnd(7, "-12");
    if (from && to && from > to) {
      throw new InputError(`from (${args.taken?.from}) must not be after to (${args.taken?.to}).`);
    }
    const { applied } = await this.buildFilter({
      people: args.person ? [args.person] : undefined,
      album: args.album,
      tags: args.tag ? [args.tag] : undefined,
      favoritesOnly: args.favoritesOnly,
    });
    const buckets = await this.client.timeBuckets({
      personId: applied.people?.[0].id,
      albumId: applied.album?.id,
      tagId: applied.tags?.[0].id,
      isFavorite: applied.favoritesOnly ? true : undefined,
    });

    const counts = new Map<string, number>();
    let total = 0;
    for (const { timeBucket, count } of buckets) {
      const month = timeBucket.slice(0, 7);
      if ((from && month < from) || (to && month > to)) continue;
      const period = args.groupBy === "year" ? month.slice(0, 4) : month;
      counts.set(period, (counts.get(period) ?? 0) + count);
      total += count;
    }
    const periods = [...counts].sort(([a], [b]) => a.localeCompare(b));
    // Twenty years of months; the newest are kept.
    const omitted = Math.max(0, periods.length - 240);
    const [period, count] = periods.reduce(
      (best, next) => (next[1] > best[1] ? next : best),
      ["", 0],
    );
    return {
      counts: Object.fromEntries(periods.slice(omitted)),
      total,
      ...(period ? { busiest: { period, count } } : {}),
      ...(omitted > 0
        ? {
            countsNote: `${omitted} earlier periods are not listed, though total and busiest include them.`,
          }
        : {}),
      applied: { ...applied, ...(from || to ? { months: { from, to } } : {}) },
    };
  }

  async findAlbums(args: { name?: string; limit: number }) {
    const albums = await this.listAlbums();
    const wanted = args.name?.trim() ? fold(args.name) : undefined;
    const keys = wanted ? albumKeys(albums) : [];
    const matching = albumsNewestFirst(albums)
      .filter((i) => !wanted || keys[i].includes(wanted))
      .slice(0, args.limit)
      .map((i) => albums[i])
      .map((album) => ({
        id: album.id,
        name: album.albumName,
        photoCount: album.assetCount,
        ...(album.startDate ? { from: album.startDate.slice(0, 10) } : {}),
        ...(album.endDate ? { to: album.endDate.slice(0, 10) } : {}),
        ...(album.description ? { description: album.description } : {}),
        shared: album.shared,
        url: `${this.options.publicUrl}/albums/${album.id}`,
      }));
    return { albums: matching, count: matching.length };
  }

  /**
   * The places the library has photos from. Without `country` or `state` that is the
   * countries (with `name`, any place it matches); with them, the states and cities inside.
   */
  async listPlaces(args: { country?: string; state?: string; name?: string; limit: number }) {
    const name = args.name?.trim() ? fold(args.name) : undefined;
    if (args.state?.trim() === "") throw new InputError("state cannot be empty.");
    const country =
      args.country === undefined ? undefined : await this.placeOrHint("country", args.country);
    const inCountry: SuggestionScope[] | undefined = country?.map((entry) => ({ country: entry }));
    const lists: { countries?: string[]; states?: string[]; cities?: string[] } = {};
    if (args.state) {
      const scopes = inCountry ?? [{}];
      const states = inCountry
        ? await this.placesWithin("state", inCountry)
        : await this.knownValues("state");
      const wanted = fold(args.state);
      const state = states.filter((entry) => fold(entry) === wanted);
      if (state.length === 0) {
        const where = country ? ` in ${country.join(" / ")}` : "";
        throw new NotFoundError(
          `No photos have state "${args.state.trim()}"${where}.${placeHint("state", states, where)}`,
        );
      }
      lists.cities = await this.placesWithin(
        "city",
        scopes.flatMap((scope) => state.map((entry) => ({ ...scope, state: entry }))),
      );
    } else if (inCountry) {
      [lists.states, lists.cities] = await Promise.all([
        this.placesWithin("state", inCountry),
        this.placesWithin("city", inCountry),
      ]);
    } else if (name) {
      [lists.countries, lists.states, lists.cities] = await Promise.all([
        this.knownValues("country"),
        this.knownValues("state"),
        this.knownValues("city"),
      ]);
    } else {
      lists.countries = await this.knownValues("country");
    }

    const shown: typeof lists = {};
    const totals: { countries?: number; states?: number; cities?: number } = {};
    const cut: string[] = [];
    for (const kind of ["countries", "states", "cities"] as const) {
      const matching = lists[kind]?.filter((entry) => !name || fold(entry).includes(name));
      if (!matching) continue;
      shown[kind] = [...matching].sort(byName).slice(0, args.limit);
      totals[kind] = matching.length;
      if (matching.length > args.limit) cut.push(`${args.limit} of ${matching.length} ${kind}`);
    }
    return {
      ...shown,
      totals,
      ...(cut.length > 0
        ? {
            note: `Not complete: lists ${cut.join(" and ")}. Narrow with country, state or name, or raise limit (at most 500).`,
          }
        : {}),
    };
  }

  private async placesWithin(kind: "state" | "city", scopes: SuggestionScope[]): Promise<string[]> {
    const lists = await Promise.all(scopes.map((scope) => this.client.suggestions(kind, scope)));
    return [...new Set(lists.flat().filter(Boolean))];
  }

  async findTags(args: { name?: string; limit: number }) {
    const wanted = args.name?.trim() ? fold(args.name) : undefined;
    const all = await this.listTags();
    const keys = wanted ? tagKeys(all) : [];
    const tags = tagsByPath(all)
      .filter((i) => !wanted || keys[i].includes(wanted))
      .slice(0, args.limit)
      .map((i) => ({ id: all[i].id, name: all[i].value }));
    return { tags, count: tags.length };
  }

  /** The camera values the library has. With `make`, the models are that make's only. */
  async listCameras(args: { make?: string }) {
    const make = args.make?.trim()
      ? await this.resolveKnown("camera-make", "camera make", args.make)
      : undefined;
    const [makes, models, lenses] = await Promise.all([
      make ? Promise.resolve(make) : this.knownValues("camera-make"),
      make
        ? Promise.all(
            make.map((entry) => this.client.suggestions("camera-model", { make: entry })),
          ).then((lists) => [...new Set(lists.flat().filter(Boolean))])
        : this.knownValues("camera-model"),
      this.knownValues("camera-lens-model"),
    ]);
    const sorted = (values: string[]) => [...values].sort((a, b) => a.localeCompare(b));
    return { makes: sorted(makes), models: sorted(models), lenses: sorted(lenses) };
  }

  /**
   * `findTags` with a photo count on each tag, or only the tags with none. The names always come
   * back; a tag Immich gave no count for goes without one, and `countNote` says so. Such a tag is
   * never listed as unused.
   */
  async findTagsWithCounts(args: {
    name?: string;
    limit: number;
    unusedOnly?: boolean;
    /** The longest the counting may hold up the names. */
    totalMs?: number;
  }) {
    const { name, limit, unusedOnly, totalMs } = args;
    const { tags } = await this.findTags({
      name,
      limit: unusedOnly ? Number.POSITIVE_INFINITY : limit,
    });
    const { counts, gone, error } = await countPhotosByTag(
      this.client,
      tags.map((tag) => tag.id),
      { totalMs, ...(unusedOnly ? { enoughUnused: limit } : {}) },
    );
    const existing = tags.filter((tag) => !gone.has(tag.id));
    if (unusedOnly && error && counts.size === 0) throw error;

    const counted = existing.map((tag) => {
      const photoCount = counts.get(tag.id);
      return photoCount === undefined ? tag : { ...tag, photoCount };
    });
    const matching = unusedOnly ? counted.filter((tag) => counts.get(tag.id) === 0) : counted;
    const listed = matching.slice(0, limit);
    const missing = existing.length - counts.size;
    const countNote =
      missing > 0 || matching.length > limit
        ? tagCountNote(missing, existing.length, error, unusedOnly)
        : undefined;
    return { tags: listed, count: listed.length, ...(countNote ? { countNote } : {}) };
  }

  // ----- upkeep -------------------------------------------------------------

  /** What moving these photos to the trash would do. Changes nothing. */
  planTrash(ids: string[]): Promise<TrashPlan> {
    return planTrash(this.client, ids);
  }

  async trashPhotos(plan: TrashPlan): Promise<{
    trashed: number;
    keptDays: number;
    url: string;
    skipped?: Skipped[];
  }> {
    const { changed, skipped } = await trash(this.client, plan);
    return {
      trashed: changed,
      keptDays: plan.keptDays,
      url: `${this.options.publicUrl}/trash`,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
  }

  async restorePhotos(ids: string[]): Promise<{ restored: number; skipped?: Skipped[] }> {
    const { changed, skipped } = await restore(this.client, ids);
    return { restored: changed, ...(skipped.length > 0 ? { skipped } : {}) };
  }

  // ----- shaping ------------------------------------------------------------

  summarize(asset: Asset): PhotoSummary {
    const exif = asset.exifInfo ?? {};
    const location = [exif.city, exif.state, exif.country].filter(Boolean).join(", ");
    const people = (asset.people ?? [])
      .filter((person) => person.name && !person.isHidden)
      .map((person) => person.name);
    const description = exif.description?.trim();
    return {
      id: asset.id,
      type: asset.type === "IMAGE" ? "photo" : asset.type === "VIDEO" ? "video" : "other",
      takenAt: wallClock(asset.localDateTime),
      fileName: asset.originalFileName,
      ...(location ? { location } : {}),
      ...(description ? { description } : {}),
      ...(people.length > 0 ? { people } : {}),
      isFavorite: asset.isFavorite,
      ...(asset.type === "VIDEO" && asset.duration
        ? { durationSeconds: Math.round(asset.duration / 1000) }
        : {}),
      url: `${this.options.publicUrl}/photos/${asset.id}`,
    };
  }
}

/**
 * The side lookups of one call (OCR lines, album membership): extras on an answer
 * that is already complete, so one that is stuck or fails may not cost that answer.
 *
 * A photo with none answers not-found, which means "empty". A passing failure (a
 * timeout, a dropped connection, a 5xx or 429) means "unknown": `undefined`, which
 * the caller must report as unavailable, never as "no text". Anything else (a
 * revoked key, a missing permission) must surface, and no more lookups start.
 *
 * Stuck is judged against the other lookups, not the clock alone: on an Immich that is
 * slow or stalls for most of them, each has the whole request timeout.
 */
class SideLookups {
  private answers = 0;
  private slowestMs = 0;
  private waiting = 0;
  private over = false;

  /** Notes how long an answer took, as the measure for the others. */
  async timed<T>(answer: Promise<T>): Promise<T> {
    const started = Date.now();
    const value = await answer;
    this.answers++;
    this.slowestMs = Math.max(this.slowestMs, Date.now() - started);
    return value;
  }

  async read<T>(none: T, lookup: () => Promise<T>): Promise<T | undefined> {
    if (this.over) return undefined;
    const before = this.answers;
    let ticker: NodeJS.Timeout | undefined;
    const stuck = new Promise<undefined>((resolve) => {
      // Ticks, not the clock: while this process was busy, an answer may have come in unread.
      let waited = 0;
      ticker = setInterval(() => {
        waited += SIDE_LOOKUP_TICK_MS;
        if (this.answers === before || this.waiting > STUCK_AT_MOST) return;
        if (waited < Math.max(SIDE_LOOKUP_MS, SLOWER_THAN_ANSWERED * this.slowestMs)) return;
        resolve(undefined);
      }, SIDE_LOOKUP_TICK_MS);
    });
    this.waiting++;
    try {
      return await Promise.race([this.timed(lookup().catch(onlyNotFound(none))), stuck]);
    } catch (err) {
      const passing = err instanceof ImmichMcpError && err.retryable;
      // After a whole request timeout, the rest might only wait as long again.
      if (!passing || err.code === "TIMEOUT") this.over = true;
      if (!passing) throw err;
      return undefined;
    } finally {
      this.waiting--;
      clearInterval(ticker);
    }
  }
}

function onlyNotFound<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (err instanceof NotFoundError) return fallback;
    throw err;
  };
}

/** What `promise`, which must not reject, resolves to within `ms`; `undefined` if it takes longer. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

function pick(person: PersonRef): { id: string; name: string } {
  return { id: person.id, name: person.name };
}

/**
 * Whether no named person can follow this page of `GET /people`. Immich sorts favorites first and,
 * within favorites and within the rest, named before unnamed. So the names end at the first
 * unnamed person who is not a favorite; an unnamed favorite proves nothing. When the answer
 * leaves out isFavorite, or a name does follow, that order cannot be relied on.
 */
function namesEnd(people: PersonRef[]): boolean {
  const first = people.findIndex((person) => !person.name && person.isFavorite === false);
  return first !== -1 && people.slice(first).every((person) => !person.name);
}

function personEntry(person: PersonRef) {
  return {
    id: person.id,
    name: person.name,
    ...(person.birthDate ? { birthDate: person.birthDate } : {}),
    ...(person.isFavorite ? { isFavorite: true } : {}),
  };
}

/** Immich refused the key: asking again gets the same answer. */
function isRefusal(err: unknown): boolean {
  return ["AUTH_FAILED", "FORBIDDEN"].includes(toImmichError(err).code);
}

/** What `request` answers or, if it was lost, what `other` does. After a timeout nobody waits on. */
function answerOr<T>(request: Promise<T>, other: Promise<T>): Promise<T> {
  return request.catch((err) => {
    if (isRefusal(err) || toImmichError(err).code === "TIMEOUT") throw err;
    return other;
  });
}

/** OCR lines in reading order: top to bottom, then left to right. */
function readingOrder(lines: OcrLine[]): OcrLine[] {
  return [...lines].sort((a, b) => {
    const rowA = Math.min(a.y1, a.y2);
    const rowB = Math.min(b.y1, b.y2);
    // Boxes whose tops are within ~1% of the frame read as the same row.
    if (Math.abs(rowA - rowB) > 0.01) return rowA - rowB;
    return Math.min(a.x1, a.x4) - Math.min(b.x1, b.x4);
  });
}

/**
 * Photos with every one of these. `any` with one of them changes nothing about
 * the result; it lets Immich start from that one's photos instead of counting
 * matches for the whole library.
 */
function everyId(items: { id: string }[]): SearchFilter["personIds"] {
  const ids = items.map((item) => item.id);
  return ids.length > 1 ? { any: ids.slice(0, 1), all: ids } : { all: ids };
}

export function ocrText(lines: OcrLine[]): string {
  return readingOrder(lines)
    .map((line) => line.text.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * The OCR lines that contain a word of the query, so the model sees why each
 * photo matched. Empty when Immich matched fuzzily and no line contains a
 * query word verbatim; unrelated lines would read as false evidence.
 */
export function matchingLines(lines: OcrLine[], query: string, max = 5): string[] {
  const words = fold(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2);
  const ordered = readingOrder(lines).map((line) => line.text.trim());
  const hits = ordered.filter((line) => {
    const folded = fold(line);
    return words.some((word) => folded.includes(word));
  });
  return hits.slice(0, max);
}

/** A place name that matches nothing is answered with all there are, when they are this few. */
const PLACES_IN_ERROR = 50;
type PlaceKind = "city" | "state" | "country";
const byName = new Intl.Collator().compare;

/** What to try after a place name that matched nothing: every name there is, or where to see them. */
function placeHint(kind: PlaceKind, known: string[], where = ""): string {
  if (known.length === 0) return ` No photos have any ${kind}${where}.`;
  if (known.length <= PLACES_IN_ERROR) {
    return ` Every ${kind}${where} with photos: ${[...known].sort(byName).join(", ")}.`;
  }
  return kind === "country"
    ? " Call list_places to see the countries."
    : " Call list_places with a country to see its states and cities.";
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}
