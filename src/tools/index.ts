import { type CommonFilters, MAX_VIEW_PHOTOS, type PhotoLibrary } from "../library/PhotoLibrary.js";
import {
  type CallToolResult,
  READ_ONLY,
  type ToolDef,
  structured,
  toolError,
} from "../mcp/tools.js";
import {
  albumsResultSchema,
  camerasResultSchema,
  contextResultSchema,
  dateCountsResultSchema,
  metadataResultSchema,
  peopleResultSchema,
  photoDetailSchema,
  placesResultSchema,
  tagsResultSchema,
  textResultSchema,
} from "./schemas.js";

const NAME = (description: string) => ({ type: "string", minLength: 1, description }) as const;

/** A calendar period (a year, a month, a day) or a full timestamp. Anything else is refused. */
const DATE_PATTERN =
  "^\\d{4}(-\\d{2}(-\\d{2}(T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:\\d{2})?)?)?)?$";
const DATE = (description: string) =>
  ({ type: "string", pattern: DATE_PATTERN, description }) as const;

/**
 * Filters shared by every search tool, grouped like the sections of Immich's
 * own filter panel. Names are resolved server-side against what the library
 * has, so a value need not match Immich's spelling, case or accents.
 */
const FILTER_PROPS = {
  people: {
    type: "array",
    items: { type: "string", minLength: 1 },
    maxItems: 10,
    description:
      'People who must ALL appear, by name as tagged in Immich (accent- and case-insensitive; a unique first name is enough, e.g. ["Ada"]) or by person id. Names: list_people.',
  },
  place: {
    type: "object",
    additionalProperties: false,
    description:
      "Where it was taken. Give any of the three; each narrows the others. Spelling, case and accents need not match. Names: list_places.",
    properties: {
      city: NAME('City where it was taken, e.g. "Cancún".'),
      state: NAME('State, province or region where it was taken, e.g. "Texas".'),
      country: NAME('Country where it was taken, e.g. "Mexico".'),
    },
  },
  taken: {
    type: "object",
    additionalProperties: false,
    description:
      "When it was taken. Each end is a year (YYYY), a month (YYYY-MM), a day (YYYY-MM-DD) or a full ISO timestamp, " +
      'read in the library owner\'s time zone, and both ends include the whole period named: {"from": "2024-06", "to": "2024-06"} is all of June 2024.',
    properties: {
      from: DATE(
        'Taken on or after the start of this period, e.g. "2024", "2024-06", "2024-06-15".',
      ),
      to: DATE(
        'Taken on or before the end of this period: "2024" means through December 31, 2024.',
      ),
      everyYear: {
        type: "string",
        pattern: "^\\d{2}(-\\d{2})?(\\.\\.\\d{2}(-\\d{2})?)?$",
        description:
          'The same days in every year, month first: a day ("12-25"), a month ("07") or a range ("12-24..01-02"). ' +
          "One call covers all years up to today; from and to limit them. Lists stay newest first: page on for earlier years.",
      },
    },
  },
  camera: {
    type: "object",
    additionalProperties: false,
    description:
      "What it was taken with, as recorded in the photo's EXIF. Values the library has: list_cameras.",
    properties: {
      make: NAME('Camera maker, e.g. "Apple", "FUJIFILM".'),
      model: NAME('Camera model, e.g. "iPhone 15 Pro", "X-T5".'),
      lens: NAME('Lens model, e.g. "XF23mmF2 R WR".'),
    },
  },
  album: NAME("Only photos in this album (name or id). Names: list_albums."),
  tags: {
    type: "array",
    items: { type: "string", minLength: 1 },
    maxItems: 10,
    description:
      'Tags that must ALL be on the photo, by name ("Travel"), full path ("Travel/2024") or id. Names: list_tags. Not with untagged.',
  },
  untagged: {
    type: "boolean",
    description: "Only photos with no tag at all. Default false. Not with tags.",
  },
  minRating: {
    type: "integer",
    minimum: 1,
    maximum: 5,
    description: "At least this many stars (1-5): 5 is only 5-star photos. Not with unrated.",
  },
  unrated: {
    type: "boolean",
    description: "Only photos with no star rating. Default false. Not with minRating.",
  },
  mediaType: {
    type: "string",
    enum: ["photo", "video", "any"],
    description: "Restrict to photos or videos. Default any.",
  },
  favoritesOnly: { type: "boolean", description: "Only favorites. Default false." },
  includeArchived: {
    type: "boolean",
    description: "Also search archived items. Default false (timeline only, like the app).",
  },
} as const;

