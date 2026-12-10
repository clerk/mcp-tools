import type { McpHttpHandler, McpServer } from '@modelcontextprotocol/server';

import type { AuthInfo } from '../mcp-types';
import { type ClerkEnv, authorizationServerMetadataAnswer } from '../bearer-auth';
import { methodAnswer } from '../discovery-response';
import {
  type ClerkInstrumentServerOptions,
  type InstrumentableMcpServer,
  isFeedbackEnabled,
  instrumentWorkerServer,
  timeRegisteredHandlers,
} from '../instrument-server';
import { metadataCorsHeaders } from '../server';
import { isReportingOn } from '../tool-call-reporting';
import {
  type McpAuthOptions,
  type WorkerExecutionContext,
  fetchInstrumentHandler,
  jsonResponse,
  metadataRoute,
} from './instrument-handler';

// MCP SDK 2.x is an optional peer: a Worker that only uses `clerkInstrumentHandler` may not have it. So this module
// imports only its types, and loads it with `import()` inside `try` on the first request, as the adapters load Clerk
// packages. Its exported types name no SDK type, so the declarations a Worker type-checks against import no SDK.

/**
 * The server factory `createClerkMcpWorker` calls for each MCP request, with the request's verified `authInfo` and the
 * Worker `env` passed to `fetch`. It returns a new MCP SDK 2.x `McpServer` for that request. `authInfo` is
 * `undefined` only for a request without a token that `discoverable` or `publicAccess` let through, such as a
 * `server/discover` probe. Narrow it with `isClerkAuthInfo` before reading Clerk fields such as `extra.userId`. It gets
 * no `ctx`: the MCP handler that calls it is shared by every request with the same `env`, and the SDK passes the
 * factory only the auth info, so a Worker whose tools need `ctx.waitUntil` serves its own handler with
 * `clerkInstrumentHandler`. Its return type uses the SDK 2.x server's structural type so these declarations import
 * no SDK type.
 */
export type ClerkMcpServerFactory<Env = ClerkEnv> = (context: {
  authInfo: AuthInfo | undefined;
  env: Env;
}) => WorkerMcpServer | Promise<WorkerMcpServer>;

// SDK 1.x also has `connect`, but lacks the protocol-revision API of the SDK 2.x server the handler expects.
type WorkerMcpServer = InstrumentableMcpServer & {
  server: { getNegotiatedProtocolVersion(): string | undefined };
};

/**
 * A change event for the `subscriptions/listen` streams of MCP SDK 2.x, as its `ServerEvent`: each kind is sent as
 * the notification of the same name, such as `notifications/tools/list_changed`.
 */
export type ClerkMcpServerEvent = (
  | { kind: 'tools_list_changed' }
  | { kind: 'prompts_list_changed' }
  | { kind: 'resources_list_changed' }
  | { kind: 'resource_updated'; uri: string }
) & { params?: Record<string, unknown> };

/**
 * The change-event bus the `subscriptions/listen` streams of MCP SDK 2.x subscribe to, as its `ServerEventBus`: the
 * SDK's `InMemoryServerEventBus`, or your own over a pub/sub service so that every isolate's streams get the events.
 */
export type ClerkMcpEventBus = {
  publish(event: ClerkMcpServerEvent): void;
  subscribe(listener: (event: ClerkMcpServerEvent) => void): () => void;
};

/**
 * The options `createClerkMcpWorker` passes to `createMcpHandler` from MCP SDK 2.x, as its `CreateMcpHandlerOptions`,
 * which describes each. They are typed here so a Worker type-checks without the SDK installed.
 */
export type ClerkMcpHandlerOptions = {
  /**
   * How 2025-era requests are served: `'stateless'`, the default, or `'reject'`
   */
  legacy?: 'stateless' | 'reject';
  /**
   * Told of out-of-band errors and rejected requests. It never changes an answer.
   */
  onerror?: (error: Error) => void;
  /**
   * How a 2026-07-28 answer is shaped: `'auto'`, the default, `'sse'`, or `'json'`, which drops mid-call notifications
   */
  responseMode?: 'auto' | 'sse' | 'json';
  /**
   * The bus the Worker's `notify` publishes on. By default, one in-memory bus for every MCP handler of the Worker.
   */
  bus?: ClerkMcpEventBus;
  /**
   * How many `subscriptions/listen` streams a handler keeps open at once, 1024 by default
   */
  maxSubscriptions?: number;
  /**
   * The SSE keepalive interval in milliseconds, 15000 by default, or `0` for none
   */
  keepAliveMs?: number;
  /**
   * The largest POST body in bytes the handler reads, 4 MiB by default. A larger one gets a `413`.
   */
  maxRequestBodySize?: number;
};

