import path from "node:path";
import type { ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession, type Reader } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open, logged } = omp;

const toolCall = (toolCallId: string, name: string, kind: string, rawInput: unknown) => ({
  update: {
    sessionUpdate: "tool_call",
    toolCallId,
    name,
    kind,
    status: "in_progress",
    rawInput,
  },
});

const approvalForm = (
  tool: string,
  details: readonly string[],
  choices: readonly string[] = ["Approve", "Deny"],
): Record<string, unknown> => ({
  request: "elicitation/create",
  params: {
    mode: "form",
    message: [`Allow tool: ${tool}`, ...details].join("\n"),
    requestedSchema: {
      type: "object",
      properties: { value: { type: "string", enum: choices } },
      required: ["value"],
    },
  },
});

/** OMP's form for a session grant: the grant must never be chosen, only the once option. */
const sessionChoices = (tool: string): string[] => [
  "Approve",
  `Approve ${tool} for this session`,
  "Deny",
];

const answer = () => logged("answer:elicitation/create").at(-1)?.params;

const recordAllowOnce = (reader: Reader, asked: ItemOf<"approval_request">[]) => {
  reader.answer = (item) => {
    if (item.kind === "approval_request") asked.push(item);
    return { kind: "approval", decision: "allow_once" };
  };
};

const memoryTools = [
  "task",
  "learn",
  "retain",
  "memory_edit",
  "todo",
  "context_notes",
  "new_context",
  "goal",
] as const;

