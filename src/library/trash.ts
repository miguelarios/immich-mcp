import { ImmichMcpError, NotFoundError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type { Asset } from "../immich/types.js";

/** Most photos one call changes. The user is asked once per call, so a whole tidy-up should fit. */
export const MAX_UPKEEP_PHOTOS = 500;

/**
 * Photos asked for in one lookup. Each is a branch of Immich's query, which nests one level
 * deeper per branch, so a few hundred go in several requests.
 */
const LOOKUP_SIZE = 100;

/** The only kind of id Immich makes (UUID version 4). It refuses a lookup that has another. */
const IMMICH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Photos that were left as they were, and why. */
export interface Skipped {
  reason: string;
  ids: string[];
}

const NOT_FOUND = "Not found: no such photo, or not one this key can see.";
const NOT_YOURS = "Immich refused: someone else's photo, or it was deleted meanwhile.";

/** What trashing a set of photos would do. */
export interface TrashPlan {
  photos: Asset[];
  skipped: Skipped[];
  /** Days Immich keeps trashed photos before deleting them for good. */
  keptDays: number;
}

/**
 * Looks up what would be trashed, changing nothing. Fails when Immich would not keep the photos:
 * then "move to the trash" means deleting them for good.
 */
export async function planTrash(client: ImmichClient, ids: string[]): Promise<TrashPlan> {
  const [policy, found] = await Promise.all([client.trashPolicy(), findPhotos(client, ids)]);
  if (!policy.enabled || policy.days < 1) {
    throw new ImmichMcpError(
      "FORBIDDEN",
      "Immich's trash is off on this server, so it would delete these photos for good. Nothing " +
        "was changed. An Immich admin can turn the trash on (Administration, Settings, Trash).",
    );
  }
  // Trashing a photo again would restart its days, and hide that it was already there.
  const [photos, already] = split(found.photos, (photo) => !photo.isTrashed);
  return {
    photos,
    skipped: [...found.skipped, ...skip("Already in the trash.", already)],
    keptDays: policy.days,
  };
}

/** What a change did: how many photos it reached, and which it did not. */
export interface Changed {
  changed: number;
  skipped: Skipped[];
}

export async function trash(client: ImmichClient, plan: TrashPlan): Promise<Changed> {
  const result = await changePerOwner(plan.photos, (ids) => client.trashAssets(ids));
  return { changed: result.changed, skipped: [...plan.skipped, ...result.skipped] };
}

export async function restore(client: ImmichClient, ids: string[]): Promise<Changed> {
  const found = await findPhotos(client, ids);
  // Immich counts every id it is sent as restored, so only those that are in the trash are sent.
  const [trashed, others] = split(found.photos, (photo) => photo.isTrashed === true);
  const result = await changePerOwner(trashed, (batch) => client.restoreAssets(batch));
  return {
    changed: result.changed,
    skipped: [...found.skipped, ...skip("Not in the trash.", others), ...result.skipped],
  };
}

/** No answer to a change is not a refusal: Immich may have made it, or still be making it. */
const outcomeUnknown = (failure: ImmichMcpError) =>
  failure.retryable
    ? new ImmichMcpError(
        failure.code,
        `${failure.message} The change may have gone through all the same: call again with the same ids to find out, nothing is done twice.`,
        true,
      )
    : failure;

const skip = (reason: string, photos: Asset[]): Skipped[] =>
  photos.length > 0 ? [{ reason, ids: photos.map((photo) => photo.id) }] : [];

function split<T>(items: T[], test: (item: T) => boolean): [T[], T[]] {
  return [items.filter(test), items.filter((item) => !test(item))];
}

/** The photos behind these ids, in the trash or not. The rest are reported as not found. */
async function findPhotos(
  client: ImmichClient,
  ids: string[],
): Promise<{ photos: Asset[]; skipped: Skipped[] }> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))];
  const possible = wanted.filter((id) => IMMICH_ID.test(id));
  const found = new Map<string, Asset>();
  for (let i = 0; i < possible.length; i += LOOKUP_SIZE) {
    const batch = possible.slice(i, i + LOOKUP_SIZE);
    const { assets } = await client.metadataSearch({
      size: batch.length,
      filter: {
        // What the searches can show. Not the hidden video half of a Live Photo, nor locked photos.
        visibility: { in: ["timeline", "archive"] },
        or: batch.map((id) => ({ id: { eq: id } })),
      },
    });
    for (const asset of assets.items) found.set(asset.id, asset);
  }
  const missing = wanted.filter((id) => !found.has(id));
  return {
    // Only what was asked for, whatever Immich answers.
    photos: wanted.flatMap((id) => found.get(id) ?? []),
    skipped: missing.length > 0 ? [{ reason: NOT_FOUND, ids: missing }] : [],
  };
}

/**
 * Sends a change in one request per owner. Searches also find the photos partners share, which
 * only their owner may change, and Immich refuses a whole request over one of them. The key does
 * not say who it belongs to without yet another permission, so Immich is left to refuse.
 */
async function changePerOwner(
  photos: Asset[],
  change: (ids: string[]) => Promise<void>,
): Promise<Changed> {
  const byOwner = new Map<string | undefined, Asset[]>();
  for (const photo of photos) {
    const theirs = byOwner.get(photo.ownerId);
    if (theirs) theirs.push(photo);
    else byOwner.set(photo.ownerId, [photo]);
  }
  let changed = 0;
  let failure: ImmichMcpError | undefined;
  const skipped: Skipped[] = [];
  for (const theirs of byOwner.values()) {
    try {
      await change(theirs.map((photo) => photo.id));
      changed += theirs.length;
    } catch (err) {
      if (err instanceof NotFoundError) {
        skipped.push(...skip(NOT_YOURS, theirs));
        continue;
      }
      failure = outcomeUnknown(toImmichError(err));
      skipped.push(...skip(`Failed: ${failure.message}`, theirs));
    }
  }
  // With nothing changed, a failure is the whole answer. Otherwise it must not hide what was.
  if (failure && changed === 0) throw failure;
  return { changed, skipped };
}
