/**
 * Output schemas (valibot). The SDK validates every `structuredContent`
 * against these before it leaves the server, so a shape drift in Immich's
 * responses surfaces as a tool error rather than as a silently wrong answer.
 */
import * as v from "valibot";

export const photoSummarySchema = v.object({
  id: v.string(),
  type: v.picklist(["photo", "video", "other"]),
  takenAt: v.string(),
  fileName: v.string(),
  location: v.optional(v.string()),
  description: v.optional(v.string()),
  people: v.optional(v.array(v.string())),
  isFavorite: v.boolean(),
  durationSeconds: v.optional(v.number()),
  url: v.string(),
});

const totalEntries = {
  total: v.pipe(
    v.number(),
    v.description("How many photos match in all, over every page, unless totalNote is present."),
  ),
  totalNote: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "Present only when total is not the total but the fewest there can be, and why.",
      ),
    ),
  ),
};

const appliedSchema = v.object({
  people: v.optional(v.array(v.object({ id: v.string(), name: v.string() }))),
  album: v.optional(v.object({ id: v.string(), name: v.string() })),
  city: v.optional(v.string()),
  state: v.optional(v.string()),
  country: v.optional(v.string()),
  takenAt: v.optional(
    v.object({
      gte: v.optional(v.string()),
      lt: v.optional(v.string()),
      lte: v.optional(v.string()),
    }),
  ),
  everyYear: v.optional(
    v.object({ days: v.string(), firstYear: v.number(), lastYear: v.number() }),
  ),
  cameraMake: v.optional(v.string()),
  cameraModel: v.optional(v.string()),
  lens: v.optional(v.string()),
  tags: v.optional(v.array(v.object({ id: v.string(), name: v.string() }))),
  untagged: v.optional(v.boolean()),
  minRating: v.optional(v.number()),
  unrated: v.optional(v.boolean()),
  mediaType: v.optional(v.picklist(["photo", "video"])),
  favoritesOnly: v.optional(v.boolean()),
  includeArchived: v.optional(v.boolean()),
});

/** Names the fields Immich did not answer for. Optional, so results still fit the older schema. */
const unavailableSchema = <const T extends [string, ...string[]]>(fields: T) =>
  v.optional(
    v.pipe(
      v.array(v.picklist(fields)),
      v.description(
        "Fields that could not be read from Immich this time: unknown, even where shown empty.",
      ),
    ),
  );

export const contextResultSchema = v.object({
  photos: v.array(photoSummarySchema),
  count: v.number(),
  applied: appliedSchema,
});

export const textResultSchema = v.object({
  photos: v.array(
    v.object({
      ...photoSummarySchema.entries,
      matchedText: v.optional(v.array(v.string())),
      unavailable: unavailableSchema(["matchedText"]),
    }),
  ),
  count: v.number(),
  ...totalEntries,
  nextCursor: v.nullable(v.string()),
  applied: appliedSchema,
});

export const metadataResultSchema = v.object({
  photos: v.array(photoSummarySchema),
  count: v.number(),
  ...totalEntries,
  nextCursor: v.nullable(v.string()),
  applied: appliedSchema,
});

export const photoDetailSchema = v.object({
  ...photoSummarySchema.entries,
  takenAtUtc: v.string(),
  timeZone: v.optional(v.string()),
  coordinates: v.optional(v.object({ latitude: v.number(), longitude: v.number() })),
  camera: v.optional(v.string()),
  lens: v.optional(v.string()),
  dimensions: v.optional(v.string()),
  fileSizeBytes: v.optional(v.number()),
  mimeType: v.optional(v.string()),
  path: v.optional(v.string()),
  rating: v.optional(v.number()),
  albums: v.array(v.string()),
  tags: v.array(v.string()),
  isArchived: v.boolean(),
  text: v.optional(v.string()),
  unavailable: unavailableSchema(["albums", "text"]),
});

export const peopleResultSchema = v.object({
  people: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      birthDate: v.optional(v.string()),
      isFavorite: v.optional(v.boolean()),
      sharedPhotos: v.optional(v.number()),
    }),
  ),
  count: v.number(),
  nextPage: v.nullable(v.number()),
  with: v.optional(v.object({ id: v.string(), name: v.string(), photosRead: v.number() })),
  note: v.optional(v.string()),
});

export const dateCountsResultSchema = v.object({
  /** Photos per period, keyed `YYYY` or `YYYY-MM`; a record costs a third of a list of objects. */
  counts: v.record(v.string(), v.number()),
  total: v.number(),
  busiest: v.optional(v.object({ period: v.string(), count: v.number() })),
  countsNote: v.optional(v.string()),
  applied: v.object({
    ...v.pick(appliedSchema, ["people", "album", "tags", "favoritesOnly"]).entries,
    months: v.optional(v.object({ from: v.optional(v.string()), to: v.optional(v.string()) })),
  }),
});

export const albumsResultSchema = v.object({
  albums: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      photoCount: v.number(),
      from: v.optional(v.string()),
      to: v.optional(v.string()),
      description: v.optional(v.string()),
      shared: v.boolean(),
      url: v.string(),
    }),
  ),
  count: v.number(),
});

export const placesResultSchema = v.object({
  countries: v.optional(v.array(v.string())),
  states: v.optional(v.array(v.string())),
  cities: v.optional(v.array(v.string())),
  /** How many there are of each, listed or not. */
  totals: v.object({
    countries: v.optional(v.number()),
    states: v.optional(v.number()),
    cities: v.optional(v.number()),
  }),
  note: v.optional(v.string()),
});

export const tagsResultSchema = v.object({
  tags: v.array(v.object({ id: v.string(), name: v.string(), photoCount: v.optional(v.number()) })),
  count: v.number(),
  countNote: v.optional(
    v.pipe(v.string(), v.description("Present only when some tags could not be counted, and why.")),
  ),
});

export const camerasResultSchema = v.object({
  makes: v.array(v.string()),
  models: v.array(v.string()),
  lenses: v.array(v.string()),
});

/** Photos an upkeep tool left as they were, grouped by reason. */
const skippedSchema = v.optional(
  v.pipe(
    v.array(v.object({ reason: v.string(), ids: v.array(v.string()) })),
    v.description("Photos that were not changed, and why. Absent when all were."),
  ),
);

export const trashResultSchema = v.object({
  trashed: v.pipe(v.number(), v.description("How many photos and videos are now in the trash.")),
  keptDays: v.pipe(
    v.number(),
    v.description("Days Immich keeps them there before it deletes them for good."),
  ),
  url: v.pipe(v.string(), v.description("The trash in Immich, to look through or restore from.")),
  skipped: skippedSchema,
});

export const restoreResultSchema = v.object({
  restored: v.pipe(v.number(), v.description("How many photos and videos came back.")),
  skipped: skippedSchema,
});
