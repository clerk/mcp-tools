import type { AuthInfo, McpServerLike, StreamableHttpTransportClass } from '../mcp-types';
import { type ClerkOAuthClient, type McpAuthFailure, metadataCorsHeaders } from '../server';
import fp from 'fastify-plugin';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  RouteHandlerMethod,
} from 'fastify';
import {
  type MetadataAnswer,
  type MiddlewareAuthOptions,
  type ProtectedResourceMetadataOptions as SharedProtectedResourceMetadataOptions,
  PUBLIC_BODY_LIMIT,
  assertAuthorizationServerMetadataHandlerCalled,
  assertMiddlewareAuthOptions,
  assertProtectedResourceMetadataOptions,
  assertStreamableHttpArgs,
  authorizationServerMetadataAnswer,
  createBearerAuth,
  methodNotAllowed,
  protectedResourceMetadataAnswer,
  requireClerkEnvKeys,
  serverErrorAnswer,
  UnreadableBodyError,
} from '../bearer-auth';
import {
  type AICatalogHandlerOptions,
  type DiscoveryAnswer,
  type DiscoveryRequest,
  type ServerCardHandlerOptions,
  aiCatalogResponder,
  serverCardResponder,
} from '../discovery-response';

/**
 * Auth info from the request's verified token, or `undefined` when an unauthenticated public request was allowed.
 */
declare module 'fastify' {
  interface FastifyRequest {
    mcpAuth: AuthInfo | undefined;
    mcpAuthFailure: McpAuthFailure | undefined;
  }
}

// Everything in the core subpath, so a Fastify app imports from this subpath alone.
export * from '../server';

export type { AICatalogHandlerOptions, ServerCardHandlerOptions };

/**
 * Options for Fastify's MCP auth plugin. Without `verifyToken`, Clerk verifies each token, `resourceUrl` is required as
 * its audience, and `clerkClient` defaults to `clerkClient` from `@clerk/fastify`. With `verifyToken`, that function
 * verifies each token with the Fastify request, `resourceUrl` is optional, and `clerkClient` is not allowed.
 */
export type McpAuthOptions = MiddlewareAuthOptions<FastifyRequest>;

/**
 * Options for `protectedResourceMetadataHandler`: the `McpAuthOptions`, all optional, plus `properties`. Reuse the
 * auth options here, adding `properties` only for the metadata handler, not `mcpAuthPlugin`.
 */
export type ProtectedResourceMetadataOptions =
  SharedProtectedResourceMetadataOptions<McpAuthOptions>;

/**
 * Options for `mcpAuthPlugin`. `routes` lists Fastify route URLs to protect; all methods registered at each URL are
 * protected. The discovery handlers are registered by default and can be disabled individually or together.
 */
export type McpAuthPluginOptions = McpAuthOptions & {
  /** Fastify route URLs to protect, such as `['/mcp']` or `['/mcp/:tenant']`. */
  routes: readonly string[];
  /** Set to `false` to disable both discovery handlers, or disable one of them. */
  discovery?:
    | false
    | {
        /** Register the RFC 9728 protected resource metadata routes. Defaults to `true`. */
        protectedResourceMetadata?: boolean;
        /** Register the RFC 8414 authorization server metadata route. Defaults to `true`. */
        authorizationServerMetadata?: boolean;
      };
};

/**
 * The part of a Node.js streamable HTTP server transport, such as `StreamableHTTPServerTransport` from
 * `@modelcontextprotocol/sdk/server/streamableHttp.js`, that `streamableHttpHandler` uses.
 */
interface NodeStreamableHttpTransport {
  /** Handles one MCP request, carrying the auth info `mcpAuthPlugin` set on `request.raw.auth`. */
  handleRequest(
    req: FastifyRequest['raw'],
    res: FastifyReply['raw'],
    parsedBody: unknown,
  ): Promise<void>;
  /** Closes the transport. */
  close(): Promise<void>;
}