/** A year or a month: Immich's timeline counts by month, so a day cannot narrow it. */
const MONTH = (description: string) =>
  ({ type: "string", pattern: "^\\d{4}(-(0[1-9]|1[0-2]))?$", description }) as const;

const LIMIT = (max: number, fallback: number) => ({
  type: "integer",
  minimum: 1,
  maximum: max,
  description: `How many results to return (1-${max}). Default ${fallback}.`,
});

const PHOTO_ID = {
  type: "string",
  pattern: "^[0-9a-fA-F-]{36}$",
  description: "Photo id from a search result.",
} as const;

type Filters = CommonFilters;

type ContextArgs = Filters & { query: string; limit?: number };
type TextArgs = Filters & { text: string; limit?: number; cursor?: string; includeText?: boolean };
type MetadataArgs = Filters & {
  fileName?: string;
  path?: string;
  description?: string;
  limit?: number;
  cursor?: string;
  sort?: "newest" | "oldest";
};
type PhotoArgs = { id: string; includeText?: boolean };
type ViewArgs = { id: string; size?: "thumbnail" | "preview" };
type ViewManyArgs = { ids: string[] };
type PeopleArgs = { name?: string; limit?: number; page?: number };
type PlaceArgs = { country?: string; state?: string; name?: string; limit?: number };
type AlbumArgs = { name?: string; limit?: number };
type TagArgs = { name?: string; limit?: number; photoCounts?: boolean; unusedOnly?: boolean };
type CameraArgs = { make?: string };
type DateCountArgs = {
  groupBy: "year" | "month";
  person?: string;
  album?: string;
  tag?: string;
  favoritesOnly?: boolean;
  taken?: { from?: string; to?: string };
};

