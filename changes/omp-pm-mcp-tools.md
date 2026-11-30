---
section: fixed
---

- **OMP PM and planning sessions can call CodeDen's own tools again.** OMP runs MCP tools as bash commands (`mcp__codeden_…`), which read-only sessions refused as not being on the command allowlist. A call that is exactly one CodeDen MCP tool command now runs silently, like the same tool on the other providers, with no approval card at any permission level, including read-only and plan mode.
