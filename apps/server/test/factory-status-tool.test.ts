import type { FactoryItem, FactoryMergeChecks, MergeCheck } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { factoryStatusView } from "../src/mcp/tools/factory/view";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

let env: FactoryEnv;
afterEach(async () => {
  await env?.close();
});

const AT = "2026-12-01T09:00:00.000Z";

/** A check with a detail long enough that keeping every one would fill a PM's context. */
const check = (name: MergeCheck["name"], state: MergeCheck["state"]): MergeCheck => ({
  name,
  state,
  detail: `${name} ${state}: the full output of this check, which a PM never needs`,
  escalate: false,
  at: AT,
});

const CHECKS: MergeCheck["name"][] = [
  "ci",
  "tests",
  "test_results",
  "review",
  "security",
  "ui_evidence",
  "size",
  "protected_paths",
];

function addItem(n: number, stage: FactoryItem["stage"]): FactoryItem {
  return env.factory.data.createItem({
    projectId: env.project.id,
    workKey: `issue:${n}`,
    title: `Work ${n}`,
    summary: `Issue ${n}`,
    source: "issue",
    stage,
    type: n % 2 === 0 ? "feature" : "bug",
    issue: { number: n, url: `https://github.com/acme/app/issues/${n}`, title: `Work ${n}` },
    pr: { number: 100 + n, url: `https://github.com/acme/app/pull/${100 + n}`, state: "open" },
    note: stage === "verifying" ? `Waiting on check ${n}` : null,
    reason: stage === "merged" ? `Merged ${n}` : null,
    checks: CHECKS.map((name) =>
      check(name, n % 3 === 0 && name === "test_results" ? "fail" : "pass"),
    ),
    reviewerProvider: "codex",
    reviewerNote: "The reviewer's full note",
    review: {
      verdict: "approve",
      summary: "Meets the criteria",
      criteria: [],
      vision: { aligned: true },
      tests: { adequate: true },
      security: { concerns: [] },
      lessons: [],
    },
    mergedAt: stage === "merged" ? AT : null,
    finishedAt: stage === "merged" ? AT : null,
  });
}

describe("factory_status's compact payload (§8.4)", () => {
  it("keeps one line per item and only the latest merge-check summary by default", async () => {
    env = createFactoryEnv();
    // 13 items, each with its pull request and eight recorded checks: the call that used to be
    // about 10 KB. Three are in progress, ten merged.
    for (let n = 1; n <= 13; n += 1) addItem(n, n <= 3 ? "verifying" : "merged");
    const status = await env.factory.status(env.project.id);

    const compact = factoryStatusView(status, false);
    const verbose = factoryStatusView(status, true);

    expect(compact.inProgress).toHaveLength(3);
    expect(compact.recent).toHaveLength(10);
    expect(compact.mergeChecks).toHaveLength(13);

    const item = compact.inProgress.find((i) => i.title === "Work 1");
    expect(item).toMatchObject({
      itemId: expect.any(String),
      title: "Work 1",
      type: "bug",
      step: "merge",
      pr: 101,
      note: "Waiting on check 1",
      reason: null,
    });
    const done = compact.recent.find((i) => i.title === "Work 12");
    expect(done).toMatchObject({ step: "done", type: "feature", reason: "Merged 12" });

    const summary = compact.mergeChecks.find((c) => c.title === "Work 3");
    expect(summary).toMatchObject({
      title: "Work 3",
      pr: 103,
      verdict: "approve",
      failing: ["test_results"],
    });
    expect(summary).not.toHaveProperty("checks");
    expect(summary).not.toHaveProperty("reviewerNote");

    const full = verbose.mergeChecks.find((c) => c.title === "Work 3") as FactoryMergeChecks;
    expect(full.checks).toHaveLength(8);
    expect(full.reviewerNote).toBe("The reviewer's full note");

    // The compact form is most of the saving, not a rounding error.
    const compactBytes = JSON.stringify(compact).length;
    const verboseBytes = JSON.stringify(verbose).length;
    expect(compactBytes).toBeLessThan(verboseBytes * 0.6);
  });
});
