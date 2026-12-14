---
'@clerk/mcp-tools': minor
---

MCP activity reporting is now on by default. `clerkInstrumentHandler` in every adapter, and `createClerkMcpWorker` from `@clerk/mcp-tools/fetch`, report to Clerk for your instance's MCP analytics and audit log unless you pass `reporting: false`. `reporting: true` is no longer needed, and still works. Activity reports carry the same fields as before, and never tool arguments, results, or error messages, or the client's IP address, `User-Agent`, or MCP session ID. To keep reporting off, as it was in 1.1.0, add `reporting: false` to your existing options:

```ts
clerkInstrumentHandler(handler, { ...mcpAuthOptions, reporting: false });
```

- Without a secret key, from `reporting.secretKey` or the `CLERK_SECRET_KEY` environment variable (the Worker `env` in `@clerk/mcp-tools/fetch`), nothing is reported, and a one-time `Clerk warning:` says how to set one or turn reporting off. On Hono and Workers, such a server no longer waits to read a refused request's body for a report it can't send.
- `createClerkMcpWorker` now passes each server to `clerkInstrumentServer` by default, so it also registers the `submit_feedback` tool when the Worker `env` has a `CLERK_SECRET_KEY`, as `clerkInstrumentServer` does in the other adapters. Agents call that tool to send Clerk feedback, written by the agent, about their task and what went wrong, with the Clerk user and OAuth client IDs. Pass `tools: false` to skip the tool and keep reporting, or `reporting: false` to leave the server alone. A `tools` object with any key other than `feedback`, such as `{ submit_feedback: false }`, now throws a `Clerk error:` instead of leaving the tool on: `createClerkMcpWorker` throws when it is created, and `clerkInstrumentServer` where it is called, which in a per-request factory is on each request.
- Reports carry the user, OAuth client, access token, and organization IDs of each token Clerk verified, and are sent with the reporting secret key. If your server can verify tokens for another Clerk instance than that key's, for example with a `clerkClient` for another instance or `clerkMiddleware` choosing the instance per request, pass `reporting: { identity: false }`, and `tools: false` (or `clerkInstrumentServer(server, { tools: false })`) so `submit_feedback` doesn't send those IDs either.
- The deprecated `mcpAuth`, `withClerkMcpAuth`, and `streamableHttpHandler` still report nothing. Moving to `clerkInstrumentHandler` turns reporting on.
