---
'@clerk/mcp-tools': minor
---

MCP activity reporting is now on by default. `clerkInstrumentHandler` in every adapter, and `createClerkMcpWorker` from `@clerk/mcp-tools/fetch`, report to Clerk for your instance's MCP analytics and audit log unless you pass `reporting: false`. `reporting: true` is no longer needed, and still works. What is reported hasn't changed: never tool arguments, results, or error messages, or the client's IP address, `User-Agent`, or MCP session ID. To keep reporting off, as it was in 1.1.0, pass `reporting: false`:

```ts
clerkInstrumentHandler(handler, { ...mcpAuthOptions, reporting: false });
```

- Without a secret key, from `reporting.secretKey` or the `CLERK_SECRET_KEY` environment variable (the Worker `env` in `@clerk/mcp-tools/fetch`), nothing is reported, and a one-time `Clerk warning:` says how to set one or turn reporting off.
- `createClerkMcpWorker` now passes each server to `clerkInstrumentServer` by default, so it also registers the `submit_feedback` tool when the Worker `env` has a `CLERK_SECRET_KEY`. Pass `tools: false` or `tools: { feedback: false }` to skip the tool, or `reporting: false` to leave the server alone.
- The deprecated `mcpAuth`, `withClerkMcpAuth`, and `streamableHttpHandler` still report nothing. Moving to `clerkInstrumentHandler` turns reporting on.
