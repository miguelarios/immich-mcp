import { type Socket, connect } from "node:net";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { serveHttp } from "../mcp/tools.js";

/** Traefik's default, and Go's: how long a proxy keeps an idle connection for reuse. */
const PROXY_IDLE_S = 90;

const sockets: Socket[] = [];
let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await close?.();
  close = undefined;
});

async function serve(): Promise<number> {
  const http = await serveHttp(() => new McpServer({ name: "test", version: "0" }), {
    host: "127.0.0.1",
    port: 0,
  });
  close = http.close;
  return Number(http.url.port);
}

/** One health check on a connection of its own, which the caller can then leave idle. */
async function request(port: number, header = "") {
  const socket = connect(port, "127.0.0.1");
  sockets.push(socket);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const response = await new Promise<string>((resolve, reject) => {
    let text = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\r\n\r\nok") || text.includes("\r\nok\r\n")) resolve(text);
    });
    socket.write(`GET /healthz HTTP/1.1\r\nhost: localhost\r\n${header}\r\n`);
  });
  return { response, closed };
}

describe("idle connections", () => {
  it("stay open longer than a reverse proxy keeps them for reuse", async () => {
    const { response } = await request(await serve());
    const seconds = Number(/^keep-alive: timeout=(\d+)/im.exec(response)?.[1]);
    expect(seconds).toBeGreaterThan(PROXY_IDLE_S);
  });

  it("are closed at once when the client asks for it", async () => {
    const { response, closed } = await request(await serve(), "connection: close\r\n");
    expect(response).toMatch(/^connection: close/im);
    await closed;
  });

  it("do not hold up a shutdown", async () => {
    const port = await serve();
    const { closed } = await request(port);
    await close?.();
    close = undefined;
    await closed;
  });
});
