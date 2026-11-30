import { FactoryLimits } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import {
  CLASSIFY_SYSTEM,
  classifyIssue,
  heuristicType,
  parseClassification,
  typeFromLabels,
} from "../src/services/factory/classify";
import {
  hasWriteAccess,
  isTrustedAuthor,
  mayAutoMerge,
  trustedLogins,
} from "../src/services/factory/trust";
import { authorAssociation } from "../src/services/github/graphql";

describe("trusted authors (§10.1)", () => {
  const limits = FactoryLimits.parse({ trustedAuthors: ["Alice", "@bob"] });

  it("trusts the listed logins and the GitHub account, case-insensitively, and nobody else", () => {
    const trusted = trustedLogins(limits, "Owner");
    expect(isTrustedAuthor("alice", trusted)).toBe(true);
    expect(isTrustedAuthor("BOB", trusted)).toBe(true);
    expect(isTrustedAuthor("owner", trusted)).toBe(true);
    expect(isTrustedAuthor("mallory", trusted)).toBe(false);
    expect(isTrustedAuthor(null, trusted)).toBe(false);
    expect(isTrustedAuthor("owner", trustedLogins(limits, null))).toBe(false);
  });

  it("counts owners, organization members and collaborators as having write access", () => {
    for (const a of ["owner", "member", "collaborator"] as const) {
      expect(hasWriteAccess(a)).toBe(true);
    }
    for (const a of ["contributor", "first_time_contributor", "none", null, undefined] as const) {
      expect(hasWriteAccess(a)).toBe(false);
    }
    // GitHub sends upper-case values; unknown ones count as `none`.
    expect(hasWriteAccess(authorAssociation("COLLABORATOR"))).toBe(true);
    expect(hasWriteAccess(authorAssociation("SOMETHING_NEW"))).toBe(false);
  });

  it("rejects things that are not GitHub logins", () => {
    expect(FactoryLimits.safeParse({ trustedAuthors: ["not a login"] }).success).toBe(false);
    expect(FactoryLimits.safeParse({ trustedAuthors: ["renovate[bot]"] }).success).toBe(true);
  });

  it("auto-merges only trusted work, and only with auto-merge on", () => {
    expect(mayAutoMerge({ trust: "trusted" }, { autoMerge: true })).toBe(true);
    expect(mayAutoMerge({ trust: "admitted" }, { autoMerge: true })).toBe(false);
    expect(mayAutoMerge({ trust: "untrusted" }, { autoMerge: true })).toBe(false);
    expect(mayAutoMerge({ trust: "trusted" }, { autoMerge: false })).toBe(false);
    expect(FactoryLimits.parse({}).autoMerge).toBe(false);
  });
});

describe("Identify type (§10.1)", () => {
  it("reads one type from labels and ignores conflicting ones", () => {
    expect(typeFromLabels(["bug"])).toBe("bug");
    expect(typeFromLabels(["Type: Enhancement", "good first issue"])).toBe("feature");
    expect(typeFromLabels(["documentation"])).toBe("docs");
    expect(typeFromLabels(["factory:docs"])).toBe("docs");
    expect(typeFromLabels(["bug", "enhancement"])).toBeNull();
    expect(typeFromLabels(["debug-mode"])).toBeNull();
  });

  it("falls back to keywords", () => {
    expect(heuristicType("Fix typo in README", "").type).toBe("docs");
    expect(heuristicType("App crashes on save", "").type).toBe("bug");
    expect(heuristicType("Add CSV export", "It would be nice").type).toBe("feature");
  });

  it("parses the model's answer and refuses anything else", () => {
    expect(
      parseClassification('Sure: {"type":"bug","confidence":"high","rationale":"It throws"}'),
    ).toEqual({ type: "bug", confidence: "high", rationale: "It throws" });
    expect(parseClassification('{"type":"feature"}')?.confidence).toBe("medium");
    expect(parseClassification('{"type":"delete-repo"}')).toBeNull();
    expect(parseClassification("bug")).toBeNull();
    expect(parseClassification(null)).toBeNull();
  });

  it("uses a label first, then the model, then keywords", async () => {
    const now = new Date();
    const model = async () => '{"type":"docs","confidence":"medium","rationale":"Only docs"}';
    const labelled = await classifyIssue({ title: "x", body: "", labels: ["bug"] }, model, now);
    expect(labelled).toMatchObject({ type: "bug", by: "label" });
    const modelled = await classifyIssue({ title: "x", body: "", labels: [] }, model, now);
    expect(modelled).toMatchObject({ type: "docs", by: "model" });
    const guessed = await classifyIssue(
      { title: "Crash on start", body: "", labels: [] },
      async () => null,
      now,
    );
    expect(guessed).toMatchObject({ type: "bug", by: "heuristic", confidence: "low" });
  });
});

/**
 * #25: a code issue must not become docs because its body mentions the changelog or the docs.
 * Code paths, test commands and code symbols settle the type; only a change that names none of
 * them is documentation.
 */
