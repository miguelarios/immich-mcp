/**
 * The password sign-in against an Immich that is slow or will not sign out: the
 * whole flow keeps to one deadline, and a session it could not close is reported.
 */

import { describe, expect, it } from "vitest";
import { type KeyRequest, MAX_DELETES, createKeyWithPassword } from "../auth/immichLogin.js";
import { BASE, CREATED_PERMISSIONS, fakeImmich, stall } from "./fakeImmich.js";

const EMAIL = "ada@example.test";
const PASSWORD = "correct horse battery staple";
const KEY: KeyRequest = { name: "Immich MCP (Claude · a1b2c3)", permissions: CREATED_PERMISSIONS };

function setup() {
  const fake = fakeImmich();
  fake.users.set(EMAIL, PASSWORD);
  const warnings: string[] = [];
  const signIn = (
    options: { timeoutMs?: number; deadlineMs?: number; logoutTimeoutMs?: number } = {},
    key: KeyRequest = KEY,
  ) =>
    createKeyWithPassword(
      {
        baseUrl: BASE,
        timeoutMs: 30_000,
        fetch: fake.fetch,
        warn: (message) => warnings.push(message),
        ...options,
      },
      { email: EMAIL, password: PASSWORD },
      key,
    );
  return { fake, warnings, signIn };
}

/** Nothing a warning may carry: the email, the password, a session or a key. */
const expectNoSecrets = (fake: ReturnType<typeof fakeImmich>, text: string) => {
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toMatch(/session-\d/);
  for (const key of fake.createdKeys) expect(text).not.toContain(key.secret);
};

describe("password sign-in against a slow Immich", () => {
  it("ends within the deadline when Immich stalls, and still signs out", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/api-keys", stall);

    const started = Date.now();
    const result = await signIn({ deadlineMs: 100 });
    // The per-call timeout is 30 s; only the deadline can have ended it this soon.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toMatchObject({ ok: false, kind: "unreachable" });
    expect(fake.callsTo("POST", "/api/auth/logout")).toHaveLength(1);
    expect(fake.sessions.size).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unused key");
    expectNoSecrets(fake, warnings[0]);
  });

  it("keeps the key it made when only the cleanup runs out of time", async () => {
    const { fake, signIn } = setup();
    fake.respond("GET", "/api/api-keys", stall);

    const result = await signIn({ deadlineMs: 100 });
    expect(result).toMatchObject({ ok: true, apiKey: fake.createdKeys[0].secret });
    expect(fake.sessions.size).toBe(0);
  });

  it("reports a login that ran out of time, since Immich may have opened a session", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/auth/login", stall);

    expect(await signIn({ deadlineMs: 100 })).toMatchObject({ ok: false, kind: "unreachable" });
    expect(warnings).toHaveLength(1);
    expectNoSecrets(fake, warnings[0]);
  });

  it("reports a login that ran out its own request timeout before the deadline", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/auth/login", stall);

    expect(await signIn({ timeoutMs: 50, deadlineMs: 30_000 })).toMatchObject({ ok: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("session open");
  });

  it("takes a 401 on logout as already signed out", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/auth/logout", () => new Response("gone", { status: 401 }));

    expect((await signIn()).ok).toBe(true);
    expect(fake.callsTo("POST", "/api/auth/logout")).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("does not report a login Immich refused outright", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/auth/login", () => new Response("down", { status: 503 }));

    expect(await signIn()).toMatchObject({ ok: false, kind: "unreachable" });
    expect(warnings).toEqual([]);
  });

  it("logs one line without secrets when both logouts fail", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/auth/logout", () => new Response("boom", { status: 500 }));

    const result = await signIn();
    expect(result.ok).toBe(true);
    expect(fake.callsTo("POST", "/api/auth/logout")).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("session may be left open");
    expectNoSecrets(fake, warnings[0]);
  });

  it("gives a stalled logout its own timer, after the deadline has passed", async () => {
    const { fake, warnings, signIn } = setup();
    fake.respond("POST", "/api/api-keys", stall);
    fake.respond("POST", "/api/auth/logout", stall);

    const started = Date.now();
    await signIn({ deadlineMs: 50, logoutTimeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.callsTo("POST", "/api/auth/logout")).toHaveLength(2);
    // One for the key creation it gave up on, one for the session it could not close.
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("session may be left open");
  });

  it("is quiet when the logout works", async () => {
    const { warnings, signIn } = setup();
    expect((await signIn()).ok).toBe(true);
    expect(warnings).toEqual([]);
  });

  it(`removes at most ${MAX_DELETES} expired keys per sign-in, and always the replaced one`, async () => {
    const { fake, signIn } = setup();
    const aged = "2020-01-01T00:00:00.000Z";
    const push = (id: string, name: string, createdAt: string) =>
      fake.createdKeys.push({
        id,
        name,
        secret: `${id}-secret-0000000000`,
        permissions: CREATED_PERMISSIONS,
        createdAt,
      });
    for (let i = 0; i < MAX_DELETES + 5; i++)
      push(`old-${i}`, `Immich MCP (Claude · old${i})`, aged);
    // Listed after every leftover, so a cap counted in list order would never reach it.
    push("current", KEY.name, fake.clock.now);

    const key = {
      ...KEY,
      expired: { prefix: "Immich MCP (Claude · ", before: Date.parse("2021-01-01T00:00:00.000Z") },
    };
    expect((await signIn({}, key)).ok).toBe(true);
    const deleted = fake.calls.filter((call) => call.method === "DELETE").map((call) => call.path);
    expect(deleted).toHaveLength(MAX_DELETES + 1);
    expect(deleted).toContain("/api/api-keys/current");
    // The new key and the five leftovers kept for next time.
    expect(fake.createdKeys).toHaveLength(6);
  });
});
