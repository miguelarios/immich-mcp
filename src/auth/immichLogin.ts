/**
 * Turns an Immich email and password into a read-only API key.
 *
 * The password is used for one sign-in and then dropped: it is not stored,
 * logged or returned. The Immich session it opens lives only for this
 * function and is ended before it returns, whether or not the key was made.
 * The whole flow runs against one deadline, so a slow Immich cannot hold a
 * sign-in open for longer than that; closing the session gets its own time.
 *
 * This is the one place the server changes anything in Immich, and what it
 * changes is the person's own list of API keys, never the photo library.
 */

type Fetch = typeof globalThis.fetch;

export interface ImmichLoginOptions {
  baseUrl: string;
  /** Per request, as for every other Immich call. */
  timeoutMs: number;
  /** For the whole sign-in, logout aside. Defaults to `SIGN_IN_DEADLINE_MS`, or `timeoutMs` if longer. */
  deadlineMs?: number;
  /** For each logout attempt, which runs even after the deadline. Defaults to `LOGOUT_TIMEOUT_MS`. */
  logoutTimeoutMs?: number;
  fetch?: Fetch;
  /** Where a session that may still be open is reported. Defaults to `console.warn`. */
  warn?: (message: string) => void;
}

/** How long one password sign-in may take, logout aside. */
export const SIGN_IN_DEADLINE_MS = 20_000;
/** How long each of the two logout attempts may take. */
export const LOGOUT_TIMEOUT_MS = 5_000;
/** Old keys removed per sign-in at most; the rest go on later sign-ins. */
export const MAX_DELETES = 10;

export interface KeyRequest {
  /** The new key's name. Keys with exactly this name are replaced. */
  name: string;
  permissions: string[];
  /**
   * Keys whose name starts with `prefix` and that were created before `before`
   * (an ISO instant) are leftovers no sign-in can still be using; they are removed too.
   */
  expired?: { prefix: string; before: string };
}

export type PasswordSignIn =
  | { ok: true; apiKey: string }
  | {
      ok: false;
      kind: "rejected" | "unreachable";
      message: string;
      /** A wrong password, as opposed to input Immich would not even consider. */
      wrongPassword?: boolean;
    };

const UNREACHABLE: PasswordSignIn = {
  ok: false,
  kind: "unreachable",
  message: "Could not reach Immich. Try again in a moment.",
};

export async function createKeyWithPassword(
  options: ImmichLoginOptions,
  credentials: { email: string; password: string },
  key: KeyRequest,
  /** The caller's address, passed on so Immich's own log names them and not this server. */
  clientAddress?: string,
): Promise<PasswordSignIn> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const deadline = AbortSignal.timeout(
    options.deadlineMs ?? Math.max(SIGN_IN_DEADLINE_MS, options.timeoutMs),
  );
  const send = (
    signal: AbortSignal,
    method: string,
    path: string,
    session?: string,
    body?: unknown,
  ) =>
    fetchImpl(`${options.baseUrl}/api${path}`, {
      method,
      headers: {
        accept: "application/json",
        ...(session ? { authorization: `Bearer ${session}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(clientAddress ? { "x-forwarded-for": clientAddress } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect would carry the password or the session somewhere else.
      redirect: "error",
      signal,
    });
  const call = (method: string, path: string, session?: string, body?: unknown) =>
    send(
      AbortSignal.any([AbortSignal.timeout(options.timeoutMs), deadline]),
      method,
      path,
      session,
      body,
    );
  const discard = (response: Response) => response.body?.cancel().catch(() => undefined);

  let session: string;
  try {
    const response = await call("POST", "/auth/login", undefined, credentials);
    if (response.status === 401) {
      await discard(response);
      return {
        ok: false,
        kind: "rejected",
        message: "Incorrect email or password.",
        wrongPassword: true,
      };
    }
    if (response.status === 400) {
      // Immich would not take the input at all (an address it does not consider an email).
      await discard(response);
      return { ok: false, kind: "rejected", message: "Immich did not accept that email address." };
    }
    if (!response.ok) return UNREACHABLE;
    const token = ((await response.json()) as { accessToken?: unknown }).accessToken;
    if (typeof token !== "string" || token === "") return UNREACHABLE;
    session = token;
  } catch {
    // Immich may have opened a session and not got the token back to us in time.
    // Nobody holds it, so it cannot be closed; say so, so it can be found.
    if (deadline.aborted) {
      warn(
        "[immich-mcp] Immich did not answer a sign-in in time; it may have left a session open.",
      );
    }
    return UNREACHABLE;
  }

  try {
    // The new key first: if this fails, whatever connection the person had still works.
    const created = await call("POST", "/api-keys", session, {
      name: key.name,
      permissions: key.permissions,
    });
    if (!created.ok) return UNREACHABLE;
    const made = (await created.json()) as {
      secret?: unknown;
      id?: unknown;
      apiKey?: { id?: unknown };
    };
    if (typeof made.secret !== "string" || made.secret === "") return UNREACHABLE;
    // Without the new key's id nothing is deleted: it could not be told apart from the old one.
    const madeId = made.apiKey?.id ?? made.id;

    // Then the ones it replaces. Best effort: a leftover key is untidy, not unsafe.
    try {
      const listed = await call("GET", "/api-keys", session);
      const existing = listed.ok ? ((await listed.json()) as unknown) : await discard(listed);
      let deletes = 0;
      for (const old of Array.isArray(existing) ? existing : []) {
        if (deletes >= MAX_DELETES) break;
        const { id, name, createdAt } = old as {
          id?: unknown;
          name?: unknown;
          createdAt?: unknown;
        };
        if (typeof id !== "string" || typeof name !== "string" || id === madeId) continue;
        const replaced = name === key.name && typeof madeId === "string";
        const leftover =
          key.expired !== undefined &&
          name.startsWith(key.expired.prefix) &&
          typeof createdAt === "string" &&
          createdAt < key.expired.before;
        if (replaced || leftover) {
          deletes++;
          await call("DELETE", `/api-keys/${encodeURIComponent(id)}`, session).then(discard);
        }
      }
    } catch {
      // Keep the key that was just made.
    }
    return { ok: true, apiKey: made.secret };
  } catch {
    return UNREACHABLE;
  } finally {
    // The session can do anything the person can, so try twice to close it, each
    // time on a fresh timer: the deadline may be why we are here.
    const logout = async () => {
      const response = await send(
        AbortSignal.timeout(options.logoutTimeoutMs ?? LOGOUT_TIMEOUT_MS),
        "POST",
        "/auth/logout",
        session,
      );
      await discard(response);
      if (!response.ok) throw new Error(`logout answered ${response.status}`);
    };
    // Never the email, the session or a key: only that one may be open.
    await logout().catch(() =>
      logout().catch(() =>
        warn(
          "[immich-mcp] Could not sign out of Immich after a sign-in; a session may be left open.",
        ),
      ),
    );
  }
}
