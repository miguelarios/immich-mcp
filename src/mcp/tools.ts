import {
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type JsonSchemaType,
  type McpServer,
  type ServerContext,
  type ToolAnnotations,
  fromJsonSchema,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
/**
 * The MCP facade the tools are written against: a declarative tool shape,
 * registration, result helpers, and the confirmation gate the upkeep tools go
 * through. Modelled on @miguelarios/pim-core/mcp so the servers read alike.
 */
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import type { GenericSchema } from "valibot";
import { toImmichError } from "../errors.js";

export type { CallToolResult, ServerContext, ToolAnnotations };

/** What a handler may return: a finished result, or a question for the user. */
export type ToolResult = CallToolResult | InputRequiredResult;

/** Read-only, idempotent, and reaching an external system: true of every tool but upkeep. */
export const READ_ONLY: ToolDef<unknown>["annotations"] = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/**
 * A declarative tool definition. Tools stay an inspectable array rather than
 * a pile of `registerTool` calls so tests can assert over them.
 */
// `Args` defaults to `any` so a heterogeneous `ToolDef<Service>[]` can hold handlers that
// each declare their own argument type. The SDK validates arguments against `inputSchema`
// before the handler runs, so the declared type is an authoring aid, not the safety boundary.
export interface ToolDef<Service, Args = any> {
  /** Wire name, `[A-Za-z0-9_.-]{1,128}`. */
  name: string;
  title: string;
  description: string;
  annotations: Required<
    Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint">
  >;
  inputSchema: JsonSchemaType;
  /** Valibot schema for `structuredContent`; the SDK validates results against it. */
  outputSchema?: GenericSchema;
  handler: (args: Args, service: Service, ctx: ServerContext) => Promise<ToolResult>;
}

export function registerTools<Service>(
  server: McpServer,
  defs: ReadonlyArray<ToolDef<Service>>,
  service: Service,
): void {
  for (const def of defs) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        annotations: def.annotations,
        inputSchema: fromJsonSchema(def.inputSchema),
        ...(def.outputSchema ? { outputSchema: toStandardJsonSchema(def.outputSchema) } : {}),
      },
      (args: any, ctx: ServerContext) =>
        def.handler(args, service, withClientCapabilities(server, ctx)),
    );
  }
}

/** A handler context carrying no answers to a question. */
const EMPTY_CTX = { mcpReq: { inputResponses: undefined } } as unknown as ServerContext;

/**
 * Invokes one tool's handler by name, bypassing the transport. For tests and
 * embedding; argument validation lives in the SDK's `tools/call` path, so the
 * caller is responsible for well-formed `args`.
 */
export function dispatchTool<Service>(
  defs: ReadonlyArray<ToolDef<Service>>,
  name: string,
  args: Record<string, unknown>,
  service: Service,
  ctx: ServerContext = EMPTY_CTX,
): Promise<ToolResult> {
  const tool = defs.find((def) => def.name === name);
  if (!tool) return Promise.resolve(fail("UNKNOWN_TOOL", `Unknown tool: ${name}`));
  return tool.handler(args, service, ctx);
}

/**
 * A successful result carrying machine-readable data. The spec requires the
 * serialized JSON in a text block too, for clients that ignore
 * `structuredContent`.
 */
export function structured<T>(payload: T): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as CallToolResult["structuredContent"],
  };
}

/** A tool execution error the model can read and correct itself from. */
export function fail(code: string, message: string, retryable = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: code, message, retryable }) }],
    isError: true,
  };
}

export function toolError(err: unknown): CallToolResult {
  const error = toImmichError(err);
  return fail(error.code, error.message, error.retryable);
}

/** The `_meta` envelope key carrying the client's declared capabilities (2026-07-28). */
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

/** Where {@link withClientCapabilities} parks the 2025-era capabilities on a context. */
const CAPABILITIES = Symbol("immich.clientCapabilities");

type CapabilityCarrier = { [CAPABILITIES]?: ClientCapabilities };

/**
 * Records the client's declared capabilities on a 2025-era context.
 *
 * On that era capabilities are negotiated once, at `initialize`, and never
 * reach the per-request context, so the server's view of them is attached here
 * for {@link clientCapabilities} to read back. 2026-07-28 requests carry their
 * own copy in the `_meta` envelope and take precedence. The SDK builds a fresh
 * context per request, so writing to it cannot race.
 */