/**
 * Fastify plugin that protects the configured MCP route URLs. Register it once with `app.register`; it decorates the
 * request with `mcpAuth` and `mcpAuthFailure`, adds an auth hook scoped to `routes`, and registers the protected
 * resource metadata and authorization server metadata routes. By default, both discovery handlers answer CORS
 * preflights. Set `discovery: false`, or disable either handler, if the application serves its own discovery documents.
 *
 * The auth hook runs in `preHandler`, after Fastify has parsed the body, so anonymous `publicAccess` checks can inspect
 * JSON-RPC requests. `request.mcpAuth` is available to Fastify handlers; the plugin also copies it to
 * `request.raw.auth` for the MCP SDK's Node transport. Every method on each configured Fastify route URL is protected.
 *
 * The plugin uses `fastify-plugin` to expose its request decorations and hook in the registration scope. Routes can be
 * declared before or after `app.register(mcpAuthPlugin, options)`; the hook checks `request.routeOptions.url` and only
 * authenticates configured URLs.
 *
 * @param fastify - The Fastify instance for this plugin scope
 * @param options - See `McpAuthPluginOptions`
 * @example
 * ```ts
 * const app = Fastify();
 * app.register(mcpAuthPlugin, {
 *   resourceUrl: 'https://mcp.example.com/mcp',
 *   requiredScopes: ['profile', 'email'],
 *   routes: ['/mcp'],
 * });
 * app.all('/mcp', streamableHttpHandler(createServer, StreamableHTTPServerTransport));
 * ```
 */
export const mcpAuthPlugin = fp<McpAuthPluginOptions>(
  async function mcpAuthPlugin(
    fastify: FastifyInstance,
    pluginOptions: McpAuthPluginOptions,
  ): Promise<void> {
    const { routes, discovery, ...options } = pluginOptions;
    assertRoutes(routes);
    assertDiscoveryOptions(discovery);
    assertMiddlewareAuthOptions(options);

    const protectedRoutes = new Set(routes);
    const authenticate = createBearerAuth(
      'mcpAuth',
      options,
      fastifyClerkClient,
      "clerkClient from '@clerk/fastify'",
    );

    if (!fastify.hasRequestDecorator('mcpAuth')) {
      fastify.decorateRequest('mcpAuth', undefined);
      fastify.decorateRequest('mcpAuthFailure', undefined);
    }

    fastify.addHook('preHandler', async (request, reply) => {
      const routeUrl = request.routeOptions.url;
      if (routeUrl === undefined || !protectedRoutes.has(routeUrl)) return;

      const result = await authenticate(request, {
        authorization:
          request.raw.headersDistinct?.authorization?.join(', ') ??
          headerValue(request.headers.authorization),
        requestUrl: getRequestUrl(request),
        method: request.method,
        body: () => parsedJsonBody(request),
      });
      if ('serverError' in result) {
        const answer = serverErrorAnswer(result.serverError);
        reply.code(answer.status).send(answer.body);
        return;
      }
      if (!result.ok) {
        if (result.failure) request.mcpAuthFailure = result.failure;
        reply.code(result.status).headers(result.headers).send(result.body);
        return;
      }

      request.mcpAuth = result.authInfo;
      (request.raw as typeof request.raw & { auth?: AuthInfo | undefined }).auth = result.authInfo;
    });

    if (discovery !== false && discovery?.protectedResourceMetadata !== false) {
      const handler = protectedResourceMetadataHandler(options);
      fastify.all('/.well-known/oauth-protected-resource', handler);
      fastify.all('/.well-known/oauth-protected-resource/*', handler);
    }
    if (discovery !== false && discovery?.authorizationServerMetadata !== false) {
      fastify.all('/.well-known/oauth-authorization-server', authorizationServerMetadataHandler());
    }
  },
  { fastify: '5.x', name: '@clerk/mcp-tools/fastify' },
) as FastifyPluginAsync<McpAuthPluginOptions>;

function assertRoutes(routes: unknown): asserts routes is readonly string[] {
  if (
    !Array.isArray(routes) ||
    routes.length === 0 ||
    !routes.every(
      (route) =>
        typeof route === 'string' &&
        route.startsWith('/') &&
        !route.includes('?') &&
        !route.includes('#'),
    )
  ) {
    throw new Error(
      "Clerk error: mcpAuthPlugin routes must be a non-empty array of Fastify route URLs, such as ['/mcp']",
    );
  }
}

