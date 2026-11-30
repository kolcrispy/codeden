---
section: fixed
---

- **Starting two sessions no longer conflicts on the changelog.** The shared `changes/` folder is ignored when comparing session scopes, so two requests that only both add a changelog fragment start without a conflict. The same work key and overlapping code paths still conflict.
