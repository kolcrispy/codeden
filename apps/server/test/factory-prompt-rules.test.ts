import type { FactoryItem, MergeCheck } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { builderPrompt, fixPrompt } from "../src/services/factory/prompts";

/**
 * #26: a builder under load must run the focused suite, not the full one another session is
 * competing with, and say so around a command that takes minutes. Otherwise the PM sees a
 * silent stall for hours and has to steer or kill the work.
 */

const base = {
  id: "i1",
  source: "issue",
  title: "Scope conflict ignores changes/",
  summary: "Two request sessions conflict over the changelog folder.",
  acceptanceCriteria: ["The overlap is ignored", "pnpm test passes"],
  issue: null,
  rebuiltFrom: null,
  specApproval: null,
};
const item = (over: Record<string, unknown>): FactoryItem =>
  ({ ...base, ...over }) as unknown as FactoryItem;
const investigation = (kind: "reproduction" | "analysis") => ({
  kind,
  outcome: kind === "reproduction" ? "reproduced" : "implement",
  summary: "Found it",
  details: kind === "analysis" ? "Ignore only changes/" : "The failing test is below",
  testPath: kind === "reproduction" ? "test/conflicts.test.ts" : null,
  at: new Date().toISOString(),
});

const STEPS: Array<[string, Record<string, unknown>]> = [
  ["reproduce", { type: "bug", investigation: null }],
  ["fix", { type: "bug", investigation: investigation("reproduction") }],
  ["analyze", { type: "feature", investigation: null }],
  ["implement", { type: "feature", investigation: investigation("analysis") }],
  ["docs", { type: "docs", investigation: null }],
];

const failedCheck: MergeCheck = {
  name: "tests",
  state: "fail",
  detail: "1 test failed",
  escalate: false,
  at: new Date().toISOString(),
};

describe("builder test and progress rules (#26)", () => {
  it.each(STEPS)("tells the %s step to focus tests and report slow commands", (_name, over) => {
    const text = builderPrompt(item(over), "The vision");
    expect(text).toMatch(/focused tests/i);
    expect(text).toMatch(/`pnpm test`/);
    expect(text).toMatch(/CI/);
    expect(text).toMatch(/report_progress/);
    expect(text).toMatch(/five minutes/);
  });

  it("carries the same rules into a revise round", () => {
    const text = fixPrompt(item({ type: "bug", investigation: investigation("reproduction") }), [
      failedCheck,
    ]);
    expect(text).toMatch(/focused tests/i);
  });
});
