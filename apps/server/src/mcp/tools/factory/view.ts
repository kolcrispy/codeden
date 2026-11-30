import type {
  FactoryMergeCheckSummary,
  FactoryMergeChecks,
  FactoryStatus,
  FactoryWorkItem,
} from "@codeden/contracts";

/** One line about a work item: enough to act, without its whole history. */
function brief(w: FactoryWorkItem) {
  return {
    itemId: w.id,
    title: w.title,
    type: w.type,
    step: w.step,
    trust: w.trust,
    author: w.author,
    issue: w.issue?.number ?? null,
    pr: w.pr?.number ?? null,
    note: w.note,
    reason: w.reason,
  };
}

/** One item's merge checks, compacted: its verdict and which checks failed. */
function summary(c: FactoryMergeChecks): FactoryMergeCheckSummary {
  return {
    itemId: c.itemId,
    title: c.title,
    pr: c.prNumber,
    verdict: c.verdict,
    failing: c.checks.filter((check) => check.state === "fail").map((check) => check.name),
  };
}

/**
 * The `factory_status` payload. Compact unless `verbose`: one line per item, and of its merge
 * checks only the verdict and the names that failed, so a routine status check doesn't spend
 * the PM's context on check history. `verbose` has the full `FactoryMergeChecks`, as the
 * factory panel shows them.
 */
export function factoryStatusView(s: FactoryStatus, verbose: boolean) {
  return {
    mode: s.mode,
    loopState: s.loopState,
    pausedReason: s.pausedReason,
    // "Finish current work, then stop": the items still in flight before the loop stops.
    drain: s.drain,
    autoMerge: s.limits.autoMerge,
    trustedAuthors: s.limits.trustedAuthors,
    githubLogin: s.githubLogin,
    limits: s.limits,
    spendToday: s.spendToday,
    mergesToday: s.mergesToday,
    consecutiveFailures: s.consecutiveFailures,
    waiting: s.backlog.map(brief),
    inProgress: s.inProgress.map(brief),
    ignored: s.ignored.map(brief),
    // Held out of the loop (factory_hold_issue or the label): not taken in, or parked.
    held: s.held.map((h) => ({
      issue: h.issue.number,
      title: h.issue.title,
      itemId: h.itemId,
      reason: h.reason,
      by: h.by,
      since: h.since,
    })),
    mergeChecks: verbose ? s.mergeChecks : s.mergeChecks.map(summary),
    // The PRs the factory owns: the merge queue first, then the rest and today's merges.
    pullRequests: s.pullRequests.map((p) => ({
      pr: p.pr.number,
      title: p.title,
      state: p.state,
      queuePosition: p.queuePosition,
      note: p.note,
    })),
    recent: s.recent.slice(0, 10).map(brief),
    // Up to 50 review follow-ups can be held for the scout: the count and the first few.
    scout: s.scout && {
      ...s.scout,
      heldFollowUps: s.scout.heldFollowUps.slice(0, 10).map((h) => ({
        title: h.title,
        severity: h.severity,
        pr: h.pr?.number ?? null,
      })),
      heldFollowUpCount: s.scout.heldFollowUps.length,
    },
  };
}
