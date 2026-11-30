---
section: fixed
---

- **Fast type corrections.** `factory_set_type` records the new type and returns at once while builders and reviews run; the GitHub label and comment are posted in the background instead of holding the call, and an item that already started still conflicts immediately.
- **Code issues are not docs.** Classification treats a named code path (`src/`, `.ts`), test command (`pnpm test`) or code symbol as a bug or feature, even when the issue also mentions the changelog or docs; the classifier prompt says the same.
- **Focused tests and progress.** Builder briefs and revise rounds run the focused suite while other sessions work, leave the full `pnpm test` to CI or an idle machine, and call `report_progress` around commands expected to take more than five minutes.
