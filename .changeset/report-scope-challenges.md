---
'@clerk/mcp-tools': patch
---

Report missing tokens and insufficient scopes as `auth_challenge` events in MCP Analytics. Include missing scope names when available, including for HTTP 403 challenges from MCP SDK 2. A rejected batch produces one event for the message that required more scopes.