/**
 * Publishes change events to the open `subscriptions/listen` streams, as the `notify` of the handler
 * `createMcpHandler` returns. Safe to call before any request, or with no stream open.
 */
export type ClerkMcpNotifier = {
  /**
   * Sends `notifications/tools/list_changed`
   */
  toolsChanged(): void;
  /**
   * Sends `notifications/prompts/list_changed`
   */
  promptsChanged(): void;
  /**
   * Sends `notifications/resources/list_changed`
   */
  resourcesChanged(): void;
  /**
   * Sends `notifications/resources/updated` for `uri` to the streams subscribed to it
   */
  resourceUpdated(uri: string): void;
};

/**
 * Options for `createClerkMcpWorker`: the `server` factory, the `handlerOptions` passed to `createMcpHandler`, and
 * the same options as `clerkInstrumentHandler`, `reporting` included.
 */
export type ClerkMcpWorkerOptions<Env = ClerkEnv, Ctx = WorkerExecutionContext> = McpAuthOptions<
  Env,
  Ctx
> & {
  server: ClerkMcpServerFactory<Env>;
  handlerOptions?: ClerkMcpHandlerOptions;
  /** With reporting on, pass `false` or `{ feedback: false }` to skip automatic feedback registration. */
  tools?: ClerkInstrumentServerOptions['tools'];
};

/**
 * The Worker export `createClerkMcpWorker` returns: `export default` it. `notify` publishes change events to the
 * `subscriptions/listen` streams of every MCP handler it created.
 */
export type ClerkMcpWorker<Env = ClerkEnv, Ctx = WorkerExecutionContext> = {
  fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>;
  notify: ClerkMcpNotifier;
};

const createClerkMcpWorkerCaller = 'createClerkMcpWorker from @clerk/mcp-tools/fetch';
const createClerkMcpWorkerCallForm =
  'createClerkMcpWorker({ resourceUrl, server }), or as createClerkMcpWorker({ verifyToken, server }) to verify tokens with your own function';

function validateHandlerOptions(options: ClerkMcpHandlerOptions | undefined) {
  if (options === undefined) return;
  const prefix = `Clerk error: ${createClerkMcpWorkerCaller} handlerOptions`;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error(`${prefix} must be an object of createMcpHandler options`);
  }
  for (const key of Object.keys(options)) {
    switch (key) {
      case 'legacy':
      case 'responseMode': {
        const modes = key === 'legacy' ? ['stateless', 'reject'] : ['auto', 'sse', 'json'];
        const value = options[key];
        if (value !== undefined && !modes.includes(value)) {
          throw new Error(`${prefix}.${key} must be one of ${modes.join(', ')}`);
        }
        break;
      }
      case 'onerror':
        if (options.onerror !== undefined && typeof options.onerror !== 'function') {
          throw new Error(`${prefix}.onerror must be a function`);
        }
        break;
      case 'bus':
        if (
          options.bus !== undefined &&
          (typeof options.bus?.publish !== 'function' ||
            typeof options.bus?.subscribe !== 'function')
        ) {
          throw new Error(`${prefix}.bus must provide publish and subscribe functions`);
        }
        break;
      case 'maxSubscriptions': {
        const value = options[key];
        if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
          throw new Error(`${prefix}.${key} must be a non-negative integer`);
        }
        break;
      }
      case 'keepAliveMs': {
        const value = options[key];
        if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
          throw new Error(
            `${prefix}.${key} must be a non-negative finite interval in milliseconds`,
          );
        }
        break;
      }
      case 'maxRequestBodySize': {
        const value = options[key];
        if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
          throw new Error(`${prefix}.${key} must be a positive finite number of bytes`);
        }
        break;
      }
      default:
        throw new Error(`${prefix} has unknown option "${key}"`);
    }
  }
}