function assertDiscoveryOptions(
  discovery: unknown,
): asserts discovery is McpAuthPluginOptions['discovery'] {
  if (discovery === undefined || discovery === false) return;
  if (typeof discovery !== 'object' || discovery === null || Array.isArray(discovery)) {
    throw new Error('Clerk error: mcpAuthPlugin discovery must be an object or false');
  }
  const unknownKey = Object.keys(discovery).find(
    (key) => key !== 'protectedResourceMetadata' && key !== 'authorizationServerMetadata',
  );
  if (unknownKey !== undefined) {
    throw new Error(`Clerk error: mcpAuthPlugin discovery has no ${unknownKey} option`);
  }
  const options = discovery as Record<string, unknown>;
  for (const key of ['protectedResourceMetadata', 'authorizationServerMetadata']) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') {
      throw new Error(`Clerk error: mcpAuthPlugin discovery.${key} must be a boolean`);
    }
  }
}

/**
 * The default `clerkClient` from `@clerk/fastify`. The package is an optional peer only this path needs, so it is
 * loaded with `import()` inside `try`; an app that passes `verifyToken` or its own `clerkClient` does not need it.
 * @returns The client, or a `Clerk error:` asking to install `@clerk/fastify` or naming a missing environment key.
 */
async function fastifyClerkClient(): Promise<ClerkOAuthClient> {
  let clerkFastify: typeof import('@clerk/fastify');
  try {
    clerkFastify = await import('@clerk/fastify');
  } catch (error) {
    throw new Error('Clerk error: install @clerk/fastify, or pass clerkClient to mcpAuthPlugin', {
      cause: error,
    });
  }
  requireClerkEnvKeys('mcpAuthPlugin', {
    CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
    CLERK_PUBLISHABLE_KEY: process.env.CLERK_PUBLISHABLE_KEY,
  });
  return clerkFastify.clerkClient;
}

/**
 * The JSON body Fastify parsed, which `discoverable` and `publicAccess` check. Content-encoded JSON cannot be public
 * because the decoded body cannot establish its original size. When Fastify has not parsed a JSON body, this throws an
 * `UnreadableBodyError`: the request gets the 401 challenge and a one-time warning names the fix.
 * @param request - The incoming Fastify request
 * @returns The parsed body, or `undefined` when the request has no JSON body or is over `PUBLIC_BODY_LIMIT`
 */
function parsedJsonBody(request: FastifyRequest): unknown {
  const contentType = request.headers['content-type'];
  const contentTypeValue = Array.isArray(contentType) ? contentType.join(', ') : contentType;
  if (!contentTypeValue || !/^application\/json(?:\s*;|$)/i.test(contentTypeValue))
    return undefined;
  const contentEncoding = request.headers['content-encoding'];
  const encoding = Array.isArray(contentEncoding) ? contentEncoding.join(', ') : contentEncoding;
  if ((encoding ?? 'identity').toLowerCase() !== 'identity') return undefined;
  if (request.body === undefined) {
    throw new UnreadableBodyError(
      'Clerk warning: mcpAuthPlugin could not read the JSON body of a request without a token, so discoverable and publicAccess open nothing and the request got the 401 challenge. Use Fastify’s JSON body parser before the auth hook, or set discoverable: false to require a token for every request',
    );
  }
  const declared = request.raw.headersDistinct?.['content-length']?.join(', ');
  const size =
    declared === undefined ? Buffer.byteLength(JSON.stringify(request.body)) : Number(declared);
  return size > PUBLIC_BODY_LIMIT ? undefined : request.body;
}

/**
 * An authorization server metadata handler that relays the Clerk Frontend API metadata named by
 * `CLERK_PUBLISHABLE_KEY`.
 * @see https://datatracker.ietf.org/doc/html/rfc8414#section-3
 * @returns The Fastify route handler. It throws when `CLERK_PUBLISHABLE_KEY` is not set.
 * @example
 * ```ts
 * app.all('/.well-known/oauth-authorization-server', authorizationServerMetadataHandler());
 * ```
 */
