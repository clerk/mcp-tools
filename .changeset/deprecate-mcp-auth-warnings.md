---
'@clerk/mcp-tools': patch
---

`mcpAuth` and `withClerkMcpAuth` now log a one-time deprecation warning, as `streamableHttpHandler` already did. Use `clerkInstrumentHandler(handler, options)` instead: it takes the same options and also reports MCP activity to Clerk. The deprecated functions will be removed in 2.0. See [Migrating to `clerkInstrumentHandler`](https://github.com/clerk/mcp-tools#migrating-to-clerkinstrumenthandler).
