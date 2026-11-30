---
section: changed
---

- **PM status checks stay compact, and sessions expose their saved follow-ups.** `factory_status` now returns each work item's id, title, type, step, pull request, note and reason, with only its review verdict and the names of its failing merge checks; pass `verbose: true` for every recorded check and reviewer note. `get_session` returns the follow-up prompts a session saved (with their source and state), or an empty list, so a PM can turn them into issues.
