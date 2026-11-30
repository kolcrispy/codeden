---
section: fixed
---

- **Session starts refuse a provider that cannot launch.** Claude Code's detection now rejects a Windows npm `.cmd` shim that sessions cannot start, with a message naming the shim. A start on a provider that isn't ready is refused before the session and its worktree exist, and with the default on Auto the next ready provider is used.
