# MCP Tools - Fastify Integration

Fastify utilities for building MCP servers with Clerk authentication. This adapter targets Fastify 5 and uses a Fastify plugin to protect selected routes, expose typed auth information, and register OAuth discovery routes.

## Installation

```bash
npm install @clerk/mcp-tools fastify@5 @clerk/fastify @modelcontextprotocol/sdk
```

`fastify` 5 and `@clerk/fastify` are optional peer dependencies. `@clerk/fastify` is only needed when the plugin verifies tokens with Clerk's default client; an application that passes `verifyToken` or its own `clerkClient` does not need it. The MCP SDK is only needed for `streamableHttpHandler`; an app using another MCP transport can use the plugin and route handlers without it.

## Quick Start

```ts
import Fastify from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  type McpAuthPluginOptions,
  isClerkAuthInfo,
  mcpAuthPlugin,
  streamableHttpHandler,
} from '@clerk/mcp-tools/fastify';

const resourceUrl = 'https://mcp.example.com/mcp';
const mcpAuthOptions = {
  resourceUrl,
  requiredScopes: ['profile', 'email'],
  routes: ['/mcp'],
} satisfies McpAuthPluginOptions;

const app = Fastify();
app.register(mcpAuthPlugin, mcpAuthOptions);

function createServer() {
  const server = new McpServer({ name: 'clerk-mcp-server', version: '1.0.0' });
  server.registerTool(
    'whoami',
    {
      description: 'Returns the ID of the Clerk user that authorized this request',
      inputSchema: {},
    },
    async (_args, { authInfo }) => {
      if (!isClerkAuthInfo(authInfo)) {
        return { isError: true, content: [{ type: 'text', text: 'Not signed in with Clerk.' }] };
      }
      return { content: [{ type: 'text', text: authInfo.extra.userId }] };
    },
  );
  return server;
}

// The plugin registers both OAuth metadata routes by default.
app.all('/mcp', streamableHttpHandler(createServer, StreamableHTTPServerTransport));

await app.listen({ port: 3000 });
```

`mcpAuthPlugin` verifies tokens itself; the MCP route does not need `clerkPlugin()` from `@clerk/fastify`. Adding Clerk's general plugin to the same route would verify the token twice.

## `mcpAuthPlugin`

Register the plugin once with `app.register(mcpAuthPlugin, options)`. Its required `routes` option lists Fastify route URLs, for example `['/mcp', '/private/:tenant']`. Every method registered at a listed URL is protected. Fastify's route matching handles parameters; use the same route pattern Fastify exposes in `request.routeOptions.url`.

The plugin decorates each request with:

- `request.mcpAuth`: the verified MCP auth info, or `undefined` for a request allowed by `discoverable` or `publicAccess`.
- `request.mcpAuthFailure`: why the auth hook answered with a 401, 403, or 421; it is unset when the handler runs.

It also copies `request.mcpAuth` to `request.raw.auth`, which the MCP SDK's Node streamable HTTP transport reads. The hook runs at `preHandler`, after Fastify parses the request body, so it can inspect anonymous JSON-RPC requests for `publicAccess`. Configure Fastify's body parser limits intentionally: a parser error such as an oversized-body 413 is answered before the auth hook runs.

### Options

`McpAuthPluginOptions` uses the shared `McpAuthOptions` plus:

- `routes` (required) - Fastify route URL patterns to protect.
- `discovery` (optional) - The protected resource metadata and authorization server metadata handlers are both registered by default. Set `discovery: false` to disable both, or set either `protectedResourceMetadata` or `authorizationServerMetadata` to `false` to disable one. This is useful when the app registers its own discovery route.

The shared auth options are described in the [Express auth reference](../express/README.md#authentication-middleware). `verifyToken` receives `(token, request)` where `request` is a `FastifyRequest`. With Clerk verification, `resourceUrl` is required and is checked as the token audience. The default client is `clerkClient` from `@clerk/fastify`, which reads `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY`.

```ts
app.register(mcpAuthPlugin, {
  verifyToken: async (token, request) => verifyMyToken(token, request),
  resourceUrl,
  requiredScopes: ['profile'],
  challengeScopes: ['projects:read'],
  routes: ['/mcp'],
});
```

The bearer challenges and scope handling match the other adapters: a missing token gets a 401 challenge with `resource_metadata`; a rejected token gets `error="invalid_token"`; insufficient scopes get a 403 challenge with `error="insufficient_scope"` and the granted plus missing required and challenge scopes. These use the shared RFC 6750 challenge logic; the metadata URL follows RFC 9728 section 3.

## Discovery routes

By default the plugin registers:

- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/*`, serving RFC 9728 protected resource metadata with CORS.
- `/.well-known/oauth-authorization-server`, relaying Clerk's RFC 8414 metadata with CORS.

The protected-resource handler derives the request URL from Fastify's proxy-aware `request.protocol` and `request.host`. Set Fastify's `trustProxy` option only for proxies you trust, so forwarded host and scheme values are interpreted safely. For a custom verifier without `resourceUrl`, the discovered resource is derived from the request URL; with `resourceUrl`, it must match the metadata resource.

The plugin registers both handlers in its Fastify scope. To use your own metadata endpoints, disable the relevant handler with `discovery` and mount `protectedResourceMetadataHandler()` or `authorizationServerMetadataHandler()` yourself. The protected resource handler accepts all optional `McpAuthOptions` plus `properties`; use `generateProtectedResourceMetadata` from this subpath for a non-Clerk authorization server.

## Other route handlers

These handlers are available independently of the plugin:

- `protectedResourceMetadataHandler(options)` and `authorizationServerMetadataHandler()` - Fastify route handlers for OAuth metadata.
- `serverCardHandler(options)` - Serves a public MCP Server Card with CORS, caching, ETag revalidation, and 405/421 responses.
- `aiCatalogHandler(options)` - Serves an AI Catalog with CORS, caching, ETag revalidation, and 405 responses. Mount the same handler at `/.well-known/ard.json` and `/.well-known/ai-catalog.json`.
- `streamableHttpHandler(createServer, Transport)` - Runs the MCP SDK's Node streamable HTTP transport. It creates a fresh server and transport per request, and returns a 405 with `Allow: POST` for other methods.

Like the other adapters, `serverCardHandler` and `aiCatalogHandler` validate their options and build their documents once at handler creation. They do not load Clerk packages or the MCP SDK.

## Differences from Express

- Fastify auth is configured as a plugin, not a per-route `mcpAuth()` middleware. Register the plugin once and list its protected Fastify route URLs in `routes`; auth runs only when `request.routeOptions.url` matches one of them.
- The plugin decorates `request.mcpAuth` and also sets `request.raw.auth` for the Node MCP transport. Express instead writes auth to `req.auth`.
- The plugin registers the standard protected resource and authorization server metadata routes by default. Express mounts those handlers explicitly; set `discovery: false` or disable either Fastify route when managing discovery yourself.
- Fastify's `preHandler` runs after its body parser, so `publicAccess` can inspect parsed JSON. Parser limits and parser errors are controlled by Fastify and can answer before MCP auth; mount a compatible parser for other body formats only if the application needs them.
- For origin-derived metadata, Fastify uses `request.protocol` and `request.host` under its `trustProxy` policy. Configure that policy for the actual proxy topology; forwarded headers are not inherently trusted.
