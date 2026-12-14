---
'@clerk/mcp-tools': patch
---

`mcpAuth` in `@clerk/mcp-tools/express` and `@clerk/mcp-tools/hono`, and `withClerkMcpAuth` in `@clerk/mcp-tools/next`, now log one `console.warn` per process when called, as `streamableHttpHandler` does, and their `@deprecated` tags say the same thing: use `clerkInstrumentHandler(handler, options)` instead, which takes the same options and also reports MCP activity to Clerk. They will be removed in 2.0. The `streamableHttpHandler` warning is shorter too, and links to the same migration section. The README has a new [Migrating to `clerkInstrumentHandler`](https://github.com/clerk/mcp-tools#migrating-to-clerkinstrumenthandler) section, and its examples no longer use the deprecated functions.