const CODE_ISSUES: Array<{ name: string; title: string; body: string }> = [
  {
    name: "#15",
    title: "Scope conflict must ignore the shared changes/ folder",
    body: [
      "## Problem",
      "Two independent `request:` sessions conflicted because both scopes listed `changes`, the shared changelog folder. `findConflicts` treats overlapping paths as a conflict, so the PM had to force one start. Every user-facing change touches `changes/`, so this will recur.",
      "",
      "## Expected",
      "- Scope conflict ignores the shared `changes/` folder. The same work key and real code overlap still conflict.",
      "",
      "## Acceptance",
      "- Unit test: two `request:` sessions whose only overlap is `changes/` do not conflict; overlapping `src/...` paths still do.",
      "- `pnpm typecheck`, `pnpm lint` and `pnpm test` pass.",
      "",
      "## Scope",
      "`apps/server/src/services/sessions/conflicts.ts` and its tests.",
    ].join("\n"),
  },
  {
    name: "#18",
    title: "OMP fallback model with thinking level max shows High",
    body: [
      "## Problem",
      "OMP is set to a fallback model with thinking level `max`, but CodeDen's composer shows `High` for the fallback model. OMP sends `session/update` with `config_option_update`; its `thought_level` config option `currentValue` is `max`. `AcpSession.onConfigOptions` only handles `mode` and the `model` option (PR #9); it ignores `thought_level`. `SessionUpdatedEvent` has no `effort` field, so the projection and composer keep `session.effort` from the primary selection.",
      "",
      "## Expected",
      "- When the agent reports a different `thought_level` currentValue, CodeDen emits a session update that changes the displayed effort, like the model fallback.",
      "- CodeDen's own effort change still emits once, with a `reportedEffort` tracked separately from `this.effort`/`settingEffort`.",
      "- Map the six CodeDen levels (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`). For `auto`/`off`, define the behavior explicitly and document it. Do not show `High` while the provider runs `max`.",
      "",
      "## Acceptance",
      "- Contract: `SessionUpdatedEvent` gains `effort`, with a round-trip test.",
      '- ACP: fake OMP sends `config_option_update` with `thought_level: max` after a fallback; the test asserts `session.updated { effort: "max" }`.',
      "- `pnpm typecheck`, `pnpm lint` and `pnpm test` pass.",
      "",
      "## Scope",
      "`packages/contracts/src/agent-events.ts`, `apps/server/src/events/reducer/agent.ts`, `packages/providers/src/acp/session.ts`, fake OMP tests, changelog fragment.",
    ].join("\n"),
  },
  {
    name: "#20",
    title: "OMP still asks for MCP tool approval at Permissions Full",
    body: [
      "## Problem",
      "At Permissions Full, an OMP factory session still asked:",
      "",
      "```",
      "Allow tool: mcp__codeden_suggest_followups",
      "```",
      "",
      "PR #11 maps OMP's `Allow tool` form only for tool names in `APPROVAL_KINDS`: `bash`, `shell`, `exec`, `edit`, `write`, `delete`, `move`. MCP tool approvals are not in that map, so `toolApproval` returns undefined and the form falls back to a `user_question`, bypassing `AcpPolicy`.",
      "",
      "## Acceptance",
      "- Fake OMP sends `Allow tool: mcp__codeden_suggest_followups` under Full: no inbox question, tool allowed.",
      "- `pnpm typecheck`, `pnpm lint` and `pnpm test` pass.",
      "",
      "## Scope",
      "`packages/providers/src/omp/approval-form.ts`, `packages/providers/src/acp/policy.ts`, fake OMP tests, changelog fragment.",
    ].join("\n"),
  },
];

const DOCS_ONLY = {
  title: "Fix a typo in the README install steps",
  body: [
    "The install section of the `README` says `npn install`; it should say `pnpm install`.",
    "",
    "## Acceptance",
    "- The `README` reads correctly and the `docs/` guides still match it.",
    "",
    "## Scope",
    "`README.md`.",
  ].join("\n"),
};

describe("code evidence beats a stray docs word (#25)", () => {
  const now = new Date("2026-01-15T09:00:00.000Z");
  const docsAnswer = async () =>
    '{"type":"docs","confidence":"high","rationale":"It mentions the changelog"}';

  it.each(CODE_ISSUES)(
    "$name is a bug or a feature, by keywords and by the model",
    async (issue) => {
      expect(["bug", "feature"]).toContain(heuristicType(issue.title, issue.body).type);
      const classified = await classifyIssue(
        { title: issue.title, body: issue.body, labels: [] },
        docsAnswer,
        now,
      );
      expect(["bug", "feature"]).toContain(classified.type);
    },
  );

  it("keeps a documentation-only change as docs", async () => {
    expect(heuristicType(DOCS_ONLY.title, DOCS_ONLY.body).type).toBe("docs");
    const classified = await classifyIssue({ ...DOCS_ONLY, labels: [] }, docsAnswer, now);
    expect(classified).toMatchObject({ type: "docs", by: "model" });
  });

  it("tells the model that code evidence settles the type", () => {
    expect(CLASSIFY_SYSTEM).toMatch(/code path/i);
    expect(CLASSIFY_SYSTEM).toMatch(/test command/i);
    expect(CLASSIFY_SYSTEM).toMatch(/code symbol/i);
  });
});
