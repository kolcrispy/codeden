---
section: added
---

- **OMP questions, plan mode and steering.** oh-my-pi (OMP) sessions now show its `ask` forms as CodeDen questions (choices, checkboxes, multi-select, text, numbers and "Other"), route a plain confirmation through approvals, and run its ACP `plan` mode: edits and writing commands are refused until you approve the plan, and approving it leaves plan mode. Steering injects a message into the running turn through OMP's `_session/steering`, and an idle message starts a normal turn.
- **OMP compaction.** **Compact now** works for OMP sessions through its `/compact` command, with the usual "Compacting…"/"Context compacted" notices, the context size left, and a clear skipped or failed result.
- **OMP subagent cards.** A `task` call now shows a subagent card with its agent type, task, result and token/duration stats, plus the child's own transcript when OMP's session file can be read. A missing transcript leaves the card as it is.
