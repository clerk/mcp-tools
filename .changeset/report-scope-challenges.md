---
'@clerk/mcp-tools': patch
---

Report HTTP 403 scope challenges from MCP SDK 2 as `insufficient_scope` authentication failures in MCP Analytics. A rejected batch produces one event for the message that required more scopes.
