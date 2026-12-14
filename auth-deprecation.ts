// Why `mcpAuth` and `withClerkMcpAuth` are deprecated. Each adapter's JSDoc repeats the text in the function's
// `@deprecated` tag, so editors and agents reading the declarations see the same text the warning logs.
// `streamableHttpHandler`'s deprecation is in `streamable-http-deprecation.ts`.
export const MCP_AUTH_DEPRECATION =
  'Use `clerkInstrumentHandler(handler, options)`, which takes the same options, authenticates each request the same way, and reports MCP activity to Clerk unless you pass `reporting: false`. Replace `mcpAuth(options)` and the MCP handler after it with `clerkInstrumentHandler(handler, options)`, where `handler` is the handler `createMcpHandler` from `@modelcontextprotocol/server` returns. `mcpAuth` will be removed in `@clerk/mcp-tools` 2.0. See https://github.com/clerk/mcp-tools#migrating-to-clerkinstrumenthandler';

export const WITH_CLERK_MCP_AUTH_DEPRECATION =
  'Replace `withClerkMcpAuth(handler, options)` with `clerkInstrumentHandler(handler, options)`, which takes the same handler and options, authenticates each request the same way, and reports MCP activity to Clerk unless you pass `reporting: false`. `withClerkMcpAuth` will be removed in `@clerk/mcp-tools` 2.0. See https://github.com/clerk/mcp-tools#migrating-to-clerkinstrumenthandler';

// Module-level, so an app that sets up auth in several places, or with both the Express and Hono adapters, warns once
// per process for each function
const warned = new Set<string>();

function warnOnce(name: string, deprecation: string) {
  if (warned.has(name)) return;
  warned.add(name);
  console.warn(`Clerk warning: \`${name}\` is deprecated. ${deprecation}`);
}

/**
 * Logs the `mcpAuth` deprecation with `console.warn` the first time either adapter creates the middleware.
 */
export function warnMcpAuthDeprecated() {
  warnOnce('mcpAuth', MCP_AUTH_DEPRECATION);
}

/**
 * Logs the `withClerkMcpAuth` deprecation with `console.warn` the first time it wraps a handler.
 */
export function warnWithClerkMcpAuthDeprecated() {
  warnOnce('withClerkMcpAuth', WITH_CLERK_MCP_AUTH_DEPRECATION);
}
