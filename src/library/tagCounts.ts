import { ImmichMcpError, NotFoundError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";

/** Requests at once: Immich shares ten database connections among everyone it serves. */
const CONCURRENCY = 4;
/** A count takes milliseconds. One that takes this long is given up, and so is its share of the work. */
const REQUEST_MS = 5_000;
/** How long one call may count in all, well inside the minute MCP clients wait. */
const TOTAL_MS = 25_000;

export interface TagCounts {
  /** Photos per tag id. A tag that could not be counted is not in here, which never means zero. */
  counts: Map<string, number>;
  /** Tags Immich no longer has: they were deleted after the tag list was cached. */
  gone: Set<string>;
  /** What went wrong first, if anything did. */
  error?: ImmichMcpError;
}

/**
 * Counts the photos of each tag, in order, one small request per tag since Immich has none that
 * counts several. Never throws. `enoughUnused` stops it once that many tags turn out to have none.
 */
export async function countPhotosByTag(
  client: ImmichClient,
  tagIds: string[],
  options: { enoughUnused?: number; requestMs?: number; totalMs?: number } = {},
): Promise<TagCounts> {
  const { enoughUnused = Number.POSITIVE_INFINITY, requestMs = REQUEST_MS } = options;
  const deadline = Date.now() + (options.totalMs ?? TOTAL_MS);
  const result: TagCounts = { counts: new Map(), gone: new Set() };
  let next = 0;
  let unused = 0;
  let refused = false;

  const work = async () => {
    while (next < tagIds.length && unused < enoughUnused && !refused) {
      const left = deadline - Date.now();
      if (left <= 0) {
        result.error ??= tooSlow();
        return;
      }
      const id = tagIds[next++];
      try {
        const count = await within(client.countTimelineAssets(id), Math.min(requestMs, left));
        result.counts.set(id, count);
        if (count === 0) unused++;
      } catch (err) {
        if (err instanceof NotFoundError) {
          result.gone.add(id);
          continue;
        }
        const error = toImmichError(err);
        result.error ??= error;
        refused ||= error.code === "AUTH_FAILED" || error.code === "FORBIDDEN";
        if (error.code === "TIMEOUT") return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tagIds.length) }, work));
  return result;
}

/** Why some tags have no count. Without an error, the search for unused tags stopped at its limit. */
export function tagCountNote(
  missing: number,
  of: number,
  error?: Error,
  unusedOnly?: boolean,
): string {
  const why = error?.message.replace(/\.$/, "");
  const again = "Call again, or pass name to count fewer.";
  if (!unusedOnly) {
    return `${missing} of ${of} tags have no photoCount: unknown, NOT zero. ${why}. ${again}`;
  }
  return error
    ? `INCOMPLETE: ${missing} of ${of} tags could not be checked and may be unused too. ${why}. ${again}`
    : "Stopped at limit: more tags may be unused. Raise limit, or pass name.";
}

const tooSlow = () => new ImmichMcpError("TIMEOUT", "Immich did not count in time.", true);

/** `promise`, or a timeout error after `ms`. The request itself ends by its own timeout. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(tooSlow()), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
