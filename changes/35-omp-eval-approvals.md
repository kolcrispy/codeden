---
section: fixed
---

- **OMP's eval approvals follow your permission level.** oh-my-pi's "Allow tool: eval" prompt is now decided by CodeDen's permission level like its edits and commands: Full and Auto run an ordinary eval without asking, Supervised asks, and code that writes outside the worktree, runs a risky command or touches CodeDen's credentials still asks or is refused. Read-only and plan-mode sessions refuse eval, and a code the prompt showed only in part still asks.
