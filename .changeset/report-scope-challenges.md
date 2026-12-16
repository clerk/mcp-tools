---
'@clerk/mcp-tools': patch
---

**Breaking change for event filters.** Middleware now reports `missing_token` and `insufficient_scope` as `auth_challenge`. Include both `auth_challenge` and `auth_failure` in filters that must match all refusals. Historical records keep their original type.

Also report HTTP 403 scope challenges from MCP SDK 2. A batch produces one event for the message that required more scopes. The event includes `missing_scopes` when available. OAuth responses and adapter callbacks are unchanged.