export const PHOTO_TOOLS: ReadonlyArray<ToolDef<PhotoLibrary>> = [
  {
    name: "search_photos",
    title: "Search Photos by Context",
    description:
      'Find photos and videos by what they LOOK like, from a description in plain words (Immich\'s "Context" search): ' +
      '"sunrise on the beach", "kids blowing out birthday candles", "a red car in the snow". ' +
      "Use it whenever the user describes a scene, an object or an activity, even loosely. " +
      "It understands what is visible, not who people are or where and when a photo was taken: put names, places, " +
      "dates, cameras, tags and ratings in the filters, which narrow the search before it ranks. " +
      "Results come best match first in one page, and there is always a best match even when nothing really fits, " +
      "so look at the top results with view_photos before presenting them; for more, raise limit or tighten the filters. " +
      "Use search_photo_text instead for words written IN the image (a receipt, a sign, a screenshot), and " +
      "search_photo_metadata when the user gives only facts (who, where, when, album, file name) and no description.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description:
            'Describe the photo you want to find, as you would to a person: "children jumping on a trampoline", ' +
            '"a red car parked in the snow". Describe what is visible; names, places and dates go in the filters.',
        },
        ...FILTER_PROPS,
        limit: LIMIT(200, 20),
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: contextResultSchema,
    handler: async (args: ContextArgs, library) => {
      try {
        return structured(await library.searchByContext({ ...args, limit: args.limit ?? 20 }));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "search_photo_text",
    title: "Search Photos by Text (OCR)",
    description:
      "Find photos by words written IN the image, as read by Immich's OCR: receipts, signs, menus, whiteboards, " +
      'documents, screenshots, labels, license plates. Example: text "check out receipt" or "wifi password". ' +
      "Use it when the user remembers what a photo SAYS rather than what it shows. " +
      "total is how many match in all, unless totalNote says otherwise. " +
      "Matching tolerates OCR misreadings, and each result carries the lines that matched so you can see why; " +
      "get_photo returns all the text of one photo. Newest first, paged with cursor. " +
      'A result with unavailable: ["matchedText"] did match, but its lines could not be read this time: ' +
      "do not say it has no text; get_photo may get them. " +
      "Use search_photos instead when the user describes how the photo looks, and search_photo_metadata for " +
      "its file name or the description someone typed on it in Immich (neither is text in the image).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          minLength: 1,
          description:
            'Words that appear in the image, e.g. "boarding pass" or a store name. A few distinctive words work better than a sentence.',
        },
        ...FILTER_PROPS,
        includeText: {
          type: "boolean",
          description: "Attach the matching OCR lines to each result. Default true.",
        },
        limit: LIMIT(50, 20),
        cursor: { type: "string", minLength: 1, description: "nextCursor from the previous page." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    outputSchema: textResultSchema,
    handler: async (args: TextArgs, library) => {
      try {
        return structured(
          await library.searchByText({
            ...args,
            limit: args.limit ?? 20,
            includeText: args.includeText ?? true,
          }),
        );
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "search_photo_metadata",
    title: "Search Photos by Metadata",
    description:
      "List photos by FACTS about them rather than by how they look: who is in them, where and when they were taken, " +
      "with which camera, album, tags, star rating, file name, folder, or the description typed on them in Immich. " +
      "Use it when the user names facts and describes nothing to see: " +
      '"every photo of Ada from June 2024", "videos taken in Cancún", "my 5-star photos", "everything still untagged", ' +
      '"IMG_1234", "what is in the 2019/Japan folder", or to browse a date range. ' +
      "It returns everything that matches, newest first unless sort is oldest, paged with cursor; nothing is ranked. " +
      'total is how many match in all, so for "how many photos of Ada" pass limit 1 and read it, never page to count; ' +
      "if totalNote is present, total is only a minimum: say so. " +
      "All arguments are optional, but give at least one. " +
      "Use search_photos instead as soon as the user describes what the photo shows (the same filters apply there), " +
      "and search_photo_text for words written in the image.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        fileName: {
          type: "string",
          minLength: 1,
          description:
            'Part of the original file name or its extension, e.g. "IMG_1234", "IMG_1234.JPG" or ".png".',
        },
        path: {
          type: "string",
          minLength: 1,
          description:
            'Part of the folder or full path the file is stored under on the server, e.g. "2019/Japan" or "/Camera Roll/". ' +
            "For a folder of imported photos; get_photo shows a photo's path.",
        },
        description: {
          type: "string",
          minLength: 1,
          description:
            'Part of the description (caption) typed on the photo in Immich, e.g. "birthday". Not text that appears in the image.',
        },
        ...FILTER_PROPS,
        sort: { type: "string", enum: ["newest", "oldest"], description: "Default newest." },
        limit: LIMIT(100, 25),
        cursor: { type: "string", minLength: 1, description: "nextCursor from the previous page." },
      },
      additionalProperties: false,
    },
    outputSchema: metadataResultSchema,
    handler: async (args: MetadataArgs, library) => {
      try {
        return structured(await library.searchByMetadata({ ...args, limit: args.limit ?? 25 }));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "get_photo",
    title: "Get Photo Details",
    description:
      "Everything known about one photo or video from a search result: when (local and UTC) and where (place and " +
      "coordinates) it was taken, camera and lens, star rating, people, albums, tags, description, file path, and all " +
      "the text OCR read from it. Use it to answer a question about one photo; to SEE the photo use view_photo. " +
      "If unavailable names albums or text, that part could not be read this time (albums is then empty): say so " +
      "rather than that there is none, or call again.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        id: PHOTO_ID,
        includeText: { type: "boolean", description: "Include the OCR text. Default true." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: photoDetailSchema,
    handler: async (args: PhotoArgs, library) => {
      try {
        return structured(await library.getPhoto(args.id, args.includeText ?? true));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "view_photo",
    title: "View Photo",
    description:
      "Return the image itself so you can look at it: to check a search result is what the user meant, describe it, " +
      "or read something OCR missed. For a video this is its poster frame. " +
      'size "preview" (default, ~1440px) shows detail; "thumbnail" (~250px) is cheap for a quick look. ' +
      "To pick among several photos, use view_photos: one call instead of one each.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        id: PHOTO_ID,
        size: { type: "string", enum: ["preview", "thumbnail"], description: "Default preview." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    handler: async (args: ViewArgs, library) => {
      try {
        const { photo, image } = await library.viewPhoto(args.id, args.size ?? "preview");
        const caption = [photo.fileName, photo.takenAt, photo.location, photo.people?.join(", ")]
          .filter(Boolean)
          .join(" · ");
        return {
          content: [
            {
              type: "image",
              data: Buffer.from(image.data).toString("base64"),
              mimeType: image.mimeType,
            },
            { type: "text", text: `${caption}\n${photo.url}` },
          ],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "view_photos",
    title: "View Several Photos",
    description:
      "Look at up to 25 photos in one call, as small thumbnails (~250px), each labelled with its id: to pick the " +
      "right one among search results, or to drop the ones that do not fit. For a video this is its poster frame. " +
      "A photo that cannot be shown is listed at the end with the reason; the others are still returned. " +
      "Then use view_photo on the one or two that matter, for detail or to read text.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: PHOTO_ID,
          minItems: 1,
          maxItems: MAX_VIEW_PHOTOS,
          description: "Photo ids from search results, in the order to show them.",
        },
      },
      required: ["ids"],
      additionalProperties: false,
    },
    handler: async (args: ViewManyArgs, library) => {
      try {
        const content: CallToolResult["content"] = [];
        const missing: string[] = [];
        for (const photo of await library.viewPhotos(args.ids)) {
          if ("missing" in photo) {
            missing.push(`${photo.id}: ${photo.missing}`);
            continue;
          }
          content.push(
            { type: "text", text: `${photo.id}:` },
            {
              type: "image",
              data: Buffer.from(photo.image.data).toString("base64"),
              mimeType: photo.image.mimeType,
            },
          );
        }
        if (missing.length > 0) {
          content.push({ type: "text", text: `Not shown:\n${missing.join("\n")}` });
        }
        return { content };
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "list_people",
    title: "List People",
    description:
      "Named people Immich recognizes by face, with their ids. Pass name to look someone up " +
      "(accent- and case-insensitive). Use it when a people filter reports no match or several. " +
      "Favorites come first, then whoever is in the most photos. " +
      'Pass with for "who is in photos with Ada": the people who share photos with her, most first.',
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, description: "Part of a name to look up." },
        with: NAME("One person, by name or id. Not combined with name or page."),
        limit: LIMIT(500, 100),
        page: { type: "integer", minimum: 1, description: "Page, from nextPage. Default 1." },
      },
      additionalProperties: false,
    },
    outputSchema: peopleResultSchema,
    handler: async (args: PeopleArgs & { with?: string }, library) => {
      try {
        if (args.with !== undefined) {
          const { with: person, name, page, limit = 100 } = args;
          return structured(await library.listCompanions({ with: person, name, page, limit }));
        }
        return structured(
          await library.listPeople({
            name: args.name,
            limit: args.limit ?? 100,
            page: args.page ?? 1,
          }),
        );
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "list_albums",
    title: "List Albums",
    description:
      "Albums with their photo counts and date ranges, most recent first. Pass name to filter. " +
      "Use an album's name or id as the album filter of any search.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, description: "Part of an album name." },
        limit: LIMIT(500, 100),
      },
      additionalProperties: false,
    },
    outputSchema: albumsResultSchema,
    handler: async (args: AlbumArgs, library) => {
      try {
        return structured(await library.findAlbums({ name: args.name, limit: args.limit ?? 100 }));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "list_places",
    title: "List Places",
    description:
      "The countries, states and cities the library has photos from, spelled as recorded: " +
      '"which countries have we photographed", "which cities in Mexico". Without arguments it lists the countries; ' +
      "pass country for its states and cities, or state for its cities. " +
      "Use it instead of paging through a search to collect places, and when a place filter reports no match. " +
      "Places that only archived photos have are not listed. " +
      "For the photos taken in a place, use the place filter of any search.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        country: NAME('Only states and cities in this country, e.g. "Mexico".'),
        state: NAME('Only cities in this state, province or region, e.g. "Texas".'),
        name: NAME(
          "Part of a place name. Without country or state it looks through all countries, states and cities.",
        ),
        limit: {
          ...LIMIT(500, 200),
          description:
            "How many countries, states and cities to list, of each (1-500). Default 200.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: placesResultSchema,
    handler: async (args: PlaceArgs, library) => {
      try {
        return structured(await library.listPlaces({ ...args, limit: args.limit ?? 200 }));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "list_tags",
    title: "List Tags",
    description:
      'The tags in the library, as full paths (a nested tag reads "Travel/2024"). Pass name to filter. ' +
      "Use a tag's name or path as the tags filter of any search, when that filter reports no match or several. " +
      "photoCount is how many photos carry the tag or one nested under it, archived and trashed ones left out. " +
      "It comes with name; for every tag pass photoCounts, and for the tags no photo uses pass unusedOnly, " +
      "instead of searching tag by tag. A tag without photoCount was not counted: never call it unused.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, description: "Part of a tag name or path." },
        photoCounts: {
          type: "boolean",
          description:
            "Count each listed tag's photos, which takes a moment. Default true with name, else false.",
        },
        unusedOnly: {
          type: "boolean",
          description:
            "Only tags whose photoCount is 0. Default false. Archived photos may still carry one: before " +
            "suggesting to delete it, search with that tag and includeArchived.",
        },
        limit: LIMIT(500, 200),
      },
      additionalProperties: false,
    },
    outputSchema: tagsResultSchema,
    handler: async (args: TagArgs, library) => {
      try {
        const { name, limit = 200, unusedOnly } = args;
        const asked = unusedOnly || args.photoCounts;
        const counts = asked || (args.photoCounts ?? Boolean(name?.trim()));
        return structured(
          counts
            ? await library.findTagsWithCounts({
                name,
                limit,
                unusedOnly,
                // Nobody asked for these counts, so they may not keep the names waiting.
                totalMs: asked ? undefined : 1_000,
              })
            : await library.findTags({ name, limit }),
        );
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "list_cameras",
    title: "List Cameras and Lenses",
    description:
      "The camera makes, models and lenses the library has photos from, exactly as recorded. " +
      "Pass make to see only that maker's models. Use the values in the camera filter of any search.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        make: {
          type: "string",
          minLength: 1,
          description: 'Only this maker\'s models, e.g. "Apple".',
        },
      },
      additionalProperties: false,
    },
    outputSchema: camerasResultSchema,
    handler: async (args: CameraArgs, library) => {
      try {
        return structured(await library.listCameras({ make: args.make }));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "count_photos_by_date",
    title: "Count Photos by Date",
    description:
      "How many photos and videos there are in each year or month, in one call: " +
      '"how many photos did I take each year", "which month did I photograph Ada most", "favorites per month in 2024". ' +
      "Use it for any question that compares periods, instead of one search per period. " +
      "It returns numbers only and filters by one person, one album, one tag and favorites. " +
      "Periods run oldest first, one that is not listed has none, and busiest is the period with the most. " +
      "Archived photos are not counted. Use search_photo_metadata to get the photos themselves, for the first or " +
      "latest one (sort, limit 1), or for what this tool cannot filter by: place, camera, rating, media type, " +
      "several people or tags, single days.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        groupBy: {
          type: "string",
          enum: ["year", "month"],
          description: "One count per year or per month.",
        },
        person: NAME("Only photos of this person (name or id). Names: list_people."),
        album: FILTER_PROPS.album,
        tag: NAME("Only photos with this tag (name, full path or id). Names: list_tags."),
        favoritesOnly: FILTER_PROPS.favoritesOnly,
        taken: {
          type: "object",
          additionalProperties: false,
          description:
            "Only these years or months, both ends included, by the date where the photo was taken.",
          properties: {
            from: MONTH('First year or month, e.g. "2020" or "2020-06".'),
            to: MONTH('Last year or month, e.g. "2024" (through December) or "2024-06".'),
          },
        },
      },
      required: ["groupBy"],
      additionalProperties: false,
    },
    outputSchema: dateCountsResultSchema,
    handler: async (args: DateCountArgs, library) => {
      try {
        return structured(await library.countByDate(args));
      } catch (err) {
        return toolError(err);
      }
    },
  },
];