function withClientCapabilities(server: McpServer, ctx: ServerContext): ServerContext {
  (ctx as ServerContext & CapabilityCarrier)[CAPABILITIES] = asObject(
    server.server.getClientCapabilities(),
  ) as ClientCapabilities | undefined;
  return ctx;
}

/**
 * The client capabilities in force for this request, or `undefined` when they
 * cannot be determined, as for {@link dispatchTool}, which has no client.
 *
 * A client that declares nothing yields `{}`, which is a determination: it
 * supports no optional capability. A malformed value is not one, and falls
 * through to `undefined`, which asks rather than skipping the question.
 */
function clientCapabilities(ctx: ServerContext): ClientCapabilities | undefined {
  const { envelope } = ctx.mcpReq as { envelope?: Record<string, unknown> };
  const declared = asObject(envelope?.[CLIENT_CAPABILITIES_KEY]);
  if (declared) return declared as ClientCapabilities;
  return (ctx as ServerContext & CapabilityCarrier)[CAPABILITIES];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** The outcome of a {@link confirmDestructive} gate. */
export type ConfirmOutcome =
  | { status: "proceed" }
  /** Return `result` from the handler unchanged. */
  | { status: "interrupt"; result: ToolResult };

/**
 * Gates a change behind the user's confirmation, using the 2026-07-28 multi
 * round-trip request pattern: the first call returns an elicitation, and the
 * client calls again with the answer. The SDK's legacy shim makes the same
 * return work on 2025-era connections.
 *
 * `message` is the whole question, so it should name what is acted on the way
 * the user knows it. `title` labels the yes/no field: "Move them?". `key` names
 * the answer: where the thing asked about can change while the user is deciding,
 * derive it from that thing, so a yes to what it was is not taken for a yes to
 * what it became, and the user is asked again.
 *
 * Call it last, right before the change: a call that was cancelled meanwhile
 * does not go ahead.
 *
 * A client that did not declare the `elicitation` capability cannot answer, so
 * the call fails with `CONFIRMATION_UNSUPPORTED` rather than going ahead.
 * Capabilities that cannot be read at all are asked anyway: unknown is not the
 * same as unsupported. `IMMICH_MCP_CONFIRM=off` skips the question entirely.
 */
export function confirmDestructive(
  ctx: ServerContext,
  key: string,
  message: string,
  options: { title?: string } = {},
): ConfirmOutcome {
  if (ctx.mcpReq.signal?.aborted) {
    return {
      status: "interrupt",
      result: fail("CANCELLED", "The call was cancelled. Nothing was changed."),
    };
  }
  if (process.env.IMMICH_MCP_CONFIRM === "off") return { status: "proceed" };

  const view = inputResponse(ctx.mcpReq.inputResponses, key);
  if (view.kind === "elicit") {
    if (view.action === "accept" && view.content?.confirm === true) return { status: "proceed" };
    // Declined, cancelled, or answered "no". Asking again would loop until the client's limit.
    return {
      status: "interrupt",
      result: fail("CONFIRMATION_DECLINED", "The user did not confirm. Nothing was changed."),
    };
  }

  const capabilities = clientCapabilities(ctx);
  if (capabilities !== undefined && asObject(capabilities.elicitation) === undefined) {
    return {
      status: "interrupt",
      result: fail(
        "CONFIRMATION_UNSUPPORTED",
        "This changes the library and needs the user's confirmation, but this app cannot show " +
          'the question (it did not declare the "elicitation" capability). Nothing was changed. ' +
          "Whoever runs this server can set IMMICH_MCP_CONFIRM=off to go ahead without asking.",
      ),
    };
  }

  return {
    status: "interrupt",
    result: inputRequired({
      inputRequests: {
        [key]: inputRequired.elicit({
          message,
          // Not `required`: Claude's apps do not all treat a required boolean the same way. A
          // missing answer is a no, like an unticked box.
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: options.title ?? "Proceed?" } },
          },
        }),
      },
    }),
  };
}

/** Cache hint for `tools/list`: the list is static and the same for every caller. */
export const TOOL_LIST_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "public" } as const;
/** The same where upkeep tools are on: the list then follows the caller's key, and can change. */
export const OWN_TOOL_LIST_CACHE_HINT = { ttlMs: 300_000, cacheScope: "private" } as const;

export {
  type HttpAuth,
  type HttpHandlerOptions,
  type HttpServerHandle,
  type McpHttpHandler,
  type TransportConfig,
  HEALTH_PATH,
  MCP_HTTP_PATH,
  createHttpHandler,
  loadTransportConfig,
  serve,
  serveHttp,
} from "./http.js";