/**
 * Builds a Worker that serves an authenticated MCP server with MCP SDK 2.x: `createMcpHandler` from
 * `@modelcontextprotocol/server`, behind `clerkInstrumentHandler`. It serves every MCP SDK 2.x protocol revision,
 * including 2026-07-28 and its `server/discover`, and the RFC 9728 protected resource metadata the 401 challenge
 * points to.
 *
 * The `server` factory is called for each MCP request with the verified `authInfo` and the Worker `env`, so tools can
 * reach the signed-in user and the Worker's bindings without module-level state. The MCP handler itself is created
 * once for each Worker `env`, on its first request, so its limits hold across requests: Cloudflare passes the same
 * `env` to every request of an isolate. That sharing is why the factory gets no `ctx`: the SDK passes it only the
 * request's auth info, and a side channel keyed on the request would break when the SDK clones it.
 *
 * The Worker owns every path it is routed: the metadata URL of each listed `resourceUrl` gets the metadata,
 * `/.well-known/oauth-authorization-server` the RFC 8414 authorization server metadata of the Clerk instance, as the
 * other adapters' `authorizationServerMetadataHandler` serves it for clients that look for it on the MCP server's
 * origin, and every other path is the MCP endpoint. A Worker with other routes sends only those two URLs to it, or uses
 * `clerkInstrumentHandler`.
 *
 * Browser-based MCP clients can reach it from any origin: an OPTIONS to the MCP endpoint gets the CORS preflight
 * without the auth check, and every answer allows any origin and exposes `WWW-Authenticate`, `Mcp-Session-Id` and
 * `Mcp-Protocol-Version`. Tokens travel in the `Authorization` header, never in cookies, so no origin gains access it
 * would not have with the token.
 *
 * With `reporting`, it passes each server the factory returns to `clerkInstrumentServer`, and reports its MCP activity
 * and each 401, 403 or 421 as `clerkInstrumentHandler` does. Its tools, resources and prompts report how long their
 * handlers ran, and a handler that threw as a throw, although the factory registered them before the call. It also
 * registers the `submit_feedback` tool on each server, with the `CLERK_SECRET_KEY` and `CLERK_API_URL` of the Worker
 * `env`, not reporting credentials. With reporting on, pass `tools: false` or `tools: { feedback: false }` to skip it.
 * @param options - The `server` factory, `handlerOptions` for `createMcpHandler`, such as `responseMode` and
 * `maxRequestBodySize`, and the options of `clerkInstrumentHandler`: `resourceUrl` (or
 * `verifyToken`), `requiredScopes`, `challengeScopes`, `discoverable`, `publicAccess`, `clerkClient`,
 * `onAuthFailure`, and `reporting`
 * @returns A Worker export, `{ fetch(request, env, ctx), notify }`. It answers as `clerkInstrumentHandler` does, and serves MCP
 * for each request that passed the auth check. A request throws a `Clerk error:` asking to install
 * `@modelcontextprotocol/server` when it can't be loaded.
 * @example
 * ```ts
 * import { McpServer } from '@modelcontextprotocol/server';
 * import { type ClerkEnv, createClerkMcpWorker, isClerkAuthInfo } from '@clerk/mcp-tools/fetch';
 *
 * export default createClerkMcpWorker<ClerkEnv>({
 *   resourceUrl: 'https://mcp.example.com/mcp',
 *   reporting: true,
 *   server: ({ authInfo, env }) => {
 *     const server = new McpServer({ name: 'my-server', version: '1.0.0' });
 *     // Register tools that read `authInfo` and `env`
 *     return server;
 *   },
 * });
 * ```
 */
export function createClerkMcpWorker<Env = ClerkEnv, Ctx = WorkerExecutionContext>(
  options: ClerkMcpWorkerOptions<Env, Ctx>,
): ClerkMcpWorker<Env, Ctx> {
  if (typeof options?.server !== 'function') {
    throw new Error(
      `Clerk error: ${createClerkMcpWorkerCaller} needs a server factory. Call it as ${createClerkMcpWorkerCallForm}`,
    );
  }
  const { server, handlerOptions, tools, ...authOptions } = options;
  validateHandlerOptions(handlerOptions);
  const feedbackEnabled = isFeedbackEnabled(tools);
  // `fetchInstrumentHandler` below rejects a `reporting` that is not valid before any server is created
  const instrument = isReportingOn(authOptions.reporting);

  // One MCP handler for each Worker env, whose factory is closed over that env, so the env never travels through the
  // SDK. The auth info does: `createMcpHandler` documents `authInfo` as passed through from `handler.fetch` to the
  // factory's context, and the tests check that it arrives. An env that is not an object, which Cloudflare never
  // passes, gets a handler for its request alone.
  const handlers = new WeakMap<object, Promise<McpHttpHandler>>();
  // Every handler shares one bus, so `notify` reaches the streams of each. Before the SDK is loaded no stream can be
  // open, so there is nothing to publish to.
  let bus = handlerOptions?.bus;
  const publish = (event: ClerkMcpServerEvent) => bus?.publish(event);
  const loadMcpHandler = (env: Env) => {
    const key = typeof env === 'object' && env !== null ? env : undefined;
    const cached = key && handlers.get(key);
    if (cached) return cached;
    const created = createSdkHandler(
      async ({ authInfo }) => {
        // The factory's type names no SDK type, so the `McpServer` it returns is typed as one here
        const mcpServer = (await server({
          authInfo: authInfo as AuthInfo | undefined,
          env,
        })) as McpServer;
        if (!instrument) return mcpServer;
        // The factory registered its tools before this call, so the handlers it registered are timed here
        // The Worker has no `process.env`, so `submit_feedback` gets the keys of its `env`
        timeRegisteredHandlers(
          instrumentWorkerServer(mcpServer, env as ClerkEnv | undefined, feedbackEnabled),
        );
        return mcpServer;
      },
      (sdk) => ({ ...handlerOptions, bus: (bus ??= new sdk.InMemoryServerEventBus()) }),
    ).catch((error: unknown) => {
      // So a later request tries again
      if (key) handlers.delete(key);
      throw error;
    });
    if (key) handlers.set(key, created);
    return created;
  };

  const authedFetch = fetchInstrumentHandler<Env, Ctx>(
    async (request, { authInfo, env }) => {
      const handler = await loadMcpHandler(env);
      return handler.fetch(request, { ...(authInfo && { authInfo }) });
    },
    // Taking `server` out of the options union leaves one object type that no longer matches it, so it is cast back
    authOptions as McpAuthOptions<Env, Ctx>,
    {
      caller: createClerkMcpWorkerCaller,
      callForm: createClerkMcpWorkerCallForm,
      reportingCaller: 'createClerkMcpWorker',
    },
  );

  const isMetadataRequest = metadataRoute(authOptions.resourceUrl);

  return {
    notify: {
      toolsChanged: () => publish({ kind: 'tools_list_changed' }),
      promptsChanged: () => publish({ kind: 'prompts_list_changed' }),
      resourcesChanged: () => publish({ kind: 'resources_list_changed' }),
      resourceUpdated: (uri) => publish({ kind: 'resource_updated', uri }),
    },
    fetch: async (request, env, ctx) => {
      if (new URL(request.url).pathname === AUTHORIZATION_SERVER_METADATA_PATH) {
        return withMcpCorsHeaders(await authorizationServerMetadataResponse(request, env));
      }
      // A preflight never carries the token, so it is answered before the auth check, and neither reported nor
      // passed to `onAuthFailure`. The metadata route answers its own.
      if (request.method === 'OPTIONS' && !isMetadataRequest(request.url)) {
        return mcpPreflightResponse(request);
      }
      return withMcpCorsHeaders(await authedFetch(request, env, ctx));
    },
  };
}