export function authorizationServerMetadataHandler() {
  assertAuthorizationServerMetadataHandlerCalled(arguments.length);
  return async (_request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (_request.method === 'OPTIONS') {
      reply.code(200).headers(metadataCorsHeaders).send();
      return;
    }
    sendMetadata(
      reply,
      await authorizationServerMetadataAnswer({
        publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
      }),
    );
  };
}

/**
 * A Fastify route handler that serves RFC 9728 protected resource metadata. Mount it where the auth challenge's
 * `resource_metadata` URL points; `mcpAuthPlugin` registers the standard well-known routes for you by default.
 * @see https://datatracker.ietf.org/doc/html/rfc9728#section-3
 * @param options - See `ProtectedResourceMetadataOptions`
 * @returns The Fastify route handler. A request to an origin no listed `resourceUrl` has gets a 421. It throws when
 * `CLERK_PUBLISHABLE_KEY` is not set.
 * @example
 * ```ts
 * app.all(
 *   '/.well-known/oauth-protected-resource/*',
 *   protectedResourceMetadataHandler({ resourceUrl: 'https://mcp.example.com/mcp' }),
 * );
 * ```
 */
export function protectedResourceMetadataHandler(options: ProtectedResourceMetadataOptions = {}) {
  assertProtectedResourceMetadataOptions(options);

  return (request: FastifyRequest, reply: FastifyReply): void => {
    if (request.method === 'OPTIONS') {
      reply.code(200).headers(metadataCorsHeaders).send();
      return;
    }
    varyOnForwardedOrigin(request, reply, typeof options.resourceUrl !== 'string');
    sendMetadata(
      reply,
      protectedResourceMetadataAnswer(options, {
        publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
        url: getRequestUrl(request),
      }),
    );
  };
}

/**
 * A Fastify route handler that serves an MCP Server Card, the public document a client reads before it connects to learn
 * what the server is and where to connect. It validates and generates the card when created, so it needs no Clerk keys
 * or MCP SDK and makes no request. Mount it with `app.all` so OPTIONS and other methods reach it; importing it mounts
 * nothing.
 *
 * Any origin can read the card. GET and HEAD get a weak `ETag` and public cache policy; OPTIONS gets a CORS preflight,
 * another method a JSON 405, and a request to an unlisted origin a JSON 421. Errors are sent with `Cache-Control:
 * no-store`.
 * @see https://github.com/modelcontextprotocol/ext-server-card
 * @param options - See `ServerCardHandlerOptions`
 * @returns The Fastify route handler
 */
export function serverCardHandler(options: ServerCardHandlerOptions) {
  return discoveryHandler(
    serverCardResponder('serverCardHandler', options),
    Array.isArray((options as { resourceUrl?: unknown } | null)?.resourceUrl),
  );
}

/**
 * A Fastify route handler that serves an AI Catalog at `/.well-known/ard.json` or its predecessor path
 * `/.well-known/ai-catalog.json`. It validates and generates the catalog when created, needs no Clerk keys or MCP SDK,
 * and never fetches the cards it links to. Mount the handler at both paths with `app.all`.
 * @see https://github.com/Agent-Card/ai-catalog
 * @param options - See `AICatalogHandlerOptions`
 * @returns The Fastify route handler
 */
export function aiCatalogHandler(options: AICatalogHandlerOptions) {
  return discoveryHandler(aiCatalogResponder('aiCatalogHandler', options));
}

