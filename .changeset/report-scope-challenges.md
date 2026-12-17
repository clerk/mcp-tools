---
'@clerk/mcp-tools': patch
---

Report missing tokens and insufficient scopes as `auth_challenge` events in MCP Analytics. This includes HTTP 403 challenges from MCP SDK 2 before a tool runs. A batch produces one event for the message that required more scopes. The event includes `missing_scopes` when available. OAuth responses and adapter callbacks are unchanged.