const AUTHORIZATION_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';

/**
 * The RFC 8414 authorization server metadata of the Clerk instance named by `CLERK_PUBLISHABLE_KEY` in the Worker env,
 * fetched from its Frontend API, as `authorizationServerMetadataHandler` answers in the other adapters. An OPTIONS
 * gets the CORS preflight and another method but GET and HEAD a 405, as on the protected resource metadata route.
 */
async function authorizationServerMetadataResponse(request: Request, env: unknown) {
  const notServed = methodAnswer(request.method, metadataCorsHeaders);
  if (notServed) return new Response(notServed.body, notServed);
  const answer = await authorizationServerMetadataAnswer({
    publishableKey: (env as ClerkEnv | undefined)?.CLERK_PUBLISHABLE_KEY,
  });
  return jsonResponse(request.method, answer);
}

// What a browser-based MCP client reads from each answer: the challenge, and the 2025 session and protocol headers
const MCP_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
};

// Sent when the preflight names no headers. A wildcard can't allow `Authorization`, so the headers are listed.
const MCP_REQUEST_HEADERS =
  'Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version';

/**
 * The CORS preflight for the MCP endpoint: any origin, the methods MCP SDK 2.x serves, and the request headers the
 * preflight asks for, which covers the per-request `Mcp-*` headers of protocol revision 2026-07-28. The token is a
 * header, not a credential the browser adds, so allowing any origin and header gives no origin more access.
 */
function mcpPreflightResponse(request: Request): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...MCP_CORS_HEADERS,
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        request.headers.get('access-control-request-headers') ?? MCP_REQUEST_HEADERS,
      'Access-Control-Max-Age': '86400',
      Vary: 'Access-Control-Request-Headers',
    },
  });
}

// Adds the MCP endpoint's CORS headers an answer does not already have, keeping the metadata route's own
function withMcpCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(MCP_CORS_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type Sdk = typeof import('@modelcontextprotocol/server');

async function createSdkHandler(
  factory: (context: { authInfo?: unknown }) => McpServer | Promise<McpServer>,
  handlerOptions: (sdk: Sdk) => ClerkMcpHandlerOptions,
): Promise<McpHttpHandler> {
  let sdk: Sdk;
  try {
    sdk = await import('@modelcontextprotocol/server');
  } catch (error) {
    throw new Error(
      'Clerk error: install @modelcontextprotocol/server to serve MCP with createClerkMcpWorker, or serve your own MCP handler with clerkInstrumentHandler',
      { cause: error },
    );
  }
  // The options are typed without the SDK, as its own types describe them
  return sdk.createMcpHandler(
    factory,
    handlerOptions(sdk) as Parameters<Sdk['createMcpHandler']>[1],
  );
}
