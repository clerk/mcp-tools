---
'@clerk/mcp-tools': minor
---

`clerkInstrumentServer(server, options?)` now registers the `submit_feedback` tool from `submitFeedbackTool` when an `McpServer` connects, named after the server, so agents can report gaps to your Clerk instance. It needs the `CLERK_SECRET_KEY` environment variable, and skips the tool without it. It also skips the tool when the server already has one named `submit_feedback`, and a `submit_feedback` you register later replaces it. It loads the tool on first use, so `zod` is only needed when the tool is registered; without `zod` it logs one `Clerk warning:` and leaves the tool out. Pass `{ tools: { feedback: false } }`, or `{ tools: false }` for no automatic tools (the new `ClerkInstrumentServerOptions` type), to opt out. A low-level `Server` is unchanged.
