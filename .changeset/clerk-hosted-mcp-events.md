---
'@clerk/mcp-tools': minor
---

Add `@clerk/mcp-tools/events`: `clerkEvents` answers the MCP events extension's `events/list`, `events/subscribe`, `events/unsubscribe`, and `events/poll` methods for Clerk-authenticated users, with the event types its `listEvents` option returns for each user. Each type's `match` of exact values decides which events the user receives, an optional `filter` narrows it with any matcher, and an optional JMESPath `transform` reshapes each event. `publish` sends every event to Clerk, which matches it against the subscriptions, delivers it to webhook subscribers with retries, and serves it to pollers.
