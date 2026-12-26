/** When the response headers of an event stream reach the client, over a real socket. */
import { type IncomingMessage, ServerResponse, get } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImmichClient } from "../immich/client.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { createServer } from "../main.js";
import { type HttpServerHandle, serveHttp } from "../mcp/tools.js";
import { BASE, fakeImmich } from "./fakeImmich.js";

/** Well under the SDK's 15 s keep-alive, which used to be the first thing to push the headers out. */
const PROMPT_MS = 3_000;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function serve(): Promise<HttpServerHandle> {
  const client = new ImmichClient(
    { baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 },
    fakeImmich().fetch,
  );
  const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "America/Chicago" });
  const http = await serveHttp(() => createServer(library), { host: "127.0.0.1", port: 0 });
  closers.push(() => http.close());
  return http;
}

/** Opens a 2025-era session and returns the headers its later requests carry. */
async function openSession(url: URL): Promise<Record<string, string>> {
  const accept = "application/json, text/event-stream";
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "stream-test", version: "0.0.0" },
      },
    }),
  });
  await response.text();
  return {
    accept,
    "mcp-session-id": response.headers.get("mcp-session-id") ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
}

/** Resolves once the response headers of a GET arrive; rejects if they are not prompt. */
function openStream(url: URL, headers: Record<string, string>): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = get(url, { headers, agent: false }, (response) => {
      clearTimeout(timer);
      response.on("error", () => {});
      resolve(response);
    });
    const timer = setTimeout(
      () => request.destroy(new Error(`no headers in ${PROMPT_MS} ms`)),
      PROMPT_MS,
    );
    request.on("error", reject);
    closers.push(() => request.destroy());
  });
}

describe("event stream headers", () => {
  it("arrive at once on idle 2025-era streams, many at a time", async () => {
    const { url } = await serve();
    const sessions = await Promise.all(Array.from({ length: 20 }, () => openSession(url)));
    const streams = await Promise.all(sessions.map((headers) => openStream(url, headers)));
    for (const stream of streams) {
      expect(stream.statusCode).toBe(200);
      expect(stream.headers["content-type"]).toBe("text/event-stream");
    }
  });

  it("a client gone before the first keep-alive leaves its session free to reopen", async () => {
    const { url } = await serve();
    const headers = await openSession(url);
    const first = await openStream(url, headers);
    // The SDK allows one stream per session, so a leaked one would answer 409 for good.
    expect((await openStream(url, headers)).statusCode).toBe(409);
    first.destroy();
    await expect
      .poll(async () => {
        const again = await openStream(url, headers);
        again.destroy();
        return again.statusCode;
      })
      .toBe(200);
  });

  it("still answers calls in both eras while a stream is open", async () => {
    const { url } = await serve();
    await openStream(url, await openSession(url));
    for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
      const client = new Client(
        { name: "stream-test", version: "0.0.0" },
        { versionNegotiation: { mode } },
      );
      closers.push(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(url));
      const result = await client.callTool({ name: "list_albums", arguments: { name: "trip" } });
      expect(result.isError).toBeFalsy();
    }
  });

  it("are flushed for event streams only, so a JSON reply stays in one write", async () => {
    const flush = vi.spyOn(ServerResponse.prototype, "flushHeaders");
    closers.push(() => flush.mockRestore());
    const { url } = await serve();

    // No session id: refused with a JSON body.
    const refused = await openStream(url, {});
    expect(refused.headers["content-type"]).toBe("application/json");
    expect(flush).not.toHaveBeenCalled();

    // A 2025-era POST is answered as an event stream.
    await openSession(url);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});