function discoveryHandler(
  respond: (request: DiscoveryRequest) => DiscoveryAnswer,
  dependsOnRequestOrigin = false,
): RouteHandlerMethod {
  return (request, reply) => {
    const answer = respond({
      method: request.method,
      url: getRequestUrl(request),
      ifMatch: headerValue(request.headers['if-match']),
      ifNoneMatch: headerValue(request.headers['if-none-match']),
    });
    varyOnForwardedOrigin(request, reply, dependsOnRequestOrigin);
    const exposeHeaders = reply.getHeader('access-control-expose-headers');
    const mergedExposeHeaders =
      exposeHeaders === undefined
        ? undefined
        : (Array.isArray(exposeHeaders) ? exposeHeaders : [String(exposeHeaders)])
            .flatMap((value) => value.split(','))
            .map((value) => value.trim())
            .filter(Boolean);
    if (
      mergedExposeHeaders &&
      !mergedExposeHeaders.includes('*') &&
      !mergedExposeHeaders.some((header) => header.toLowerCase() === 'etag')
    ) {
      mergedExposeHeaders.push('ETag');
    }
    reply.code(answer.status);
    if (answer.headers.ETag === undefined) reply.removeHeader('etag');
    if (answer.body !== null) reply.header('content-length', Buffer.byteLength(answer.body));
    else if (
      answer.headers['Content-Length'] === undefined &&
      reply.getHeader('content-length') !== undefined
    ) {
      reply.removeHeader('content-length');
    }
    for (const [name, value] of Object.entries(answer.headers)) reply.header(name, value);
    if (mergedExposeHeaders) {
      reply.header('access-control-expose-headers', mergedExposeHeaders.join(', '));
    }
    return reply.send(
      typeof answer.body === 'string' ? Buffer.from(answer.body) : (answer.body ?? undefined),
    );
  };
}

function varyOnForwardedOrigin(
  request: FastifyRequest,
  reply: FastifyReply,
  dependsOnRequestOrigin: boolean,
): void {
  const target = request.raw.url ?? request.url;
  if (!dependsOnRequestOrigin || !target.startsWith('/')) {
    return;
  }
  const vary = reply.getHeader('vary');
  const values = (Array.isArray(vary) ? vary : vary === undefined ? [] : [String(vary)])
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  for (const header of ['X-Forwarded-Host', 'X-Forwarded-Proto']) {
    if (!values.some((value) => value.toLowerCase() === header.toLowerCase())) values.push(header);
  }
  reply.header('vary', values.join(', '));
}

function sendMetadata(reply: FastifyReply, answer: MetadataAnswer): void {
  reply.code(answer.status).headers(answer.headers).send(answer.body);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(', ') : value;
}

// Absolute-form request targets supply their own authority. Origin-form targets use Fastify's proxy-aware protocol and
// host, which respect the app's trustProxy setting.
function getRequestUrl(request: FastifyRequest): string | undefined {
  const target = request.raw.url ?? request.url;
  if (!target.startsWith('/')) {
    if (
      !/^https?:\/\/[^/?#\\@]+(?:[/?]|$)/i.test(target) ||
      target.includes('\\') ||
      target.includes('#') ||
      !URL.canParse(target)
    ) {
      return undefined;
    }
    return new URL(target).href;
  }

  const host = request.host;
  if (!host) return undefined;
  const url = `${request.protocol}://${host}${target}`;
  return URL.canParse(url) ? url : undefined;
}

/**
 * A Fastify route handler that runs MCP requests over the Node streamable HTTP transport. A fresh server and transport
 * are created for every request, so concurrent requests do not share state. Auth info set by `mcpAuthPlugin` is already
 * available on `request.raw.auth` to the SDK transport.
 * @param createServer - A factory that returns a new MCP server on every call. Passing a shared server throws when the
 * handler is created.
 * @param Transport - The SDK's Node.js `StreamableHTTPServerTransport` class. It is an argument so this package never
 * imports the optional MCP SDK.
 * @returns The Fastify route handler
 * @example
 * ```ts
 * app.all('/mcp', streamableHttpHandler(createServer, StreamableHTTPServerTransport));
 * ```
 */
export function streamableHttpHandler<
  Transport extends NodeStreamableHttpTransport,
  Server extends McpServerLike<Transport>,
>(createServer: () => Server, Transport: StreamableHttpTransportClass<Transport>) {
  assertStreamableHttpArgs(
    createServer,
    Transport,
    'StreamableHTTPServerTransport',
    'streamableHttp.js',
  );

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (request.method !== 'POST') {
      reply
        .code(methodNotAllowed.status)
        .headers(methodNotAllowed.headers)
        .send(methodNotAllowed.body);
      return;
    }

    const server = createServer();
    const transport = new Transport({ sessionIdGenerator: undefined });
    const closeTransport = () => transport.close().catch(() => undefined);
    reply.raw.on('close', closeTransport);

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      await closeTransport();
      throw error;
    }
  };
}
