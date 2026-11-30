---
section: fixed
---

- **OMP's own MCP tool forms no longer ask for CodeDen's tools.** When oh-my-pi reported the command it runs before its "Allow tool" form, CodeDen judged the form as a shell command, so read-only and plan-mode sessions refused it. The form is now judged as the MCP tool it names, and CodeDen's own tools run silently at every permission level.
