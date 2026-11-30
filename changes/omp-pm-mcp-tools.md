---
section: fixed
---

- **OMP PM and planning sessions can call CodeDen's own tools again.** OMP runs MCP tools as bash commands (`mcp__codeden_…`), which read-only sessions refused as not being on the command allowlist. A call that is exactly one CodeDen MCP tool command now runs silently, like the same tool on the other providers, with no approval card at any permission level, including read-only and plan mode.
- **OMP's own tool approvals follow the level instead of becoming questions.** Any `Allow tool: <name>` form with the Approve/Deny select is an approval, including native tools CodeDen has no mapping for (`commit`, `hub`, `debug` and the rest): a form that names a command or files is judged as that command or edit, a bare one by its name, and a truncated target still asks. At Full and Auto these tools run without a card, Supervised asks, and read-only and plan mode refuse them.
