---
'@clerk/mcp-tools': minor
---

MCP activity reporting is now on by default. `clerkInstrumentHandler` and `createClerkMcpWorker` report to your instance's MCP analytics and audit log without `reporting: true`, which still works. Reports carry the same fields as in 1.1.0. To keep reporting off, add `reporting: false`:

```ts
clerkInstrumentHandler(handler, { ...mcpAuthOptions, reporting: false });
```

- Without a secret key (`CLERK_SECRET_KEY` or `reporting.secretKey`), nothing is reported, and a one-time `Clerk warning:` says how to fix it.
- Workers built with `createClerkMcpWorker` now also get the `submit_feedback` tool, as `clerkInstrumentServer` servers already do. Pass `tools: false` to leave it out.
- A misspelled `tools` key, such as `{ submit_feedback: false }`, now throws a `Clerk error:` instead of leaving the tool on.
- Reports and `submit_feedback` include the user IDs of verified tokens. If your server can verify tokens for a different Clerk instance than its reporting key (`reporting.secretKey` or `CLERK_SECRET_KEY`), pass `reporting: { identity: false }`. If it can for a different instance than the `submit_feedback` key, pass `tools: false`.
- The deprecated `mcpAuth`, `withClerkMcpAuth`, and `streamableHttpHandler` don't report. Move to `clerkInstrumentHandler` to get reporting.
