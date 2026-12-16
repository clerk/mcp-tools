# MCP Tools

A library built on top of the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) that makes it easier to implement MCP with auth into your MCP client and/or server.

### What is MCP?

It's a protocol that enables AI applications like Claude, ChatGPT, Cursor, etc to ask you for permission to access some of your private information that normally you'd need to sign in with your account to access. For example, your emails, or your private github repositories, etc.

This allows you to provide AI applications with context and abilities that it would normally not have access to. You could, for example, have an AI application use some code in a private repo as context to answer your questions, or have it write and send an email on your behalf, after you review it. It's kind of like this:

![A diagram of how MCP works in 3 steps: 1) AI app asks for permission to connect to gmail, 2) user grants permission, 3) AI app can now access gmail data](https://p176.p0.n0.cdn.zight.com/items/p9uyYBQL/5743e744-1c37-462c-92a6-2cf30c40d6be.png?v=eeadf50900b2781e996c0f4752dd8949)

We think this is valuable because it enables people to use AI to access a bunch of extra information that it wasn't able to access before, and does so in a safe way where you as the user are in control over what it has access to and what it can do. We're excited to see what new AI use cases become possible as MCP adoption grows, and we built this library to try to help make it easier for people to integrate MCP into their applications.

### Client vs Server usage

There are two parties involved in MCP:

- The **client**, which is the one that wants to get access to another service. In the above example would be Claude, which wants to get access to Gmail.
- The **server**, which is the one that has something that a client wants access to. In the above example, this would be Gmail. This is sometimes referred to as the "resource server" or "MCP server".

This library has tools for both of these parties, so step one is to be clear on whether you are building a client or server. We'll address each of these use cases separately.

> _**NOTE:** In web development, the terms "client" and "server" are often used to refer to the frontend (browser) and backend (web server). This is not the case in this situation, so try not to confuse them!_

### Framework-Specific Documentation

For detailed implementation guides and examples specific to your framework, see:

- **[Express.js Integration](./express/README.md)** - Complete guide for building MCP servers with Express.js
- **[Hono Integration](./hono/README.md)** - Complete guide for building MCP servers with Hono and edge runtimes
- **[Next.js Integration](./next/README.md)** - Complete guide for building both MCP servers and clients with Next.js
- **[Fetch (Cloudflare Workers) Integration](./fetch/README.md)** - Serving an authenticated MCP server from a plain `fetch` Worker with `createClerkMcpWorker`, or adding one to an existing Worker with `clerkInstrumentHandler`

Upgrading from 1.0.x? `mcpAuth`, `withClerkMcpAuth`, and `streamableHttpHandler` are deprecated in 1.1.0 in favor of `clerkInstrumentHandler`, which takes the same options. See [Migrating to `clerkInstrumentHandler`](#migrating-to-clerkinstrumenthandler).

Upgrading from 0.9.x? Every entry point was renamed in 1.0.0, with no deprecated aliases. The [changelog](./CHANGELOG.md) maps each old name, such as `mcpAuthClerk`, `protectedResourceHandlerClerk`, `authServerMetadataHandlerClerk`, `verifyClerkToken`, `@clerk/mcp-tools/feedback`, and `@clerk/mcp-tools/create-browser-session`, to its replacement.

### Table of Contents

- [Guide: building a server](#guide-building-a-server)
- [Guide: building a client](#guide-building-a-client)
- [Stores](#stores)
- [Reference docs](#reference-docs)

### Guide: building a server

If you are building a server that you'd like to introduce MCP support for, you will want to use the `@clerk/mcp-tools/server` import path. With Express, Hono, Next.js, or a plain `fetch` Worker, import from that subpath instead (`@clerk/mcp-tools/express`, `@clerk/mcp-tools/hono`, `@clerk/mcp-tools/next`, or `@clerk/mcp-tools/fetch`): each one exports everything in `@clerk/mcp-tools/server` too.

#### Protected resource metadata

In order for the [most up to date authentication flow in the MCP spec](https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-flow-steps) to work correctly, your server will need to expose a static metadata file called "protected resource metadata", which is defined by [RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728).

This library exposes a tool that can quickly generate such a metadata file for you. Here's an example of how to use it:

```ts
import { generateProtectedResourceMetadata } from '@clerk/mcp-tools/server';

const result = generateProtectedResourceMetadata({
  resourceUrl: 'https://myapp.com/current-route',
  authServerUrl: 'https://auth.example.com',
});
```

Return this result from `/.well-known/oauth-protected-resource` followed by your MCP endpoint's path, such as `/.well-known/oauth-protected-resource/mcp` for an endpoint at `/mcp` (RFC 9728 section 3). This is the URL the `401` challenge's `resource_metadata` points to. A route at the bare `/.well-known/oauth-protected-resource` describes only the origin, so its `resource` doesn't match an endpoint with a path.

If you are using [Clerk](https://clerk.com) for authentication in your app, pass your publishable key instead of `authServerUrl`. The authorization server is derived from the key. A key that isn't a Clerk publishable key throws a `Clerk error:`. `properties` can't set `resource`, which is always `resourceUrl` so that it matches the URL clients derived the metadata URL from (RFC 9728 section 3.3): setting it, even to `undefined`, throws a `Clerk error:`. Add `resource_documentation`, a page about your own MCP server, in `properties` if you have one:

```ts
import { generateProtectedResourceMetadata } from '@clerk/mcp-tools/server';

const result = generateProtectedResourceMetadata({
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
  resourceUrl: 'https://myapp.com/current-route',
  properties: { resource_documentation: 'https://myapp.com/docs/mcp' },
});
```

For framework-specific implementations of protected resource metadata handlers, see:

- [Express.js implementation](./express/README.md#protected-resource-metadata)
- [Hono implementation](./hono/README.md)
- [Next.js implementation](./next/README.md#protectedresourcemetadatahandler)

#### Authorization server metadata

An [older version of the MCP spec](https://modelcontextprotocol.io/specification/2025-03-26/basic/authorization#authorization-flow-steps) required MCP servers to publish a separate "authorization server metadata" document, defined by [RFC 8414](https://datatracker.ietf.org/doc/html/rfc8414). Most deployments no longer need this endpoint when they publish protected resource metadata and use an authorization service with its own metadata endpoint. You may still need it for a custom or embedded authorization server or an older MCP client. With Clerk the route is optional: clients that follow RFC 9728 find Clerk's own metadata from the `authorization_servers` in your protected resource metadata. Mount it only to support clients that look for the metadata on your server's origin. Each adapter's `authorizationServerMetadataHandler()` relays Clerk's metadata, and answers with a JSON `502`, `{"error":"server_error"}`, when it can't be fetched.

If you use [Clerk](https://clerk.com) for authentication, fetch the metadata from your Clerk Frontend API and return it from your authorization server metadata endpoint.

```ts
import { fetchAuthorizationServerMetadata } from '@clerk/mcp-tools/server';

// Return this result from <your-app>/.well-known/oauth-authorization-server
const result = await fetchAuthorizationServerMetadata({
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
});
```

For framework-specific implementations, see:

- [Express.js implementation](./express/README.md#authorizationservermetadatahandler)
- [Hono implementation](./hono/README.md#authorizationservermetadatahandler)
- [Next.js implementation](./next/README.md#authorizationservermetadatahandler)

<a id="discovery-server-cards-beta"></a>

#### Discovery: Server Cards

A [Server Card](https://github.com/modelcontextprotocol/ext-server-card) is a public JSON document that tells an MCP client what your server is and where to connect, before it connects or signs in. Server Cards are a draft MCP extension, and this API follows it as pinned at commit `526201b`. Publishing a card does not mean every MCP host will find or use it.

`generateServerCard` builds a card from a supported subset of the extension, and each adapter's `serverCardHandler` serves one (Hono, Express, and Next.js):

- **Required:** `name`, in reverse-DNS form with one slash, such as `com.example/weather`; `version`, one version such as `1.2.0` in 1 to 255 Unicode code points, not a range; and a `description` of 1 to 100 characters.
- **Optional:** `title`, `websiteUrl`, `icons`, `repository`, and `_meta`. HTTP URLs in `websiteUrl`, `icons[].src`, and `repository.url` must not contain a username or password; website fragments remain allowed. If supplied, `repository.subfolder` must be a nonempty clean relative path from the repository root, such as `packages/server`: no URL scheme, absolute path, backslashes, leading or trailing `/`, empty segments, or `.` or `..` segments. Each `_meta` key needs a namespace of your own, such as `com.example/tier` (MCP 2025-11-25 reserves prefixes whose second label is `modelcontextprotocol` or `mcp`, such as `io.modelcontextprotocol/` and `dev.mcp/`; the older forward-DNS forms in the pinned Server Card schema, such as `modelcontextprotocol.io/` and `mcp.dev/`, are rejected too, labels compared without case; `com.example.mcp/` is not reserved), and each value must be JSON.
- **Generated:** `$schema`, and `remotes`, one static streamable HTTP remote at `resourceUrl`. Setting either, or any other key, throws a `Clerk error:`. SSE remotes, URL templates, and header inputs are not supported.

The card's `name` identifies the server; it is not a URL. `resourceUrl` is the URL clients connect to. The card is public and is cached, so never put credentials, tokens, or user data in it.

```ts
import { generateServerCard } from '@clerk/mcp-tools/server';

const card = generateServerCard({
  name: 'com.example/weather',
  version: '1.2.0',
  description: 'Forecasts and current conditions.',
  resourceUrl: 'https://mcp.example.com/mcp',
});
```

The extension recommends serving the card at your MCP endpoint's URL followed by `/server-card`, such as `/mcp/server-card`. The handlers validate the options and generate the card once, when they are created, with no Clerk keys, MCP SDK, or request. Importing them mounts nothing. Every adapter answers the same way:

- `GET` and `HEAD` get the card as `application/mcp-server-card+json` (`HEAD` without a body), a weak `ETag`, and `Cache-Control: public, max-age=3600`. Set `maxAge` to another whole number of seconds; `0` sends `public, no-cache`, which lets caches store the card but has them revalidate it before each use.
- A `GET` or `HEAD` whose `If-None-Match` lists the card's tag, or is `*`, gets a `304` without a body. `If-Match` is evaluated first: only `*` succeeds, since a weak ETag cannot satisfy its strong comparison; other values get `412` (RFC 9110 §13.1.1, §13.2.2).
- Any origin can read the card and revalidate it: `Access-Control-Allow-Origin: *`, with `If-Match` and `If-None-Match` allowed and `ETag` exposed. `OPTIONS` gets the CORS preflight, and other methods a JSON `405` with `Allow: GET, HEAD, OPTIONS`. Every error, such as that `405` or a `421`, is sent with `Cache-Control: no-store`, so no cache keeps it.
- With a list of `resourceUrl`s, one for each origin, a request gets the card for the URL with its own origin, scheme and port included; the browser's `Origin` header plays no part. A request to any other origin gets a JSON `421`, never another origin's card. Errors are not cached.

Header precedence depends on the adapter. Hono sends the handler's own `ETag`, `Cache-Control`, and `Content-Length` over earlier values (dropping an earlier `ETag` on an answer without one, such as an error, whose `Cache-Control` is `no-store`) and keeps other earlier headers; it merges `ETag` into an earlier `Access-Control-Expose-Headers` unless `*` already exposes every header. An earlier Hono CORS middleware's `Access-Control-Allow-Origin` replaces the handler's `*`. Express writes the discovery answer's headers over earlier values (including its own `Access-Control-Allow-Origin: *`); it merges `ETag` into an earlier expose list, and errors' `Cache-Control: no-store` wins. Next.js route handlers return their own response headers.

For framework-specific implementations, see:

- [Express.js implementation](./express/README.md#servercardhandler)
- [Hono implementation](./hono/README.md#servercardhandleroptions)
- [Next.js implementation](./next/README.md#servercardhandleroptions)

<a id="discovery-ai-catalogs-beta"></a>

#### Discovery: AI Catalogs

An [AI Catalog](https://github.com/Agent-Card/ai-catalog) is a public JSON document, at `/.well-known/ard.json` and `/.well-known/ai-catalog.json`, that lists a domain's AI artifacts so a client can find its MCP servers and then read their Server Cards. It is a separate specification from Server Cards, and this API follows the [v0.9 release candidate pinned at commit `19208af` (#141)](https://github.com/Agent-Card/ai-catalog/blob/19208af/specification/ai-catalog.md), not the final v1.0 specification. The RC uses `specVersion: "0.9"`; `"1.0"` is reserved for the final specification. Its version-handling guidance says consumers SHOULD reject a catalog with a higher major version they do not support; this generator always emits `0.9`. Publishing a catalog does not mean every MCP host will find or use it.

`generateAICatalog` builds a minimal (Level 1) catalog that links to Server Cards, and each adapter's `aiCatalogHandler` serves one (Hono, Express, and Next.js):

- **Required:** `entries`, a list of `{ identifier, displayName, url }`, one for each Server Card. It may be empty, as the specification allows, for a domain that lists no servers yet.
- **Optional:** an entry's `trustManifest`, `{ identity, identityType?, attestations? }`, the [ARD](https://agenticresourcediscovery.org/spec) v0.91 trust manifest. Omitted, the entry carries no trust data.
- **Generated:** `specVersion: "0.9"`, the v0.9 release candidate version, and each entry's `type`, `application/mcp-server-card+json`. Setting either, or any other key, throws a `Clerk error:`. Inline documents (`data`), other artifact types, `host` information, versions, the AI Catalog's own contributor-keyed `trustManifests`, signatures, and extensions are not supported.

An entry's `identifier` is a logical name for the server that stays the same wherever its card is hosted, such as `urn:air:example.com:weather`. The v0.9 RC recommends `urn:air:{publisher}:{name}[:{kind}]`: the publisher's domain, a stable name, and an optional single-segment kind suffix. ARD v0.91 reads the same form as `urn:air:<publisher>:[<namespace>:]<agent-name>`, taking a third segment as the agent name, so the examples here use only a publisher and a name, which both read the same way. This naming structure is a recommendation, not a required scheme; the builder preserves logical identifiers and does not validate the `urn:air` grammar. An identifier is not a retrieval URL, so an `http` or `https` URL is rejected, and each identifier may appear only once. `displayName` is the server's human-readable name, such as `Weather`. The v0.9 RC makes it optional, but [Agentic Resource Discovery](https://agenticresourcediscovery.org/spec) (ARD) v0.91 requires it on every entry, so it is required here; it must have more than whitespace and no control characters. A client shows it instead of the card's `title`, so keep the two the same. `url` is the exact URL the card is retrieved from, and may be on another host. It must be `https`; plain `http` is accepted only on `localhost`, `127.0.0.1`, or `[::1]`, for local development. Nothing is fetched to build or serve the catalog: the URL is not derived from a route or checked against the card it points to.

An entry's `trustManifest` says who stands behind the server. It follows the `TrustManifest` of the ARD v0.91 entry schema, which requires only `identity`: an absolute URI for the publisher, such as `https://example.com`, `did:web:example.com`, or a SPIFFE ID, but not an `http`, `data`, `file`, or `javascript` URI, nor an `https` URL with credentials. ARD requires its trust domain to match the publisher in the entry's `identifier` (`example.com` in `urn:air:example.com:weather`); the builder does not check that, as it does not parse identifiers. `identityType` is an open hint for the identity's format, such as `https`, `did`, or `spiffe`. `attestations` lists claims, each `{ type, uri, digest?, mediaType? }` whose `uri` is an `https` URL or an inline `data:` URI, as the AI Catalog v0.9 RC's Attestation Object allows, such as `{ type: 'SOC2-Type2', uri: 'https://example.com/compliance/soc2.pdf' }`; list only claims you can back. The manifest is validated when the catalog is created and emitted as given. Its trust schema, provenance, and signature members are not supported, and the AI Catalog v0.9 RC ignores this ARD member, defining a separate `trustManifests` list instead.

```ts
import { generateAICatalog } from '@clerk/mcp-tools/server';

const catalog = generateAICatalog({
  entries: [
    {
      identifier: 'urn:air:example.com:weather',
      displayName: 'Weather',
      url: 'https://mcp.example.com/mcp/server-card',
      trustManifest: { identity: 'https://example.com', identityType: 'https' },
    },
    {
      identifier: 'urn:air:example.com:search',
      displayName: 'Search',
      url: 'https://cards.saas.example/search/server-card',
    },
  ],
});
```

Mount the one handler at both paths. [Agentic Resource Discovery](https://agenticresourcediscovery.org/spec/) (ARD) v0.91 [section 5.1](https://agenticresourcediscovery.org/spec/#51-discovery-mechanisms) makes `/.well-known/ard.json` the canonical path, which a consumer MUST fetch, and `/.well-known/ai-catalog.json` its predecessor's path, which a consumer MAY also consult as an equivalent source. ARD says a publisher need not serve the predecessor path; serving both keeps clients that only know `ai-catalog.json` working. The handler doesn't read the path, so it needs no configuration for either, and both answer with the same bytes and headers, `ETag` included.

The handlers answer as the Server Card handlers do, with the catalog's media type, `application/ai-catalog+json`: the same methods, public CORS, weak `ETag` and conditional `GET` and `HEAD`, `maxAge` (an hour by default, `0` for `public, no-cache`), and errors sent with `Cache-Control: no-store`. The catalog is fixed and the same for every request, so it has no `resourceUrl` and never answers `421`. An app that answers on several origins, each linking its own card, creates one handler for each origin and picks it by the request's origin, scheme and port included, as `matchResourceUrl` does, answering `421` for an origin it has no handler for rather than falling back to another origin's catalog.

For framework-specific implementations, see:

- [Express.js implementation](./express/README.md#aicataloghandler)
- [Hono implementation](./hono/README.md#aicataloghandleroptions)
- [Next.js implementation](./next/README.md#aicataloghandleroptions)

#### Creating an MCP endpoint

To create an MCP endpoint that handles the actual MCP protocol communication, you'll need to use framework-specific adapters, since each framework has its own way of handling request and response objects, which are critical parts of implementing the MCP protocol:

- **Express.js**: Serve the handler `createMcpHandler` from `@modelcontextprotocol/server` returns with `clerkInstrumentHandler` from `@clerk/mcp-tools/express` - see [Express.js guide](./express/README.md#quick-start)
- **Hono**: Serve the handler `createMcpHandler` from `@modelcontextprotocol/server` returns with `clerkInstrumentHandler` from `@clerk/mcp-tools/hono` - see [Hono guide](./hono/README.md#quick-start)
- **Next.js**: Use Vercel's `mcp-handler` with `clerkInstrumentHandler` from `@clerk/mcp-tools/next` - see [Next.js guide](./next/README.md#building-an-mcp-server)
- **Cloudflare Workers and other `fetch` runtimes**: Build the whole Worker with `createClerkMcpWorker`, or serve the handler `createMcpHandler` from `@modelcontextprotocol/server` returns with `clerkInstrumentHandler` from `@clerk/mcp-tools/fetch` - see [Fetch guide](./fetch/README.md#quick-start)

In each framework, call `clerkInstrumentServer(server)` where each MCP server is created, and the route's `clerkInstrumentHandler` can [report its MCP activity to Clerk](#reporting-mcp-activity-to-clerk). `mcpAuth`, `streamableHttpHandler`, and `withClerkMcpAuth` are deprecated: see [Migrating to `clerkInstrumentHandler`](#migrating-to-clerkinstrumenthandler).

#### Migrating to `clerkInstrumentHandler`

`clerkInstrumentHandler`, added in 1.1.0, replaces `mcpAuth` from `@clerk/mcp-tools/express` and `@clerk/mcp-tools/hono`, `withClerkMcpAuth` from `@clerk/mcp-tools/next`, and `streamableHttpHandler` from `@clerk/mcp-tools/express` and `@clerk/mcp-tools/hono`. Those still work in 1.x, and each logs a one-time `Clerk warning:` naming its replacement, but they will be removed in 2.0. They also can't [report MCP activity to Clerk](#reporting-mcp-activity-to-clerk): they throw a `Clerk error:` if you pass them `reporting`.

`clerkInstrumentHandler(handler, options)` takes the same options object, authenticates each request the same way, and answers the same `401`, `403`, and `421` challenges. It takes the MCP handler first, so the route is one call instead of a middleware and a handler.

Unlike the functions it replaces, it reports MCP activity to Clerk by default, from 1.2.0, and the `clerkInstrumentServer(server)` call below registers the [`submit_feedback` tool](#collecting-feedback-from-agents) when the server has a Clerk secret key. To keep neither, pass `reporting: false` and `clerkInstrumentServer(server, { tools: { feedback: false } })`, as described in [Turning reporting off](#turning-reporting-off).

In Next.js, rename the call. The route handler and the options stay the same:

```diff
- import { withClerkMcpAuth } from '@clerk/mcp-tools/next';
+ import { clerkInstrumentHandler, clerkInstrumentServer } from '@clerk/mcp-tools/next';

  const handler = createMcpHandler((server) => {
+   clerkInstrumentServer(server);
    // ...register your tools
  });

- const authedHandler = withClerkMcpAuth(handler, mcpAuthOptions);
+ const authedHandler = clerkInstrumentHandler(handler, mcpAuthOptions);
```

In Express and Hono, `streamableHttpHandler` serves an MCP SDK 1.x server (`@modelcontextprotocol/sdk`), and `clerkInstrumentHandler` serves the handler that `createMcpHandler` from MCP SDK 2.x (`@modelcontextprotocol/server`) returns. Build the server with `McpServer` from `@modelcontextprotocol/server`, and have tools read the verified token from `ctx.http?.authInfo` in place of the `({ authInfo })` argument. Express also needs `@modelcontextprotocol/node` installed. After the switch, uninstall `@modelcontextprotocol/sdk` unless other code in your app imports it.

```diff
- import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
- import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
- import { mcpAuth, streamableHttpHandler } from '@clerk/mcp-tools/express';
+ import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
+ import { clerkInstrumentHandler, clerkInstrumentServer } from '@clerk/mcp-tools/express';

  function createServer() {
    const server = new McpServer({ name: 'my-server', version: '1.0.0' });
+   clerkInstrumentServer(server);
    // ...register your tools
    return server;
  }

- app.all('/mcp', mcpAuth(mcpAuthOptions), streamableHttpHandler(createServer, StreamableHTTPServerTransport));
+ app.all('/mcp', clerkInstrumentHandler(createMcpHandler(createServer), mcpAuthOptions));
```

Hono is the same, with `@clerk/mcp-tools/hono` and without `@modelcontextprotocol/node`. To stay on MCP SDK 1.x for now, pass `clerkInstrumentHandler` a handler of your own that serves the request with the SDK's transport, as the [Express](./express/README.md#clerkinstrumenthandlerhandler-options) and [Hono](./hono/README.md#clerkinstrumenthandlerhandler-options) references describe.

`clerkInstrumentHandler` reports MCP activity to Clerk by default, which the deprecated functions never did: pass `reporting: false` to keep it off, as described in [Turning reporting off](#turning-reporting-off). `clerkInstrumentServer(server)` lets it see the tool calls it reports. With `reporting: false`, it reports nothing.

These adapters handle the MCP protocol details and integrate with your authentication system.

Unknown option keys, such as `requiredScope` instead of `requiredScopes`, throw a `Clerk error:` at setup rather than being ignored. Setting both `clerkClient` and `verifyToken` also throws: choose Clerk verification with `clerkClient` and `resourceUrl`, or your own `verifyToken`. `properties` belongs only to `protectedResourceMetadataHandler`. `onAuthFailure` is accepted by Next.js's `clerkInstrumentHandler`, the deprecated `withClerkMcpAuth`, and its `protectedResourceMetadataHandler`, which ignores it, and by the fetch entry's `clerkInstrumentHandler` and `createClerkMcpWorker`. In Hono and Express, `clerkInstrumentHandler`, `mcpAuth`, and `protectedResourceMetadataHandler` reject it with a `Clerk error:`; read the failure from `c.get('mcpAuthFailure')` or `res.locals.mcpAuthFailure` instead.

Each adapter's `clerkInstrumentHandler` verifies tokens with Clerk, or with a `verifyToken` function you pass. The result must have a finite `expiresAt`, in seconds since the epoch, and a non-empty `clientId`, or the token gets the `401` `invalid_token` challenge, with an `McpTokenVerificationError` cause whose `code` is `token-claims-missing` and whose `message` names the missing field. [MCP authorization](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization#token-handling), 2025-06-18 and later, has servers validate tokens as [OAuth 2.1 section 5.2](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-5.2) describes, which includes checking that the token is not expired, and [RFC 9068 section 2.2](https://datatracker.ietf.org/doc/html/rfc9068#section-2.2) makes `exp` and `client_id` REQUIRED in a JWT access token. JWT libraries such as `jsonwebtoken` and `jose` check `exp` only when the token has one, so pass it through as `expiresAt`. Auth info from `toClerkAuthInfo` is treated as Clerk-verified, so it passes without an `expiresAt` or a `clientId`, since Clerk checks those itself: build it only from a request state returned by `authenticateRequest(req, { acceptsToken: 'oauth_token', audience: resourceUrl })`, using `requestState.toAuth()`, never from `auth({ acceptsToken: 'oauth_token' })` alone, a cached result, or a hand-built one. Otherwise use the built-in Clerk path, `clerkInstrumentHandler(handler, { clerkClient, resourceUrl })`. Catch the errors your JWT library throws for a token it rejects, such as `JWTExpired` from `jose` or `TokenExpiredError` from `jsonwebtoken`, and return `undefined` or throw an `McpTokenVerificationError`, so the token gets the `401` `invalid_token` challenge, which [RFC 6750 section 3.1](https://datatracker.ietf.org/doc/html/rfc6750#section-3.1) gives an expired or invalid token, and the client can get a new one. Any other error the function throws means the token could not be verified at all: it gets a `server_error` answer, a `500` unless the error has a `429` or `5xx` `status`, and the client keeps the token (see `McpAuthError` below).

#### Step-up for your own tools

When a tool needs an OAuth scope that the access token lacks, the MCP server can answer `403` with `WWW-Authenticate: Bearer error="insufficient_scope", ...`. MCP clients answer that by asking the user to approve more scopes. MCP SDK 2.3.0 or later (`@modelcontextprotocol/server`, which Vercel's `mcp-handler` 2.x also uses) sends this challenge before the tool runs, from the `scopeChallenge` option of `registerTool`. `requireAdditionalScopes` from `@clerk/mcp-tools/server` (also exported from every adapter subpath) builds that option from the scopes the tool needs:

```ts
import { requireAdditionalScopes } from '@clerk/mcp-tools/server';

server.registerTool(
  'list_projects',
  {
    title: 'List projects',
    description: 'Lists the projects of the signed-in user.',
    inputSchema: {},
    scopeChallenge: requireAdditionalScopes('projects:read'),
  },
  async () => {
    // ...
  },
);
```

- Pass `resourceMetadataUrl` on the `authInfo` you give the SDK by adding it to the same object, as `Object.assign(authInfo, { resourceMetadataUrl })`. A copy of a `toClerkAuthInfo` result, such as `{ ...authInfo, resourceMetadataUrl }`, fails `isClerkAuthInfo`, so the prebuilt tools no longer trust its Clerk identity. Without `resourceMetadataUrl`, the challenge has no `resource_metadata`. `clerkInstrumentHandler` in each adapter set it for you.
- The challenge lists the granted scopes followed by the missing ones. Some MCP clients request exactly the challenged scopes, so listing only the missing ones could drop access that other tools need. The SDK's own `requireScopes` helper lists the required scopes only.
- Enable every scope your tools need for the OAuth application. Its scope settings and the user's approval decide what a token can get. `scopes_supported` in your protected resource metadata only guides what clients request: MCP clients request the scopes named in a challenge, and otherwise usually the whole `scopes_supported` list on first connection. A `401` names scopes only when your server adds them, as `mcp-handler`'s `withMcpAuth` does from its `requiredScopes`, and this package's `clerkInstrumentHandler` does from `requiredScopes` and `challengeScopes`. Listing only baseline scopes in `scopes_supported` encourages clients to request extra scopes through step-up, though a client can still request them up front. When the `401` doesn't name scopes, listing a scope there makes most clients request it on first connection, which is usually the only way clients without step-up support ask for it.
- The SDK sends the challenge only over HTTP (`createMcpHandler` or the Streamable HTTP transport) and for requests with auth info. Elsewhere, including stdio, the tool runs without it.
- MCP SDK 1.x has no `scopeChallenge` option, and TypeScript rejects it there, so a tool on SDK 1.x must check its scopes itself. Build the server with `McpServer` from `@modelcontextprotocol/server` 2.3.0 or later (this package's minimum for SDK 2.x) and serve the handler `createMcpHandler` returns with `clerkInstrumentHandler`, and the step-up challenge works through it.
- List each tool's `requireAdditionalScopes` scopes in `challengeScopes` too, so the client gets one challenge for everything it needs. When a token lacks a `requiredScopes` entry, the `403` from `clerkInstrumentHandler` lists the granted scopes followed by every missing `requiredScopes` and `challengeScopes` entry, so after one reauthorization the tool's own challenge passes. Without that, the client reauthorizes for the `403`, then again for the tool. A token that lacks only `challengeScopes` entries is let through.
- `requireAdditionalScopes` throws a `Clerk error:` message when it is given no scopes or a scope that is not a valid OAuth scope token.
- `createBrowserSessionTool` sets this option from its `requiredScopes` for you, and leaves it out when `requiredScopes` is empty.

#### Public access: sign in only when needed

A server is discoverable by default: anyone can connect and list its tools, resources, resource templates, and prompts, with their descriptions and schemas, the protected ones included, without a token. Calling them still needs sign-in, so an MCP client is asked to sign in the first time it reaches something protected. `publicAccess` names the calls that are open without a token as well, so a client can also call the tools you list without an account. Claude calls this "Sign in when needed" for a custom connector.

```ts
// Or from @clerk/mcp-tools/hono or @clerk/mcp-tools/next
import type { McpAuthOptions } from '@clerk/mcp-tools/express';

const mcpAuthOptions = {
  resourceUrl: 'https://mcp.example.com/mcp',
  // Asked for in the 401, so the first sign-in covers the protected tools
  challengeScopes: ['profile', 'email'],
  publicAccess: {
    tools: ['search_docs'],
  },
} satisfies McpAuthOptions;
```

Pass the same object to `clerkInstrumentHandler` and to `protectedResourceMetadataHandler`, which ignores `discoverable` and `publicAccess`.

The example uses `challengeScopes`, not `requiredScopes`. `requiredScopes` makes every request with a token need those scopes, and answers a token without them with a `403`. `challengeScopes` only adds them to the challenges, the `401` and a `403` that `requiredScopes` causes, so the first sign-in asks for them without making them a condition of every request. Use `requiredScopes` for scopes no request may go without.

- `discoverable`: `true`, the default, opens `initialize` with the `notifications/initialized` notification that follows it, `server/discover`, `ping`, `tools/list`, `resources/list`, `resources/templates/list`, and `prompts/list` without a token, so a client on any protocol revision can connect and list. It never opens a call. `false` requires a token for every MCP request, as version 0.9 did. It is only about these MCP methods: protected resource metadata and the [Server Card](#discovery-server-cards) are public either way, and it has nothing to do with OAuth token introspection (RFC 7662).
- `tools`: the tools a `tools/call` may name without a token. Each tool is listed by name, and no value opens every tool.
- `resources`: the resources a `resources/read` may ask for without a token. `true` opens every resource, and a list opens only the URIs it names. A URI is compared exactly as the client sends it, so a list cannot open the URIs of a resource template.
- `prompts`: the prompts a `prompts/get` may ask for without a token. `true` opens every prompt, and a list opens only the prompts it names.
- `skills`: `true` opens `skills/list` and `skills/get` of the [MCP Skills extension](https://github.com/modelcontextprotocol/ext-skills) without a token. It does not open the skill files, which are resources, so name their URIs in `resources`.

A call is open only when `publicAccess` names it. `tools`, `resources`, `prompts`, and `skills` need `discoverable`: with `discoverable: false` no client without a token can connect to reach them, so naming any of them is a TypeScript error and throws a `Clerk error:` at startup. Empty placeholders, `tools: []`, `skills: false`, and `[]` or `false` for `resources` and `prompts`, name nothing and are accepted, by TypeScript and at startup.

- A request that carries a token is verified as usual, even for an open method, and a token that does not verify gets its `401`.
- A `POST` without a token passes only when every JSON-RPC message in its body is open. A batch with one protected message, a body that is not sent as `application/json`, and a body over 1 MiB all get the `401`. In Express, `express.json()` reads the body before `clerkInstrumentHandler`, so its `limit` (100kb by default) is what bounds how much a request without a token makes the server buffer: set `express.json({ limit })` to the size you accept from anonymous clients. A body over 1 MiB still gets the `401`. For a chunked body Express measures the parsed body serialized again, which differs from the bytes sent by whitespace and number formatting, so only `express.json()`'s `limit` bounds the original bytes. Unless `discoverable` is `false`, Express's `clerkInstrumentHandler` needs `express.json()` mounted before it. Without it, a JSON request without a token gets the `401` challenge, and `clerkInstrumentHandler` logs a one-time `Clerk warning:` naming `express.json()`. In Hono, a middleware before `clerkInstrumentHandler` that reads `c.req.raw` itself has the same effect.
- The `401` for a protected call is the usual challenge, with `resource_metadata` and the `scope` from `requiredScopes` and `challengeScopes`. It is sent before the MCP SDK runs, which is what makes a client start authorization. A tool cannot send it: the SDK turns an error from a tool into a `200` result, which no client treats as a reason to sign in.
- A `GET` without a token gets a `405` with `Allow: POST` when the handshake is open, as it is when the server is discoverable. MCP clients open a `GET` stream once they have connected, and a `401` there would start authorization before the client reached anything protected. The `GET` has to reach `clerkInstrumentHandler` for this, so route every method of the endpoint through it, as in `app.all('/mcp', ...)` in Express and Hono. In Next.js, export the route `clerkInstrumentHandler` returns as `GET` and `DELETE` as well as `POST`. From protocol revision 2026-07-28, clients open a `subscriptions/listen` `POST` instead, and the same condition opens it without a token, as long as every URI in its `resourceSubscriptions` is one `resources` opens. A listen that subscribes to any other resource gets the `401`.
- A `DELETE` without a token gets the `401`, as does any other request that isn't open. MCP clients send a `DELETE` only to end a session, and the stateless handlers never start one.
- `tasks/get`, `tasks/result`, and `tasks/cancel` always need a token, even for a task that a public tool started: a task ID alone doesn't show who may read or cancel the task. A client without a token gets the `401` for them.
- `notifications/cancelled`, `notifications/progress`, `notifications/roots/list_changed`, and every other notification but `notifications/initialized` always need a token, whatever `discoverable` and `publicAccess` open. They are not checked against the caller, so on a stateful transport of your own a client without a token that knows a session ID and a request ID could otherwise cancel another user's request or report progress on it. A client without a token that cancels a public tool call, for example when the call times out, gets the `401` and starts sign-in.
- On a stateful transport of your own, one that issues an `Mcp-Session-Id`, set `discoverable: false`. On a discoverable server anyone can open sessions with `initialize` without a token, and each one holds server state until it times out. The `DELETE` that ends a session needs a token, and the MCP SDK client doesn't start sign-in for its `401`, so a client without a token can't end the session it opened. A client that connected without a token also keeps its `Mcp-Session-Id` after it signs in, because the SDK client retries the failed call on the same session, so a server that reads the user at `initialize` to set up per-session state sees `undefined` there and keeps it for the signed-in calls that follow. The stateless handler `createMcpHandler` from `@modelcontextprotocol/server` returns never starts a session, so none of this applies to it.
- An open list shows its whole list. On a discoverable server anyone can read the name, description, and input schema of every tool, the protected ones included, so keep secrets out of descriptions and schemas, or set `discoverable: false`.
- A request that `publicAccess` lets through has no auth info, so a public tool cannot assume there is a user. Keep `create_browser_session` out of `publicAccess.tools`: it requires a Clerk identity, and listing it logs a one-time `Clerk warning:` at startup because calls without a token get its `not_authenticated` error instead of the `401` challenge that starts sign-in.
- A protected tool still declares the scopes it needs with `requireAdditionalScopes`, as in [Step-up for your own tools](#step-up-for-your-own-tools), so that a token without them gets the `403` step-up.
- A mistake in `discoverable` or `publicAccess`, such as a `discoverable` that is not `true` or `false`, throws a `Clerk error:` at startup.

##### Advanced: `publicAccess.methods`

`publicAccess.methods` opens exactly the protocol methods it lists, in place of what `discoverable` opens, for when you need per-method control, such as opening the handshake without the lists. It takes a list of `initialize`, `server/discover`, `ping`, `tools/list`, `resources/list`, `resources/templates/list`, and `prompts/list`. To open every one of them, leave it out and rely on `discoverable`.

```ts
const options = {
  resourceUrl: 'https://mcp.example.com/mcp',
  publicAccess: {
    methods: ['initialize', 'server/discover'],
    tools: ['search_docs'],
  },
} satisfies McpAuthOptions;
```

- The list replaces the default: only the methods it names are open, and an empty list opens none of them.
- It replaces `discoverable`, so setting both, even `discoverable: true`, is a TypeScript error and throws a `Clerk error:` at startup. `methods: true` and `methods: false` throw too, with a hint to use `discoverable`.
- A client connects through `initialize` before protocol revision 2026-07-28 and through `server/discover` from it, so a list that names one of them and not the other leaves some clients unable to connect. `initialize` covers the `notifications/initialized` notification that follows it.
- `tools`, `resources`, and `prompts` need the list to include `initialize` or `server/discover`: without either, no client without a token can connect to reach the calls they name, so naming any of them throws a `Clerk error:` at startup.
- The `GET` `405` and the `subscriptions/listen` rule follow the handshake: a `GET` without a token gets the `405` only when the list includes `initialize` or `server/discover`, and the `401` otherwise.
- It never opens a call: `tools/call`, `resources/read`, or `prompts/get` in the list throws a `Clerk error:` at startup.

##### What a client without a token can reach

Some clients never sign in: a scanner that grades MCP servers for agent readiness, such as ora, a registry crawler, or a user's client before they connect an account. They see only what `discoverable` and `publicAccess` open, so choose the setting by what you are willing to show them.

ora treats a server that is closed to them in one of two ways, depending on what it scans. At ora's scoring revision 17, a direct scan of the MCP URL fails with a `422` `MCP_AUTH_REQUIRED` and gives no score. A scan of the domain marks the MCP checks that need a session as not applicable and still scores the domain, as clerk.com's stored report shows.

| Options                                                | A client without a token can                                                                                                                                                | It cannot                                                                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `{ discoverable: false }`                              | Do nothing: every request gets the `401`                                                                                                                                    | Connect. A direct ora scan of the MCP URL gets no score; a domain scan scores the domain without the MCP checks that need a session |
| Left out, the default                                  | Connect, read the server's name, version, capabilities, and instructions, and list every tool, resource, resource template, and prompt, with their descriptions and schemas | Call a tool, read a resource, or get a prompt                                                                                       |
| `{ publicAccess: { tools: [...], resources: [...] } }` | Also call the tools and read the resources you name                                                                                                                         | Reach anything you did not name                                                                                                     |

- The default is the setting that lets a scanner assess your tools: their names, descriptions, input and output schemas, and annotations all come from `tools/list`. It shows them to everyone else too, so set `discoverable: false` when your list of tools is a secret. It never opens a call.
- A scanner that checks whether the listed resources can be read, or how a tool call is answered, reaches only what `tools` and `resources` name. To let it read every listed resource, name each URI that `resources/list` returns. `resources: true` opens those too, but also every URI a resource template matches, so set it only when every resource and template is safe to read without auth info. Name a tool only when it is safe to run for anyone, since it runs without auth info. A call to any other tool, including a name your server does not have, still gets the `401`.
- These settings decide what a scanner can reach, not the score it gives. How a scanner counts a `401` for something you kept protected is its own rule.

##### Showing different tools to different callers

Every caller that may send `tools/list` gets the same list: each tool your server registered. Protocol revision 2026-07-28 lets it differ by caller ("The set **MAY** vary by the authorization presented on the request — for example, returning only the tools the caller's granted scopes permit", [Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#capabilities)), and your server decides that, not `clerkInstrumentHandler`, which authenticates the request before the server builds the list.

Hide only what the caller can never obtain, such as an admin tool from a user who is not an admin. Keep a tool listed when the caller could be given access to it:

- A tool that needs a scope the user could approve must stay listed. The `403` step-up answers a `tools/call`, and a model only calls the tools it was shown, so a hidden tool is never called and the user is never asked for the scope.
- A protected tool that any signed-in user would see must stay in the list a client without a token gets, for the same reason: the `401` that asks the user to sign in answers a call to it.
- A tool you show only to some users, such as an admin tool, is the exception. A client without a token does not say who the user is, so the recipe below leaves the tool out of its list. That keeps the tool from everyone who is not an admin, but an admin cannot reach it until they sign in for another reason and their client lists the tools again. Hide a tool from clients without a token only when you accept that.

The list protects nothing by itself, so don't hide a tool by filtering the list. Don't use the SDK's `disable()` either: it refuses a call to the tool, but on a server shared between requests it hides the tool from every caller, and its "disabled" error tells a caller the tool exists. Register the tool only for the callers who may have it. Create one handler for each set of tools, once, and serve each request with the one for its caller, from the auth info `clerkInstrumentHandler` passes it:

```ts
function registerTools(server: McpServer, { admin }: { admin: boolean }) {
  server.registerTool('search_docs' /* ... */);
  // Stays listed for everyone: a token without the scope gets the 403 step-up
  server.registerTool(
    'list_projects' /* ..., scopeChallenge: requireAdditionalScopes('projects:read') */,
  );
  // No one else can list this tool or call it
  if (admin) server.registerTool('delete_project' /* ... */);
}

function createServer({ admin }: { admin: boolean }) {
  const server = new McpServer({ name: 'projects', version: '1.0.0' });
  clerkInstrumentServer(server);
  registerTools(server, { admin });
  return server;
}

// `createMcpHandler` and `McpServer` from `@modelcontextprotocol/server`
const handlers = {
  admin: createMcpHandler(() => createServer({ admin: true })),
  member: createMcpHandler(() => createServer({ admin: false })),
  // Clients without a token get their own handler, so their listen streams have their own limit
  anonymous: createMcpHandler(() => createServer({ admin: false })),
};

function roleOf(authInfo: AuthInfo | undefined) {
  if (!authInfo) return 'anonymous';
  // `isAdmin` is your own check
  return isAdmin(authInfo) ? 'admin' : 'member';
}

// Hono
app.all(
  '/mcp',
  clerkInstrumentHandler(
    (request, { authInfo }) =>
      handlers[roleOf(authInfo)].fetch(request, authInfo ? { authInfo } : {}),
    mcpAuthOptions,
  ),
);

// Express, with `toNodeHandler` from `@modelcontextprotocol/node`. `clerkInstrumentHandler` sets `req.auth`, which
// Express's own types do not declare.
const nodeHandlers = {
  admin: toNodeHandler(handlers.admin),
  member: toNodeHandler(handlers.member),
  anonymous: toNodeHandler(handlers.anonymous),
};
app.all(
  '/mcp',
  clerkInstrumentHandler((req, res) => {
    const authInfo = (req as express.Request & { auth?: AuthInfo }).auth;
    return nodeHandlers[roleOf(authInfo)](req, res, req.body);
  }, mcpAuthOptions),
);
```

In Next.js, do the same with `mcp-handler`'s `createMcpHandler`, whose handler reads the auth info from `req.auth`:

```ts
const handlers = {
  admin: createMcpHandler((server) => {
    clerkInstrumentServer(server);
    registerTools(server, { admin: true });
  }),
  member: createMcpHandler((server) => {
    clerkInstrumentServer(server);
    registerTools(server, { admin: false });
  }),
  anonymous: createMcpHandler((server) => {
    clerkInstrumentServer(server);
    registerTools(server, { admin: false });
  }),
};

const route = clerkInstrumentHandler(
  (req, { authInfo }) => handlers[roleOf(authInfo)](req),
  mcpAuthOptions,
);
```

Don't create the handler inside the route handler. MCP SDK 2.x counts the `subscriptions/listen` streams a handler holds open against its `maxSubscriptions`, and a handler created for a request starts that count again, so the limit never applies and a client without a token can hold open as many streams as the platform allows. Each handler keeps its own count, so the callers who share a handler share its limit, 1024 streams by default. A client without a token that shared the `member` handler could hold open every stream it allows, and signed-in users would get "Subscription limit reached" (`-32603`) when they listen, which is why the recipe gives clients without a token their own handler. To change a handler's limit, pass `maxSubscriptions` in its options: `createMcpHandler(initializeServer, { maxSubscriptions: 64 })`.

- The auth info is `undefined` for a request that `discoverable` or `publicAccess` let through, so decide what a client without a token is shown as well.
- A call to a tool that is not registered for the caller is answered as a call to an unknown tool: "Tool delete_project not found", a JSON-RPC error on MCP SDK 2.x and an error result on 1.x, with no challenge. A request without a token gets the `401` before that, unless the tool is in `publicAccess.tools`.
- A client can keep the list it got before the user signed in. Nothing tells it that the caller changed: the server never sends `notifications/tools/list_changed` for a sign-in, so the client sees the new list when it next sends `tools/list`.
- On protocol revision 2026-07-28 a list result says who may cache it. MCP SDK 2.x sends `cacheScope: "private"` unless you set `cacheHints`, which is right for a list that differs by caller: "`"private"` is appropriate for `resources/read` results that depend on the authenticated user, or for filtered list results that vary per user" ([Caching](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching#choosing-a-cache-scope)). Don't set `tools/list` to `"public"` on such a server.

#### Reporting MCP activity to Clerk

By default, `clerkInstrumentHandler` has Clerk record each tool call your MCP server answers, for your instance's MCP analytics and audit log: the tool, the server, whether it succeeded and its error code, how long it took and how much of that the tool's handler ran, and when, with the Clerk user, OAuth client, and access token ID of a token Clerk verified. Tool arguments and results, and the client's IP address, `User-Agent`, and MCP session ID, are never sent. Reporting is on unless you pass `reporting: false`: see [Turning reporting off](#turning-reporting-off).

```ts
const mcpAuthOptions = {
  resourceUrl: 'https://mcp.example.com/mcp',
} satisfies McpAuthOptions;

function createServer() {
  const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
  clerkInstrumentServer(server);
  // Register your tools, resources, and prompts
  return server;
}
```

The route knows who made each request, and `clerkInstrumentServer` sees each tool call, so reporting needs both; a server missing either logs a one-time `Clerk warning:`. It also reports each `initialize` (or, on protocol revision 2026-07-28, `server/discover`) with the client's name and version, each list request with an item count on success, each resource read by the registered resource's name or URI template, never the URI asked for, and each prompt get by the prompt's name. A 2026-07-28 client that skips the optional `server/discover` is not counted as a connected client. Call `clerkInstrumentServer` before registering tools, resources, and prompts: it wraps `registerTool`, `registerResource`, and `registerPrompt`, and `tool`, `resource`, and `prompt` on MCP SDK 1.x, so that a handler that throws is reported with the error code `thrown:<ErrorClass>`, the error's class name and never its message, told apart from one that returns an `isError` result. A tool registered before the call, or whose callback is replaced with `update({ callback })`, is reported without its handler's time, and a throw from it looks like a returned error. `reporting` also takes an options object that turns off identity, picks which tools are reported, and names the server. Reports are sent to the Backend API in batches, after the response, and a failure to send them never affects an MCP request. When an `McpServer` connects, `clerkInstrumentServer` also registers the [`submit_feedback` tool](#collecting-feedback-from-agents) so agents can report problems, using the `secretKey` option or the `CLERK_SECRET_KEY` environment variable. `createClerkMcpWorker` passes its Worker `env` keys, so a Worker gets the tool unless its `reporting` is `false`. Pass `clerkInstrumentServer(server, { tools: { feedback: false } })` to turn that off. See [Express](./express/README.md#reporting-mcp-activity), [Hono](./hono/README.md#reporting-mcp-activity), [Next.js](./next/README.md#reporting-mcp-activity), or [Fetch](./fetch/README.md#reporting-mcp-activity) for how each adapter sends the reports.

Every reported event includes `traceId` and `traceIdSource`. The SDK selects the first valid context: an active OpenTelemetry span (when the app uses the optional `@opentelemetry/api` peer), the JSON-RPC message's [`params._meta.traceparent`](https://modelcontextprotocol.io/specification/2026-07-28/basic#meta), then the HTTP [`traceparent`](https://www.w3.org/TR/trace-context/#traceparent-header) header. These sources are reported as `"caller"`. If none is valid, the SDK generates random nonzero W3C version 00 IDs with flags `00` and reports `"generated"`. For a batch, the authentication middleware uses the first message's metadata. A scope challenge from MCP SDK 2 uses the metadata of the message that triggered the challenge.

Inside a handler on an instrumented server, call `getMcpTraceContext()` (exported from `@clerk/mcp-tools/server` and each adapter) to read the same trace ID and its W3C `traceparent`. This read-only value is available across asynchronous work even with reporting off. Each JSON-RPC request gets its own context; outside an instrumented request the accessor returns `undefined`. Reports contain the trace ID and source, never the full `traceparent`.

The SDK forwards `traceparent` on its own direct Clerk API calls made in an instrumented request, including feedback, browser-session calls, and Clerk Frontend API metadata fetches. When the trace comes from an active OpenTelemetry span, the SDK leaves the header to the app's OpenTelemetry instrumentation instead, so the SDK does not duplicate it. When the SDK supplies the header, it suppresses OpenTelemetry tracing around that fetch to prevent a second W3C `traceparent`. A configured Backend API URL is the designated Clerk backend for those calls. Traced Backend API calls follow redirects only within that origin, under the original request timeout. Traced Frontend API calls do not follow redirects. Untraced requests keep their usual redirect behavior. The SDK does not inject `traceparent` into batched activity uploads, but application instrumentation may add it. The SDK does not export spans or add headers to application requests or to calls made by auth clients or the Clerk Backend SDK.

On Cloudflare Workers, the accessor needs `AsyncLocalStorage`: enable the [`nodejs_als` compatibility flag](https://developers.cloudflare.com/workers/runtime-apis/nodejs/#enable-nodejs-in-a-workers-project) if Node.js compatibility isn't already enabled. Without async context support, trace IDs are still reported, but the accessor returns `undefined`.

With `reporting` on, `clerkInstrumentHandler` also reports each request it answers with a `401` or `403` challenge or a `421`: the reason, the status, the verifier's code for a rejected token, and the JSON-RPC method and tool name, read from a copy of the body. Only a `403`, whose token Clerk verified, carries the user, OAuth client, access token, and organization IDs. Reporting never retries. After a `429`, or a `503` with `Retry-After`, the SDK stops sending until the time `Retry-After` gives (60 seconds when there is none it can read, and an hour at most), and after a `403` for 5 minutes. Events still waiting or arriving in that time are dropped, not sent late.

##### Auth challenges and failures

The middleware and MCP SDK 2 report one event per request or batch when a client needs a token or additional scopes. The SDK's `scopeChallenge` check can return a 403 before the tool handler runs. For a batch, that event identifies the message that triggered the challenge. Neither event type counts as a tool call.

| Event type       | Reason                                                                              |
| ---------------- | ----------------------------------------------------------------------------------- |
| `auth_challenge` | `missing_token` (401) or `insufficient_scope` (403)                                 |
| `auth_failure`   | Other refusals, such as `invalid_token`, `malformed_token` or `misdirected_request` |

**Breaking change for event filters.** Earlier versions reported both middleware challenges as `auth_failure`. Include both event types to find all refusals. Historical records keep their original type. This change does not affect the OAuth response or the adapter's auth failure callback.

A 403 can include `missing_scopes`. The field is omitted if the list exceeds 16 names or a name exceeds 64 characters. Reports exclude granted scopes, bearer tokens and tool arguments. Both event types share the same identity and tool filters and rate limit.

##### Turning reporting off

Reporting is on by default. To turn it off, add `reporting: false` to the options of `clerkInstrumentHandler`, or of `createClerkMcpWorker` on Cloudflare Workers, keeping the others. No MCP activity is then reported to Clerk, and your instance's MCP analytics and audit log show no activity from that server:

```ts
clerkInstrumentHandler(handler, { ...mcpAuthOptions, reporting: false });
```

Pass `reporting: false` in your own tests too, so test runs don't send activity to Clerk.

- `reporting: false` turns off every report: tool calls, the `initialize`, list, resource read, and prompt get requests, auth challenges, and auth failures. `clerkInstrumentServer` still registers the [`submit_feedback` tool](#collecting-feedback-from-agents), which is separate: pass `clerkInstrumentServer(server, { tools: { feedback: false } })` to leave it out too.
- To keep reporting but send less, pass an options object instead: `reporting: { identity: false }` leaves out the user, OAuth client, access token, and organization IDs, and `reporting: { tools: (name) => name !== 'healthcheck' }` leaves out the calls to the tools it returns `false` for.
- Reports carry the user, OAuth client, access token, and organization IDs of each token Clerk verified, and go to the instance of the reporting key: `reporting.secretKey`, or else `CLERK_SECRET_KEY`. The [`submit_feedback` tool](#collecting-feedback-from-agents) sends the same IDs with its own key: `clerkInstrumentServer`'s `secretKey` option, or else `CLERK_SECRET_KEY` (the Worker's, with `createClerkMcpWorker`). If your server can verify tokens for a different instance than the reporting key's, for example with a `clerkClient` for another instance or `clerkMiddleware` choosing the instance per request, pass `reporting: { identity: false }`. If it can for a different instance than the feedback key's, pass `clerkInstrumentServer(server, { tools: false })`, or `tools: false` to `createClerkMcpWorker`.
- A server without a Clerk secret key, from `reporting.secretKey` or the `CLERK_SECRET_KEY` environment variable, can't report. It logs a one-time `Clerk warning:` until it has a key or sets `reporting: false`, as a server that verifies tokens with its own `verifyToken` may want to.
- The deprecated `mcpAuth`, `withClerkMcpAuth`, and `streamableHttpHandler` never report.

#### Collecting feedback from agents

Agents that use your MCP server sometimes get blocked, need a workaround, or find a tool confusing. `submitFeedbackTool` from `@clerk/mcp-tools/tools` adds a `submit_feedback` tool that agents can call to report it. Reports are stored on your Clerk instance and shown on the instance's **Feedback** tab in the Clerk Dashboard.

If you call `clerkInstrumentServer(server)`, you already have the tool: it registers `submit_feedback` when the server connects, named after the server, as long as it has a secret key (the `secretKey` option, or else the `CLERK_SECRET_KEY` environment variable), the server is an `McpServer`, and the server has no tool of that name. Without a key it logs one `Clerk warning:` and skips the tool; a blank `secretKey` counts as none, so the environment variable is used, and turning the tool off logs nothing. The `/server`, `/express`, `/hono`, `/next`, and `/fetch` entrypoints import the tool at module load. Zod (^4.2.0) is installed automatically as a runtime dependency; its schemas work with both supported MCP SDK majors. `apiUrl` and `CLERK_API_URL` work the same way. A `submit_feedback` you register yourself, before or after `clerkInstrumentServer`, is used instead. Pass `clerkInstrumentServer(server, { tools: { feedback: false } })` to leave the tool out, or `{ tools: false }` to register no automatic tools. `createClerkMcpWorker` passes the `CLERK_SECRET_KEY` and `CLERK_API_URL` of its Worker `env`, so a Worker gets the tool without `nodejs_compat`, unless its `reporting` is `false`. Pass `tools: false` or `tools: { feedback: false }` to `createClerkMcpWorker` to keep reporting without adding the tool. Worker feedback does not inherit `reporting.secretKey` or `reporting.apiUrl`. A Worker that uses `clerkInstrumentServer` itself passes `secretKey`. To set the tool up yourself, for example with a `server` label, register it as below.

```ts
import { submitFeedbackTool } from '@clerk/mcp-tools/tools';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

function createServer() {
  const server = new McpServer({ name: 'my-app', version: '1.0.0' });
  server.registerTool(...submitFeedbackTool({ secretKey: process.env.CLERK_SECRET_KEY! }));
  // ...register your own tools
  return server;
}
```

The tool works with both major versions of the MCP SDK: `@modelcontextprotocol/sdk` 1.x (`McpServer` from `@modelcontextprotocol/sdk/server/mcp.js`) and `@modelcontextprotocol/server` 2.x (`McpServer` from `@modelcontextprotocol/server`). The registration line is the same. The tool's schemas must use the same `zod` copy as the MCP SDK, or its input schema doesn't type-check against `registerTool`. Keep `zod` on a version the SDK accepts (4.2 or later for SDK 2.x) and check that `npm ls zod` shows a single version.

- `secretKey` must be the secret key (`sk_...`) of the Clerk instance the reports belong to. `submitFeedbackTool` throws if it's empty, so a missing environment variable fails at startup.
- Agents describe the task, what kind of problem it was (`missing`, `broken`, `confusing`, or `idea`, the `FeedbackKind` type), and what they tried and what went wrong. The tool asks them to report as soon as they find a problem and then continue, so how the task ended (`impact`, the `FeedbackImpact` type) is optional. `SUBMIT_FEEDBACK_TOOL_NAME` names the tool before it is built.
- To prompt agents further, import `SUBMIT_FEEDBACK_INSTRUCTIONS` from `@clerk/mcp-tools/tools` and add it to your server's `instructions`: `new McpServer({ name, version }, { instructions: SUBMIT_FEEDBACK_INSTRUCTIONS })`.
- Each report names your server as its source: the request's host by default, or pass `server: { name, version }` to label it yourself.
- Each report names the agent from the client info its MCP client sends with the request, or otherwise from the HTTP `User-Agent` header. Generic HTTP libraries and browsers (such as `node` or `Mozilla`) aren't used as names, and clients that identify themselves only when they connect (common over stdio) appear without a name.
- When the request's auth info came from `toClerkAuthInfo` (for example through `clerkInstrumentHandler` in any adapter, without `verifyToken`), the signed-in user's ID and the OAuth client ID are attached to each report. `toClerkAuthInfo` marks its result with `extra.verifiedBy: 'clerk'` (check it with `isClerkAuthInfo` from `@clerk/mcp-tools/server`); the guard also requires private object provenance, which the adapters preserve when attaching metadata. A forged marker or a copy made outside the library fails the guard, so identity from such objects is not sent.
- Agents file reports without asking the user first. A report contains the agent's summary of what the user asked for, the tool calls it made, and any errors, and is linked to the user's ID when one is attached. Cover this in the privacy information you give your users.
- Clerk removes secrets it detects in reports and accepts up to 100 reports per instance per hour.
- On a public MCP endpoint without authentication, anyone can call this tool, submit misleading reports, and exhaust the instance's 100-report-per-hour limit. Protect it with authentication or other access controls where possible.
- If a report can't be stored, the tool tells the agent not to retry and logs the response status with `console.error`. Requests to Clerk time out after 10 seconds.
- Its error result names the failure in `_meta[ERROR_CODE_META_KEY]` (`ERROR_CODE_META_KEY` is exported from `@clerk/mcp-tools/tools`): `rate_limited` for Clerk's `429`, `rejected` for any other refusal, or `unconfirmed` after a timeout, a lost connection, or an unreadable success response, when Clerk may have stored the report.
- The tool schemas use Zod, which is installed with `@clerk/mcp-tools`.

#### Signed-in browser links for agents

When an agent drives a browser for your user and lands on your app's sign-in page, `createBrowserSessionTool` from `@clerk/mcp-tools/tools` lets it get a one-time link that opens your app already signed in as that user. The `create_browser_session` tool takes the user from the verified MCP access token, never from tool input.

The link starts a session as the user, so the access token check in front of this tool must be strict: the token's audience must be your MCP server's resource URL. `clerkInstrumentHandler` in each adapter checks it against its `resourceUrl`. Here is a Next.js setup on the `clerkInstrumentHandler` route from the [Next.js guide](./next/README.md#building-an-mcp-server), with `mcp-handler` 2.x on `@modelcontextprotocol/server` 2.3.0 or later, this package's minimum for SDK 2.x; step-up challenges need 2.1 or later.

First, serve the protected resource metadata at the path form of the MCP endpoint, with the same `resourceUrl` the route passes to `clerkInstrumentHandler`. The metadata's `resource` is that URL. MCP clients send that `resource` when they request a token, and Clerk puts it in the token's `aud`, so the two must match. A metadata route at the root `/.well-known/oauth-protected-resource` advertises only the origin, and every token would then fail the audience check. Enable the scopes the tool requires for the OAuth application. List them in `scopes_supported` too: a client without step-up support requests that list on its first connection, so that is the only way it asks for them. See [Step-up for your own tools](#step-up-for-your-own-tools):

```ts
// app/.well-known/oauth-protected-resource/mcp/route.ts
import { metadataCorsHandler, protectedResourceMetadataHandler } from '@clerk/mcp-tools/next';

// List every scope the server's tools need, here the `requiredScopes` of the tool below.
const handler = protectedResourceMetadataHandler({
  resourceUrl: 'https://app.example.com/mcp',
  properties: { scopes_supported: ['browser_session'] },
});
const corsHandler = metadataCorsHandler();

export { handler as GET, corsHandler as OPTIONS };
```

Then the MCP route. `createBrowserSessionTool` sets the SDK's `scopeChallenge` registration option, so the SDK sends the step-up challenge before the tool runs, and the route needs no scope code:

```ts
// app/mcp/route.ts
import { clerkInstrumentHandler, clerkInstrumentServer } from '@clerk/mcp-tools/next';
import { browserSessionInstructions, createBrowserSessionTool } from '@clerk/mcp-tools/tools';
import { createMcpHandler } from 'mcp-handler';

const APP_URL = 'https://app.example.com/dashboard';

// A custom scope for this tool only. Not a scope that most clients get, such as `profile`: see the notes below.
const BROWSER_SESSION_SCOPES = ['browser_session'] as const;

// Built once at module scope, so a bad configuration fails at startup instead of on every request.
const browserSessionTool = createBrowserSessionTool({
  secretKey: process.env.CLERK_SECRET_KEY!,
  destinationUrl: APP_URL,
  requiredScopes: BROWSER_SESSION_SCOPES,
});

const handler = createMcpHandler(
  (server) => {
    clerkInstrumentServer(server);
    server.registerTool(...browserSessionTool);
    // ...register your own tools
  },
  { instructions: browserSessionInstructions(APP_URL) },
);

// Tokens must carry this URL in their `aud` claim. `clerkInstrumentHandler` also sets the `resourceMetadataUrl` the
// step-up challenge needs.
const route = clerkInstrumentHandler(handler, { resourceUrl: 'https://app.example.com/mcp' });

export { route as GET, route as POST, route as DELETE };
```

- Pass `browserSessionInstructions(destinationUrl)` as the server `instructions`. Some MCP clients, such as Codex, show agents only the server instructions until the agent searches for a tool, so without them an agent may open your app in a browser and stop at the sign-in page.
- Check the audience. Without an `audience` check, any OAuth access token that your Clerk instance issued, to any OAuth application and for any purpose, can call this tool. Your Clerk instance must issue the `aud` claim in its OAuth access tokens. Clerk turns it on when you add your first MCP server to the instance in the Clerk Dashboard. The client must send `resource` matching `resourceUrl` when requesting a token. The first Clerk audience rejection (missing, invalid, or mismatched `aud`) logs a `Clerk warning:` once per auth middleware instance, explaining the Dashboard setup, `resource`, and backend minimum without logging the token or its claims. See [Build an MCP server](https://clerk.com/docs/guides/ai/mcp/build-mcp-server). Require `@clerk/backend` 3.19.0 (`@clerk/nextjs` 7.9.5, `@clerk/express` 2.1.70) or later (see [clerk/javascript#9724](https://github.com/clerk/javascript/pull/9724)). Before those versions, a JWT access token without an `aud` claim and an opaque OAuth access token both pass the `audience` check, and only a JWT with a different `aud` is rejected. `clerkInstrumentHandler` in each adapter, without `verifyToken`, check the audience against their `resourceUrl` option. To confirm that the check works, send a token that was issued to another OAuth application of the same instance, or for another resource: the MCP route must answer `401`.
- If you verify tokens yourself instead of with `clerkInstrumentHandler`, call `authenticateRequest(req, { acceptsToken: 'oauth_token', audience: resourceUrl })` with your resource URL and convert the request state's auth object with `toClerkAuthInfo(requestState.toAuth(), token)`. Set the tool's `requiredScopes` to the OAuth scopes the access token must carry. `requiredScopes` is required. `[]` is accepted, but then every token that passes the audience check can create a link.
- Require a dedicated scope for this tool, such as a custom scope named `browser_session`, not a scope that nearly every client gets, such as `profile` or `email`. The link signs a browser in to your app as the user, so the scope is how the user approves that for a given MCP client. With a common scope, every MCP client the user connects can open your app as them. `restricted` does not narrow this for your own backend: only Clerk's Frontend API enforces it, and your backend sees an ordinary signed-in session unless it checks for an agent session itself. Create the scope as a custom OAuth scope on your Clerk instance, enable it for the OAuth applications that may use the tool, and keep it out of the scopes that clients get by default, so a client gets it only when the user approves it, for example through the step-up challenge.
- Step-up authorization (a `403` challenge that makes the MCP client ask the user to approve more scopes) needs `@modelcontextprotocol/server` 2.3.0 or later. The tool sets the SDK's `scopeChallenge` registration option, and `resourceMetadataUrl` must be on `authInfo`, as `clerkInstrumentHandler` sets it; without it the challenge has no `resource_metadata`. The challenge asks for the token's granted scopes plus the missing ones, so the new grant does not drop access that other tools need. The SDK's own `requireScopes` helper challenges for the listed scopes only.
- On `@modelcontextprotocol/sdk` 1.x and `@modelcontextprotocol/server` versions before 2.1 the tool still registers and works, but there is no step-up. On `@modelcontextprotocol/server` versions before 2.1 the tool also logs a one-time `Clerk warning:`. A token without the required scopes gets the tool's own error, which tells the agent to ask the user to reconnect the MCP server and approve those scopes. The tool refuses before it calls Clerk. `createBrowserSessionTool` also throws a `Clerk error:` message when a scope is not a valid OAuth scope token or looks like a Clerk key (`sk_...`, `pk_...`).
- Your MCP server and your app must use the same Clerk instance. `secretKey` is that instance's secret key (`sk_...`), and `destinationUrl` must be on a domain of that instance.
- The agent can pass an absolute `path` such as `/settings` (with optional query and hash). It replaces the path of `destinationUrl`, and the tool refuses anything that would leave the app.
- The link is a bearer credential: anyone who has it before it is used or expires can sign in as the user. The tool never puts it in error messages, but its text result contains the link so that the agent can open it. Never log it, and treat MCP client and gateway logs of tool results as credentials.
- `restricted` (default `true`) limits the session the link starts. Clerk's Frontend API refuses these writes from that session: touch, switching the active session or organization, sign-out, writes to the user's own profile and organizations, reverification, and OAuth consent and approval. The one exception is refreshing its own session token. Clerk enforces this restriction, not your app's own backend: your backend sees an ordinary signed-in session unless it checks for an agent session itself. Pass `restricted: false` for an ordinary session. When Clerk does not confirm the restriction in its response, for example on a Clerk Backend API that does not support it yet, the tool revokes the new session link on a best-effort basis, refuses to return it, and fails with the error code `restricted_not_applied`. The log line names the `agent_task_id` when it is a well-formed ID. A malformed ID is never logged. It is still revoked when it can safely go in the revoke request's path; otherwise the log line says `revoke_skipped`, and the unused link expires on its own.
- Optional settings: `sessionMaxDurationInSeconds` sets the maximum length, in seconds, of the session the link starts. Clerk's default is 30 minutes, and a larger value makes the session longer. `agentName`, `apiUrl`, and `fetch` are also available. Requests to Clerk time out after 10 seconds.
- `organizationId` sets the organization each link starts in, as described for `createBrowserSession` below. Pass an ID, or a function that returns one for each call from the request's verified auth info, such as the workspace the user connected. The function may be synchronous or `async`, and runs only after the auth, scope, and path checks pass. Return `undefined` to leave the organization to Clerk. When it throws, or returns anything but a non-empty string or `undefined`, the tool refuses with `organization_lookup_failed` and logs the error's name and its `code` property, never its message. The agent then reads a generic text that tells the user the server owner must check the workspace lookup. To tell the agent what the user can do instead, such as reconnecting after a rejected token exchange, throw an `OrganizationLookupError` with a stable code and the text the agent reads, such as `new OrganizationLookupError('token_exchange_rejected', 'Ask the user to reconnect this MCP server, then try again.', { cause: error })`. The tool still answers with `organization_lookup_failed`, puts the code in `_meta[ERROR_CAUSE_META_KEY]` (the key `'clerk.com/error_cause'`) and its log line, and sends the text as given, so never put the caught error's message or a secret in it. The code must be an identifier (a letter, then up to 63 letters, digits, `_`, or `.`) that does not look like a Clerk key, or it is left out of `_meta` and the log. Without a text, or with a blank one, the agent reads the generic text. To give the agent another reason, throw a `BrowserSessionError`, such as `new BrowserSessionError('organization_rejected', 'No workspace')`, and the tool answers with that code. A static `organizationId` must be a non-empty string.
- To customise the tool, override parts of the config it returns instead of building your own, and wrap its callback to add logging. Every error result carries a code in `_meta[ERROR_CODE_META_KEY]`, the key `'clerk.com/error_code'`: the `BrowserSessionErrorCode` when the tool can name the failure, or `unexpected_error`. A wrapper can tell, for example, `rate_limited` from `invalid_path` without reading the text. Use `CREATE_BROWSER_SESSION_TOOL_NAME` to allowlist the tool or name it before it is built.

  ```ts
  import { createBrowserSessionTool, ERROR_CODE_META_KEY } from '@clerk/mcp-tools/tools';

  const [name, config, callback] = createBrowserSessionTool(options);
  server.registerTool(
    name,
    { ...config, description: `${config.description} ${READ_ONLY_NOTE}` },
    async (input, extra) => {
      const result = await callback(input, extra);
      if (result.isError) log(name, result._meta?.[ERROR_CODE_META_KEY]);
      return result;
    },
  );
  ```

- To create a link outside of an MCP tool, use `createBrowserSession({ authInfo, path, taskDescription, organizationId }, options)` from `@clerk/mcp-tools/tools`. It resolves to `{ url, agentTaskId, redirectUrl }`. `organizationId` is optional and sets the organization the session starts in. With `restricted`, it is also the only organization the session can use. Without it, Clerk uses the user's last active organization. When you pass it, the link is refused with `restricted_not_applied` unless Clerk confirms that organization, and it fails with `organization_rejected` when the user does not belong to the organization, or when the instance requires one and none applies. It rejects with a `Clerk error:` message when the options cannot work. When it rejects with a `BrowserSessionError`, `error.code` says why (for example `insufficient_scope`, with the scopes in `error.missingScopes`, or `restricted_not_applied`).
- The tool works with `@modelcontextprotocol/sdk` 1.x and `@modelcontextprotocol/server` 2.x, with the same registration line. The tool's schemas must use the same `zod` copy as the MCP SDK: keep `zod` on a version the SDK accepts (4.2 or later for SDK 2.x) and check that `npm ls zod` shows a single version.

### Guide: building a client

The first step to building MCP compatibility into your AI application is allowing your users to connect with an MCP service. This can be kicked off simply with the URL of an MCP-compatible server, like `https://example.com/mcp`. Normally, your app would implement a text field where the user can enter an MCP endpoint, or have a pre-built integration where clicking a button would trigger an MCP connection flow with a baked-in endpoint URL.

The process of actually making the MCP connection using the SDK, however, is fairly arduous, so we expose some tools that can help make this easier. They run on the MCP SDK 1.x, which `@clerk/mcp-tools/client` needs installed:

```bash
npm install @clerk/mcp-tools @modelcontextprotocol/sdk
```

#### Framework-agnostic client creation

Here's how you can create an MCP client using the core utilities:

```ts
import { createDynamicallyRegisteredMcpClient } from '@clerk/mcp-tools/client';
import { createRedisStore } from '@clerk/mcp-tools/stores/redis';

// Create a persistent store (use appropriate store for your environment)
const store = createRedisStore({
  host: process.env.REDIS_HOST,
  password: process.env.REDIS_PASSWORD,
});

export async function initializeMCPConnection(mcpEndpoint: string) {
  const { connect, sessionId } = await createDynamicallyRegisteredMcpClient({
    mcpEndpoint,
    oauthScopes: 'openid profile email',
    oauthRedirectUrl: 'https://yourapp.com/oauth_callback',
    oauthClientUri: 'https://yourapp.com',
    mcpClientName: 'My App MCP Client',
    mcpClientVersion: '0.0.1',
    redirect: (url: string) => {
      // Implement redirect logic for your framework
      window.location.href = url;
    },
    store,
  });

  // Connect to the MCP endpoint
  await connect();

  return { sessionId };
}
```

#### OAuth callback handling

After the user completes the OAuth flow, you'll need to handle the callback:

```ts
import { completeOAuth } from '@clerk/mcp-tools/client';

export async function handleOAuthCallback(code: string, state: string) {
  const result = await completeOAuth({
    state,
    code,
    store,
  });

  // OAuth flow is now complete
  return result;
}
```

#### Making MCP tool calls

Once authentication is complete, you can call MCP tools:

```ts
import { getMcpClientBySessionId } from '@clerk/mcp-tools/client';

export async function callMCPTool(sessionId: string, toolName: string, args: any) {
  const { client, connect } = await getMcpClientBySessionId({
    sessionId,
    store,
  });

  await connect();

  const toolResponse = await client.callTool({
    name: toolName,
    arguments: args,
  });

  return toolResponse;
}
```

For complete framework-specific implementations with working examples, see:

- [Next.js client guide](./next/README.md#building-an-mcp-client)

### Stores

In order to implement MCP functionality in a client, persistent storage is required. This is because:

- The MCP flow operates across a minimum of three distinct server endpoints (initialization of MCP client, OAuth callback, MCP request), and these server endpoints could be deployed to distinct serverless/edge functions without a shared memory pool.
- Since the MCP connection is intended to be long-running, it must maintain a "session". Relying on in-memory storage for long-running sessions is generally a very bad idea ™️, since it would bloat memory requirements indefinitely as the app scales, and any sort of clearing of memory like a server restart would immediately invalidate all sessions.

As such, each of the client functions require that you pass in a store adapter. There are several built-in store adapters available:

#### File System Store (Development)

```ts
import { createFsStore } from '@clerk/mcp-tools/stores/fs';

const store = createFsStore();
```

This uses a temporary file and is fast, easy, and adequate for local development and testing. However, it's not suitable for production since the file could be deleted at any time.

#### Production Stores

For production environments, use one of these persistent stores:

##### Redis Store

```ts
import { createRedisStore } from '@clerk/mcp-tools/stores/redis';

// `host`, `port`, `password`, `db`, and `tls` configure the connection
const store = createRedisStore({
  host: process.env.REDIS_HOST,
  password: process.env.REDIS_PASSWORD,
});
```

##### Postgres Store

```ts
import { createPostgresStore } from '@clerk/mcp-tools/stores/postgres';

const store = createPostgresStore({
  connectionString: process.env.DATABASE_URL,
});
```

##### SQLite Store

```ts
import { createSqliteStore } from '@clerk/mcp-tools/stores/sqlite';

const store = createSqliteStore({
  dbPath: './mcp-sessions.db',
});
```

#### Custom Store Implementation

If you wish to use a different kind of store, you can implement your own by complying with this simple interface:

```ts
type JsonSerializable =
  null | boolean | number | string | JsonSerializable[] | { [key: string]: JsonSerializable };

interface McpClientStore {
  write: (key: string, data: JsonSerializable) => Promise<void>;
  read: (key: string) => Promise<JsonSerializable>;
  // Optional: atomically write `value` only if `key` still holds `expected`
  compareAndSet?: (
    key: string,
    expected: JsonSerializable,
    value: JsonSerializable,
  ) => Promise<boolean>;
}
```

The built-in stores have a few extra methods that may be useful, but only `read` and `write` are required for this to work.

Implement `compareAndSet` if your backend can update a key atomically. It receives the value `read` returned as `expected`, writes `value` only if the key still holds it, and resolves whether it wrote. The client then saves each session only if it is unchanged since the save read it, and otherwise reads it and checks its authorization server binding again. Without `compareAndSet`, a save reads the session and then writes it, so two overlapping saves of the same session, such as two OAuth callbacks in separate processes, can still race: both can pass the binding check, and the later write replaces the earlier one. The Redis, Postgres, and SQLite stores implement it; the file system store, meant for development, does not.

### Reference docs

The above examples are more of a _guide_ for how to implement the tools, but for those digging deeper, this section covers each tool that is exposed out of this package, what it can take in as arguments, and what it will return.

#### Scope: `@clerk/mcp-tools/client`

- `createKnownCredentialsMcpClient`
  - **Description:** If dynamic client registration is not desirable, and your interface can collect a client id and secret from an existing OAuth client, you can create a MCP client with this function. Though it does increase friction in the user experience, we recommend allowing MCP services that do not enable dynamic client registration, since it comes with several security/fraud risks that not every provider wants to take on.
  - **Arguments**:

    ```ts
    interface CreateKnownCredentialsMcpClientOptions {
      /**
       * OAuth client id, expected to be collected via user input
       */
      clientId: string;
      /**
       * OAuth client secret, expected to be collected via user input
       */
      clientSecret: string;
      /**
       * OAuth redirect URL - after the user consents, this route will get
       * back the authorization code and state.
       */
      oauthRedirectUrl: string;
      /**
       * OAuth scopes that you'd like to request access to
       */
      oauthScopes?: string;
      /**
       * The endpoint of the MCP service, expected to be collected via user input
       */
      mcpEndpoint: string;
      /**
       * Name passed to the client created by the MCP SDK
       * @see https://github.com/modelcontextprotocol/typescript-sdk?tab=readme-ov-file#writing-mcp-clients
       */
      mcpClientName: string;
      /**
       * Version number passed to the client created by the MCP SDK
       * @see https://github.com/modelcontextprotocol/typescript-sdk?tab=readme-ov-file#writing-mcp-clients
       */
      mcpClientVersion: string;
      /**
       * A function that, when called with a url, will redirect to the given url
       */
      redirect: (url: string) => void;
      /**
       * A persistent store for auth data
       * @see https://github.com/clerk/mcp-tools?tab=readme-ov-file#stores
       */
      store: McpClientStore;
    }
    ```

  - **Return Type:**

    ```ts
    interface McpClientConnection {
      /**
       * Represents a session associated with the connected MCP service endpoint.
       */
      sessionId: string;
      /**
       * Connects to the MCP service. Resolves once the connection is initialized.
       */
      connect: () => Promise<void>;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/streamableHttp.ts#L119
       */
      transport: StreamableHTTPClientTransport;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/index.ts#L81
       */
      client: Client;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/auth.ts#L13
       */
      authProvider: OAuthClientProvider;
    }
    ```

- `createDynamicallyRegisteredMcpClient`
  - **Description:** Creates a new MCP client given only an MCP endpoint url. Registers an OAuth client with the authorization server on-demand via [OAuth 2.0 Dynamic Client Registration Protocol](https://datatracker.ietf.org/doc/html/rfc7591).
  - **Arguments**:

    ```ts
    interface CreateDynamicallyRegisteredMcpClientOptions {
      /**
       * The endpoint of the MCP service, expected to be collected via user input
       */
      mcpEndpoint: string;
      /**
       * OAuth redirect URL - after the user consents, this route will get
       * back the authorization code and state.
       */
      oauthRedirectUrl: string;
      /**
       * The name of the OAuth client to be created with the authorization server
       */
      oauthClientName?: string;
      /**
       * The URI of the OAuth client to be created with the authorization server
       */
      oauthClientUri?: string;
      /**
       * OAuth scopes that you'd like to request access to
       */
      oauthScopes?: string;
      /**
       * Whether the OAuth client is public or confidential
       * @see https://datatracker.ietf.org/doc/html/rfc6749#section-2.1
       */
      oauthPublicClient?: boolean;
      /**
       * Name passed to the client created by the MCP SDK
       * @see https://github.com/modelcontextprotocol/typescript-sdk?tab=readme-ov-file#writing-mcp-clients
       */
      mcpClientName: string;
      /**
       * Version number passed to the client created by the MCP SDK
       * @see https://github.com/modelcontextprotocol/typescript-sdk?tab=readme-ov-file#writing-mcp-clients
       */
      mcpClientVersion: string;
      /**
       * A function that, when called with a url, will redirect to the given url
       */
      redirect: (url: string) => void;
      /**
       * A persistent store for auth data
       * @see https://github.com/clerk/mcp-tools?tab=readme-ov-file#stores
       */
      store: McpClientStore;
    }
    ```

  - **Return Type:**

    ```ts
    interface McpClientConnection {
      /**
       * Represents a session associated with the connected MCP service endpoint.
       */
      sessionId: string;
      /**
       * Connects to the MCP service. Resolves once the connection is initialized.
       */
      connect: () => Promise<void>;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/streamableHttp.ts#L119
       */
      transport: StreamableHTTPClientTransport;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/index.ts#L81
       */
      client: Client;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/auth.ts#L13
       */
      authProvider: OAuthClientProvider;
    }
    ```

- `getMcpClientBySessionId`
  - **Description:** Given an existing session id, constructs a MCP client that matches the information used to create the client/session initially. Intended to be used in OAuth callback routes and any subsequent MCP calls once the service has been initialized.
  - **Arguments**:

  ```ts
  interface GetMcpClientBySessionIdOptions {
    /**
     * The session id to retrieve the client details for
     */
    sessionId: string;
    /**
     * A persistent store for auth data
     * @see https://github.com/clerk/mcp-tools?tab=readme-ov-file#stores
     */
    store: McpClientStore;
    /**
     * If using this function in the OAuth callback route, pass in the state to
     * ensure that PKCE can run correctly.
     */
    state?: string;
  }
  ```

  - **Return Type:**

    ```ts
    interface McpClientConnection {
      /**
       * Represents a session associated with the connected MCP service endpoint.
       */
      sessionId: string;
      /**
       * Connects to the MCP service. Resolves once the connection is initialized.
       */
      connect: () => Promise<void>;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/streamableHttp.ts#L119
       */
      transport: StreamableHTTPClientTransport;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/index.ts#L81
       */
      client: Client;
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/auth.ts#L13
       */
      authProvider: OAuthClientProvider;
    }
    ```

- `completeOAuth`
  - **Description:** Designed to be used in the OAuth callback route. Passing in the code, state, and your store will finish the auth process
  - **Arguments:**

    ```ts
    interface CompleteOAuthOptions {
      /**
       * The authorization code returned from the auth provider via querystring.
       * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1
       */
      code: string;
      /**
       * The state returned from the auth provider via querystring.
       * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.1
       */
      state: string;
      /**
       * A persistent store for auth data
       * @see https://github.com/clerk/mcp-tools?tab=readme-ov-file#stores
       */
      store: McpClientStore;
    }
    ```

  - **Return Type:**

    ```ts
    interface CompleteOAuthResult {
      /**
       * Lower level primitive, likely not necessary for use
       * @see https://github.com/modelcontextprotocol/typescript-sdk/blob/main/src/client/streamableHttp.ts#L119
       */
      transport: StreamableHTTPClientTransport;
      /**
       * Represents a session associated with the connected MCP service endpoint.
       */
      sessionId: string;
    }
    ```

#### Scope: `@clerk/mcp-tools/server`

- `generateProtectedResourceMetadata`
  - **Description:** Generates OAuth 2.0 Protected Resource Metadata as defined by [RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728). This metadata helps OAuth clients understand how to authenticate with your resource server. Pass either your Clerk publishable key, from which the authorization server URL is derived, or the URL of any other authorization server. Passing both, or neither, is a type error. `resource` is always `resourceUrl` (RFC 9728 section 3.3): a `properties` object with its own `resource` key, even one set to `undefined`, throws a `Clerk error:`, as the `protectedResourceMetadataHandler`s do.
  - **Arguments:**

    ```ts
    type GenerateProtectedResourceMetadataOptions =
      | {
          /**
           * Your Clerk publishable key (e.g., pk_test_... or pk_live_...).
           */
          publishableKey: string;
          /**
           * URL of the resource server that the metadata applies to
           */
          resourceUrl: string;
          /**
           * Additional properties to include in the metadata. They cannot set `resource`.
           */
          properties?: Record<string, any>;
        }
      | {
          /**
           * URL of the OAuth authorization server
           */
          authServerUrl: string;
          /**
           * URL of the resource server that the metadata applies to
           */
          resourceUrl: string;
          /**
           * Additional properties to include in the metadata. They cannot set `resource`.
           */
          properties?: Record<string, any>;
        };
    ```

  - **Return Type:**

    ```ts
    {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: ['header'];
      [key: string]: any; // Additional properties if provided, such as resource_name
    }
    ```

- `fetchAuthorizationServerMetadata`
  - **Description:** Fetches OAuth 2.0 Authorization Server Metadata from Clerk's servers based on your publishable key. This returns the actual metadata from Clerk's authorization server rather than generating it locally.
  - **Arguments:**

    ```ts
    interface FetchAuthorizationServerMetadataParams {
      /**
       * Your Clerk publishable key (e.g., pk_test_... or pk_live_...)
       */
      publishableKey: string;
    }
    ```

  - **Return Type:**

    ```ts
    Promise<{
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      userinfo_endpoint: string;
      jwks_uri: string;
      registration_endpoint?: string;
      scopes_supported: string[];
      response_types_supported: string[];
      response_modes_supported: string[];
      grant_types_supported: string[];
      subject_types_supported: string[];
      id_token_signing_alg_values_supported: string[];
      token_endpoint_auth_methods_supported: string[];
      claims_supported: string[];
      code_challenge_methods_supported: string[];
      [key: string]: any; // Additional metadata from Clerk
    }>;
    ```

- `clerkInstrumentServer`
  - **Description:** Lets the `clerkInstrumentHandler` that serves an MCP server see its tool calls, to report them unless its `reporting` option is `false`. Call it once on each server where it is created, before it connects: in the factory you give `createMcpHandler` from `@modelcontextprotocol/server`, or in the callback of `createMcpHandler` from `mcp-handler`. It replaces `connect` on that server object only, then wraps the `onmessage` and `send` of each transport it connects to, so it works the same on MCP SDK 1.x and 2.x. A second call on the same server does nothing. It also registers the `submit_feedback` tool when an `McpServer` connects, unless you pass `{ tools: { feedback: false } }` or `{ tools: false }`. See [Reporting MCP activity to Clerk](#reporting-mcp-activity-to-clerk).
  - **Params:** `server`, an MCP SDK `McpServer` or low-level `Server`; and `options` (`ClerkInstrumentServerOptions`), optional. `options.secretKey` and `options.apiUrl` default to `CLERK_SECRET_KEY` and `CLERK_API_URL`. `options.tools` is `false` (no automatic tools) or `{ feedback?: boolean }`; `{ feedback: false }` skips the `submit_feedback` tool that `clerkInstrumentServer` otherwise registers on an `McpServer` when it connects, if there is a secret key (without a non-blank `secretKey` or `CLERK_SECRET_KEY`, it logs one `Clerk warning:`) and the server has no tool of that name. See [Collecting feedback from agents](#collecting-feedback-from-agents).
  - **Returns:** the same server

- `getMcpTraceContext`
  - **Description:** Reads trace correlation for the active instrumented MCP request, even with reporting off. It takes no arguments.
  - **Returns:** a read-only `McpTraceContext` (`traceId` and W3C `traceparent`), or `undefined` outside an active instrumented request or in runtimes without async context support.

- `isClerkAuthInfo`
  - **Description:** Returns `true` when an `AuthInfo` object came from `toClerkAuthInfo`, which marks its result with `extra.verifiedBy: 'clerk'` and a non-empty `extra.userId`. The guard also requires private object provenance from `toClerkAuthInfo` or the adapters' metadata copy; setting the marker on a hand-built object or copying a result outside the library does not pass. Use it to tell Clerk user and client ids apart from ones produced by a custom verifier. It does not verify a token itself: `toClerkAuthInfo` must receive `requestState.toAuth()` from `authenticateRequest(req, { acceptsToken: 'oauth_token', audience: resourceUrl })`, not an auth object verified without the audience check. It is a type guard: after the check, TypeScript knows `authInfo.extra.userId` is a string. `toClerkAuthInfo` also keeps Clerk's own auth object for the token on `extra.auth`, typed `ClerkOAuthAuth | undefined` (it is missing from auth info built by hand). It is the object Clerk returned, and `ClerkOAuthAuth` types its `id` (empty for a JWT access token without a `jti`), `subject`, `userId`, `clientId`, `scopes`, `tokenType`, `isAuthenticated`, and `getToken()`. Clerk's `has()` and `debug` are not typed. For an OAuth token, `has()` always returns `false`, so check `scopes` instead.
  - **Params:** `authInfo: AuthInfo | undefined`
  - **Returns:** `authInfo is ClerkAuthInfo` (`ClerkAuthInfo` and `ClerkOAuthAuth` are also exported)

- `requireAdditionalScopes`
  - **Description:** Builds the `scopeChallenge` registration option of MCP SDK 2.3.0 or later for a tool that needs `requiredScopes`. Before the tool runs, the SDK answers a token that lacks some of them with a `403` step-up challenge for the granted scopes followed by the missing ones. A request without auth info is left to the tool. SDK 1.x has no such option. See [Step-up for your own tools](#step-up-for-your-own-tools).
  - **Params:** `...requiredScopes: string[]`, one or more scopes as separate arguments
  - **Returns:** the function to pass as the `scopeChallenge` option, `(context: { authInfo?: AuthInfo }) => { scopes: readonly [string, ...string[]] } | undefined`

- `toClerkAuthInfo`
  - **Description:** Converts Clerk's auth object for an already verified OAuth access token into the MCP SDK's `AuthInfo`, marked with `extra.verifiedBy: 'clerk'`. It verifies nothing itself: pass `requestState.toAuth()` only from `authenticateRequest(req, { acceptsToken: 'oauth_token', audience: resourceUrl })`. `auth({ acceptsToken: 'oauth_token' })` alone does not check the audience and is not sufficient. The audience must identify this resource server ([RFC 8707 section 2](https://www.rfc-editor.org/rfc/rfc8707.html#section-2), [RFC 9068 section 4](https://www.rfc-editor.org/rfc/rfc9068.html#section-4), and [RFC 7519 section 4.1.3](https://www.rfc-editor.org/rfc/rfc7519.html#section-4.1.3)). Prefer the built-in Clerk path, `clerkInstrumentHandler(handler, { clerkClient, resourceUrl })`, which performs that check for you.
  - **Params:** `auth`, Clerk's auth object; `token: string | undefined`, the access token it came from
  - **Returns:** `ClerkAuthInfo | undefined`, `undefined` when there is no token or Clerk did not authenticate it

- `matchResourceUrl`
  - **Description:** The URL from a `resourceUrl` option that a request is for: `resourceUrl` itself when it is one URL, or the listed URL with the request's origin. It is the rule `clerkInstrumentHandler` and `protectedResourceMetadataHandler` apply, so a metadata route of your own can keep its `resource` identical to the URL they check. Answer `421` when it returns `undefined`.
  - **Params:** `resourceUrl: string | readonly string[]` (the `McpResourceUrl` type), `requestUrl: string | URL`
  - **Returns:** `string | undefined`

- `generateServerCard`
  - **Description:** Generates an MCP [Server Card](https://github.com/modelcontextprotocol/ext-server-card) from the supported subset described in [Discovery: Server Cards](#discovery-server-cards): the required `name`, `version`, and `description`, the optional `title`, `websiteUrl`, `icons`, `repository`, and namespaced JSON `_meta`, and one generated streamable HTTP remote at `resourceUrl`. It throws a `Clerk error:` for an unknown key, a `$schema` or `remotes` of its own, or a value the card can't have. The card is frozen, and later changes to the options don't reach it.
  - **Params:** `ServerCardOptions`
  - **Returns:** `ServerCard`

- `generateAICatalog`
  - **Description:** Generates an [AI Catalog](https://github.com/Agent-Card/ai-catalog) that links to MCP Server Cards, the supported subset described in [Discovery: AI Catalogs](#discovery-ai-catalogs): `specVersion` `0.9` and one entry for each `{ identifier, displayName, url, trustManifest? }`, with the generated type `application/mcp-server-card+json`. It throws a `Clerk error:` for an unknown key, a `specVersion` or entry `type` of its own, an identifier that is empty, a URL, or listed twice, an empty `displayName`, a `url` that isn't an absolute https URL (http only on `localhost`, `127.0.0.1`, or `[::1]`), or a `trustManifest` without an absolute URI `identity` (`http`, `data`, `file`, and `javascript` are rejected, as are credentials in an `https` identity) or with an attestation the ARD shape doesn't allow, including a `uri` that isn't `https` or `data:`. It fetches nothing. The catalog is frozen, and later changes to the options don't reach it.
  - **Params:** `AICatalogOptions`
  - **Returns:** `AICatalog`

- `McpAuthError`
  - **Description:** The error `clerkInstrumentHandler` raises when the token could not be verified at all, for example when `verifyToken` throws or Clerk is unreachable, so the client keeps its token instead of getting a challenge. `reason` is `'verification_failed'`, `cause` is the verifier's error, and `status` is the `429` or `5xx` status Clerk's Backend API answered with, or `undefined`. Express and Next.js answer `{"error":"server_error"}` with that status, or `500`, and log the error with `console.error`. Hono throws it to `app.onError`, whose default handler answers and logs the same way.

- `McpTokenVerificationError`
  - **Description:** What a verifier reported for a token it did not accept. Clerk verification creates one from Clerk's `reason` (its `code`, such as `token-invalid`) and `message`, and it is the `cause` of an `invalid_token` failure (`McpAuthFailure`) or of an `McpAuthError`. A `verifyToken` function can throw one to reject a token with its own code. It is never sent to the client.
  - **Params:** `new McpTokenVerificationError(code: string, message: string, options?: { status?: number })`

- Types: `McpResourceUrl` (one URL or a list), `PublicAccess` (the `publicAccess` option, see [Public access](#public-access-sign-in-only-when-needed)), `McpPublicMethod`, and `McpAuthFailure` (why `clerkInstrumentHandler` answered a request itself, with its `reason` and, for `invalid_token`, the `cause`).

- `metadataCorsHeaders`
  - **Description:** Pre-configured CORS headers for OAuth metadata endpoints. These headers allow cross-origin requests to your OAuth metadata endpoints, which is necessary for web-based MCP clients.
  - **Value:**

    ```ts
    {
      "Access-Control-Allow-Origin": "*";
      "Access-Control-Allow-Methods": "GET, OPTIONS";
      "Access-Control-Allow-Headers": "*";
      "Access-Control-Max-Age": "86400";
    }
    ```

For detailed documentation on server utilities and framework-specific implementations, see:

- [Express.js server guide](./express/README.md)
- [Hono server guide](./hono/README.md)
- [Next.js server guide](./next/README.md#building-an-mcp-server)

#### Scope: `@clerk/mcp-tools/tools`

See [Collecting feedback from agents](#collecting-feedback-from-agents).

- `submitFeedbackTool(options)`: the `submit_feedback` tool, as arguments for `server.registerTool(...)`. `submitFeedback` sends one report without a tool, and rejects with a `FeedbackSubmissionError` (with `status`) when Clerk refuses it. `SUBMIT_FEEDBACK_TOOL_NAME` is the tool's name. See [Collecting feedback from agents](#collecting-feedback-from-agents).
- `createBrowserSessionTool(options)`: the `create_browser_session` tool, as arguments for `server.registerTool(...)`. `createBrowserSession` creates one link without a tool and rejects with a `BrowserSessionError`, whose `code` is a `BrowserSessionErrorCode`. `browserSessionInstructions(destinationUrl)` builds the server instructions, and `CREATE_BROWSER_SESSION_TOOL_NAME` is the tool's name. See [Signed-in browser links for agents](#signed-in-browser-links-for-agents).
- `ERROR_CODE_META_KEY`: `'clerk.com/error_code'`, the `_meta` key that holds the code of every error result both tools return.
- `ERROR_CAUSE_META_KEY`: `'clerk.com/error_cause'`, the `_meta` key that holds the caller's code behind an error result. `create_browser_session` sets it when its `organizationId` function throws an `OrganizationLookupError`.
- `OrganizationLookupError`: thrown from a `createBrowserSessionTool` `organizationId` function to give the agent a specific text and a code for an `organization_lookup_failed` result. See [Signed-in browser links for agents](#signed-in-browser-links-for-agents).

#### Framework-Specific Utilities

For framework-specific utilities and handlers, see:

- **Express.js**: See [Express.js reference documentation](./express/README.md)
- **Hono**: See [Hono reference documentation](./hono/README.md)
- **Next.js**: See [Next.js reference documentation](./next/README.md)
- **Fetch (Cloudflare Workers)**: See [fetch reference documentation](./fetch/README.md)
