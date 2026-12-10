---
'@clerk/mcp-tools': minor
---

`clerkInstrumentServer(server, options?)` now registers the `submit_feedback` tool from `submitFeedbackTool` when an `McpServer` connects, named after the server, so agents can report gaps to your Clerk instance. It uses the new `secretKey` and `apiUrl` options, or else the `CLERK_SECRET_KEY` and `CLERK_API_URL` environment variables, and skips the tool without a key. It also skips the tool when the server already has one named `submit_feedback`, and a `submit_feedback` you register later replaces it. The tool is registered before the MCP SDK connects. `clerkInstrumentServer` now imports it, so it needs `zod`, a peer dependency, installed. `createClerkMcpWorker` passes the keys of its Worker `env`, so a Worker gets the tool when `reporting` is on. Pass `{ tools: { feedback: false } }`, or `{ tools: false }` for no automatic tools (the new `ClerkInstrumentServerOptions` type), to opt out. A low-level `Server` is unchanged.
