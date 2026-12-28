import type { ImmichClient } from "../immich/client.js";

/** How long an answer stands, so a permission given or taken in Immich shows without a restart. */
const ASK_AGAIN_MS = 5 * 60_000;
/** After no answer, sooner. */
const RETRY_MS = 10_000;
/** A client is waiting to connect meanwhile, and searching needs none of this. */
const TIMEOUT_MS = 5_000;

/**
 * Which of `wanted` the server's one key holds, to ask before each connection. Immich is asked on
 * the first call and then every five minutes at most. When it does not answer, the last answer
 * stands: none at first, so the server is read-only until it knows better.
 */
export function heldPermissions(
  client: ImmichClient,
  wanted: readonly string[],
  { now = Date.now, timeoutMs = TIMEOUT_MS } = {},
): () => Promise<readonly string[]> {
  let held: readonly string[] = [];
  let expires = Number.NEGATIVE_INFINITY;
  let asking: Promise<readonly string[]> | undefined;

  const ask = async () => {
    try {
      const key = await client.until(AbortSignal.timeout(timeoutMs)).currentApiKey();
      const all = key.permissions.includes("all");
      held = wanted.filter((permission) => all || key.permissions.includes(permission));
      expires = now() + ASK_AGAIN_MS;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.error(`[immich-mcp] Could not ask Immich what the API key may change: ${why}`);
      expires = now() + RETRY_MS;
    } finally {
      asking = undefined;
    }
    return held;
  };

  return () => {
    if (now() < expires) return Promise.resolve(held);
    asking ??= ask();
    return asking;
  };
}