describe("oh-my-pi (OMP) tool approval forms for the remaining tools", () => {
  it("routes delegation and memory/session writes through the policy at Full and Auto", async () => {
    for (const autonomy of ["full", "auto"] as const) {
      const scripts = memoryTools.map((tool) => [
        approvalForm(
          tool,
          tool === "task" ? ["Agent: explore", "Task:", "Command: read the parser"] : [],
          sessionChoices(tool),
        ),
        { stopReason: "end_turn" },
      ]);
      const { reader } = await open(scripts, { autonomy });
      reader.answer = () => {
        throw new Error(`${autonomy} must not ask`);
      };
      for (const tool of memoryTools) {
        const events = await reader.turn("Do it");
        expect(answer(), tool).toEqual({ action: "accept", content: { value: "Approve" } });
        expect(completedOf(events, "approval_request"), tool).toMatchObject([
          { status: "completed", decision: "allow_once", decidedBy: "policy" },
        ]);
      }
    }
  }, 30_000);

  it("asks for delegation and memory/session writes at Supervised", async () => {
    const tools = ["task", "retain", "goal"] as const;
    const { reader } = await open(
      tools.map((tool) => [
        approvalForm(tool, [], sessionChoices(tool)),
        { stopReason: "end_turn" },
      ]),
      { autonomy: "supervised" },
    );
    for (const tool of tools) {
      const asked: ItemOf<"approval_request">[] = [];
      recordAllowOnce(reader, asked);
      await reader.turn("Do it");
      expect(asked, tool).toMatchObject([
        tool === "retain"
          ? { action: "file_change", toolName: tool }
          : { action: "other", toolName: tool },
      ]);
      expect(answer(), tool).toEqual({ action: "accept", content: { value: "Approve" } });
    }
  });

  it("refuses task delegation in read-only without asking", async () => {
    const { reader } = await open(
      [approvalForm("task", [], sessionChoices("task")), { stopReason: "end_turn" }],
      { autonomy: "read_only" },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask");
    };
    const events = await reader.turn("Delegate it");
    expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
    expect(completedOf(events, "approval_request")).toMatchObject([
      { status: "declined", decision: "deny", decidedBy: "policy" },
    ]);
  });

  it("allows an in-worktree AST edit at Full and Auto without asking", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    for (const autonomy of ["full", "auto"] as const) {
      const { reader } = await open(
        [
          toolCall("ast1", "ast_edit", "other", {
            ops: [{ pat: "oldApi($$$ARGS)", out: "newApi($$$ARGS)" }],
            paths: [file],
          }),
          approvalForm(
            "ast_edit",
            ["Pattern: oldApi($$$ARGS)", "Replacement: newApi($$$ARGS)", `Paths: ${file}`],
            sessionChoices("ast_edit"),
          ),
          { stopReason: "end_turn" },
        ],
        { autonomy },
      );
      reader.answer = () => {
        throw new Error(`${autonomy} must not ask for an in-worktree AST edit`);
      };
      const events = await reader.turn("Rename it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
      expect(completedOf(events, "approval_request")).toMatchObject([
        { action: "file_change", status: "completed", decidedBy: "policy" },
      ]);
    }
  });

  it("asks for an AST edit at Supervised", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    const { reader } = await open(
      [
        toolCall("ast1", "ast_edit", "other", { paths: [file] }),
        approvalForm("ast_edit", ["Pattern: old", "Replacement: new", `Paths: ${file}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "supervised" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    recordAllowOnce(reader, asked);
    await reader.turn("Rename it");
    expect(asked).toMatchObject([{ action: "file_change", paths: [file], toolName: "ast_edit" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("still asks at Full when an AST edit is outside the worktree", async () => {
    const outside = path.join(path.parse(omp.dir).root, "codeden-outside-ast.ts");
    const { reader } = await open(
      [
        toolCall("ast1", "ast_edit", "other", { paths: [outside] }),
        approvalForm("ast_edit", ["Pattern: old", "Replacement: new", `Paths: ${outside}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    recordAllowOnce(reader, asked);
    await reader.turn("Rename it");
    expect(asked).toMatchObject([{ action: "outside_worktree", paths: [outside] }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("leaves an AST edit with a shortened path list to the question path", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    const { reader } = await open(
      [
        toolCall("ast1", "ast_edit", "other", { paths: [file] }),
        approvalForm("ast_edit", [`Paths: ${file}, […12ch elided…]`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: string[] = [];
    reader.answer = (item) => {
      asked.push(item.kind);
      return { kind: "approval", decision: "deny" };
    };
    await reader.turn("Rename it");
    expect(asked).toEqual(["user_question"]);
    expect(answer()).toEqual({ action: "decline" });
  });

  it("asks at Full and Auto for an LSP rename, whose rewritten files the form doesn't list", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    for (const autonomy of ["full", "auto"] as const) {
      const { reader } = await open(
        [
          toolCall("lsp1", "lsp", "other", { action: "rename", file }),
          approvalForm("lsp", ["Action: rename", `File: ${file}`], sessionChoices("lsp")),
          { stopReason: "end_turn" },
        ],
        { autonomy },
      );
      const asked: ItemOf<"approval_request">[] = [];
      recordAllowOnce(reader, asked);
      await reader.turn("Rename it");
      expect(asked, autonomy).toMatchObject([
        {
          action: "other",
          toolName: "lsp",
          reason: expect.stringMatching(/rewrite files/),
        },
      ]);
      expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    }
  });

  it("asks for an LSP rename at Supervised", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    const { reader } = await open(
      [
        toolCall("lsp1", "lsp", "other", { action: "rename", file }),
        approvalForm("lsp", ["Action: rename", `File: ${file}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "supervised" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    recordAllowOnce(reader, asked);
    await reader.turn("Rename it");
    expect(asked).toMatchObject([{ action: "other", paths: [file], toolName: "lsp" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("asks at Full when a managed skill's target is unknown", async () => {
    const { reader } = await open(
      [
        toolCall("skill1", "manage_skill", "other", {
          action: "create",
          name: "release-notes",
          description: "Write release notes",
          body: "# Notes",
        }),
        approvalForm("manage_skill", [], sessionChoices("manage_skill")),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    recordAllowOnce(reader, asked);
    await reader.turn("Create it");
    expect(asked).toMatchObject([{ action: "file_change", toolName: "manage_skill" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("refuses a managed skill write in read-only without asking", async () => {
    const { reader } = await open(
      [
        toolCall("skill1", "manage_skill", "other", {
          action: "create",
          name: "release-notes",
          description: "Write release notes",
          body: "# Notes",
        }),
        approvalForm("manage_skill", [], sessionChoices("manage_skill")),
        { stopReason: "end_turn" },
      ],
      { autonomy: "read_only" },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask");
    };
    const events = await reader.turn("Create it");
    expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
    expect(completedOf(events, "approval_request")).toMatchObject([
      { status: "declined", decision: "deny", decidedBy: "policy" },
    ]);
  });

  it("asks for desktop and browser control at Full and Auto", async () => {
    const tools = ["computer", "browser", "computer.control"] as const;
    for (const autonomy of ["full", "auto"] as const) {
      const { reader } = await open(
        tools.map((tool) => [
          approvalForm(tool, [], sessionChoices(tool)),
          { stopReason: "end_turn" },
        ]),
        { autonomy },
      );
      for (const tool of tools) {
        const asked: ItemOf<"approval_request">[] = [];
        recordAllowOnce(reader, asked);
        await reader.turn("Use it");
        expect(asked, tool).toMatchObject([
          { action: "other", toolName: tool, reason: expect.stringMatching(/can't verify/) },
        ]);
        expect(answer(), tool).toEqual({ action: "accept", content: { value: "Approve" } });
      }
    }
  });

  it("asks again for desktop control when the form names no action", async () => {
    const { reader } = await open(
      [
        [approvalForm("computer", [], sessionChoices("computer")), { stopReason: "end_turn" }],
        [approvalForm("computer", [], sessionChoices("computer")), { stopReason: "end_turn" }],
      ],
      { autonomy: "full" },
    );
    let asked = 0;
    reader.answer = () => {
      asked += 1;
      return { kind: "approval", decision: "allow_session" };
    };
    await reader.turn("Use it");
    await reader.turn("Use it again");
    expect(asked).toBe(2);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("refuses desktop control in read-only without asking", async () => {
    const { reader } = await open(
      [approvalForm("computer", [], sessionChoices("computer")), { stopReason: "end_turn" }],
      { autonomy: "read_only" },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask");
    };
    const events = await reader.turn("Use it");
    expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
    expect(completedOf(events, "approval_request")).toMatchObject([
      { status: "declined", decision: "deny", decidedBy: "policy" },
    ]);
  });

  it("judges an unknown tool's file form as an edit instead of a question", async () => {
    const { reader } = await open(
      [
        approvalForm("resolve", ["File: src/conflict.ts"], ["Approve", "Deny"]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    reader.answer = () => {
      throw new Error("Full must not ask for an in-worktree file");
    };
    const events = await reader.turn("Resolve it");
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    expect(completedOf(events, "user_question")).toEqual([]);
    expect(completedOf(events, "approval_request")).toMatchObject([
      { action: "file_change", status: "completed", decidedBy: "policy" },
    ]);
  });
});
