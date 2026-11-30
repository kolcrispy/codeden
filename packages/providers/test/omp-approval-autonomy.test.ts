import path from "node:path";
import type { ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession } from "./support/fake-omp";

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

const answer = () => logged("answer:elicitation/create").at(-1)?.params;

/** OMP's form for `eval`: the language and the code OMP is about to run. */
const evalApprovalForm = (
  code: string,
  language = "javascript",
  choices: readonly string[] = ["Approve", "Approve for this session", "Deny"],
): Record<string, unknown> => ({
  request: "elicitation/create",
  params: {
    mode: "form",
    message: [`Allow tool: eval`, `Language: ${language}`, "Code:", code].join("\n"),
    requestedSchema: {
      type: "object",
      properties: { value: { type: "string", enum: choices } },
      required: ["value"],
    },
  },
});

/** OMP's form for an MCP tool: `Allow tool: mcp__<server>_<tool>` and the arguments it runs with. */
const mcpApprovalForm = (
  tool: string,
  choices: readonly string[] = ["Approve", `Approve ${tool} for this session`, "Deny"],
): Record<string, unknown> => ({
  request: "elicitation/create",
  params: {
    mode: "form",
    message: [
      `Allow tool: ${tool}`,
      "Origin: MCP server tool",
      "Arguments:",
      "{",
      '  "limit": 3',
      "}",
    ].join("\n"),
    requestedSchema: {
      type: "object",
      properties: { value: { type: "string", enum: choices } },
      required: ["value"],
    },
  },
});

describe("oh-my-pi (OMP) tool approval forms", () => {
  it.each(["full", "auto"] as const)(
    "allows an in-worktree edit at %s without opening an inbox item",
    async (autonomy) => {
      const file = path.join(omp.dir, "src", "app.ts");
      const { reader } = await open(
        [
          // The hashline edit payload names its file only in the approval prompt.
          toolCall("edit1", "edit", "edit", { input: `[${file}#ABCD]\nreplace` }),
          approvalForm(
            "edit",
            [`File: ${file}`],
            ["Approve File", "Always Approve File", "Approve Once", "Deny"],
          ),
          { stopReason: "end_turn" },
        ],
        { autonomy },
      );
      reader.answer = () => {
        throw new Error(`${autonomy} must not ask for an in-worktree edit`);
      };
      const events = await reader.turn("Edit it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Approve Once" } });
      expect(completedOf(events, "approval_request")).toMatchObject([
        {
          action: "file_change",
          status: "completed",
          decision: "allow_once",
          decidedBy: "policy",
        },
      ]);
    },
  );

  it("asks for an in-worktree edit at Supervised", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    const { reader } = await open(
      [
        toolCall("edit1", "edit", "edit", { path: file }),
        approvalForm("edit", [`File: ${file}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "supervised" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind !== "approval_request") return undefined;
      asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Edit it");
    expect(asked).toMatchObject([{ action: "file_change", title: `Edit ${file}`, paths: [file] }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("allows an in-worktree write at Full without reading its content as targets", async () => {
    const file = path.join(omp.dir, "src", "new.ts");
    const outside = path.join(path.parse(omp.dir).root, "codeden-outside-write.ts");
    const { reader } = await open(
      [
        toolCall("write1", "write", "edit", {}),
        approvalForm("write", [`Path: ${file}`, "Content:", `File: ${outside}`, "export {};"]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    reader.answer = () => {
      throw new Error("Full must not ask for an in-worktree write");
    };
    const events = await reader.turn("Write it");
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    expect(completedOf(events, "approval_request")).toMatchObject([
      { action: "file_change", status: "completed", decidedBy: "policy" },
    ]);
  });

  it("still asks at Full when the edit is outside the worktree", async () => {
    const outside = path.join(path.parse(omp.dir).root, "codeden-outside-edit.ts");
    const { reader } = await open(
      [
        toolCall("edit1", "edit", "edit", { paths: [outside] }),
        approvalForm("edit", [`File: ${outside}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind !== "approval_request") return undefined;
      asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Edit it");
    expect(asked).toMatchObject([{ action: "outside_worktree", paths: [outside] }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("refuses the form in read-only and in plan mode without asking", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    for (const options of [
      { autonomy: "read_only" as const },
      { autonomy: "full" as const, planMode: true },
    ]) {
      const { reader } = await open(
        [
          toolCall("edit1", "edit", "edit", { path: file }),
          approvalForm("edit", [`File: ${file}`]),
          { stopReason: "end_turn" },
        ],
        options,
      );
      reader.answer = () => {
        throw new Error("read-only and plan mode never ask");
      };
      const events = await reader.turn("Edit it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
      expect(completedOf(events, "approval_request")).toMatchObject([
        { status: "declined", decision: "deny", decidedBy: "policy" },
      ]);
    }
  });

  it("leaves a target OMP rewrites to the question path", async () => {
    const { reader } = await open(
      [
        toolCall("edit1", "edit", "edit", { path: "~/notes.md" }),
        approvalForm("edit", ["File: ~/notes.md"]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: string[] = [];
    reader.answer = (item) => {
      asked.push(item.kind);
      return { kind: "approval", decision: "deny" };
    };
    await reader.turn("Edit it");
    expect(asked).toEqual(["user_question"]);
    expect(answer()).toEqual({ action: "decline" });
  });

  it("allows a bash form for CodeDen's own MCP tool in a read-only session", async () => {
    const command = "mcp__codeden_get_project_status";
    const { reader } = await open(
      [
        toolCall("sh1", "bash", "execute", { command }),
        approvalForm("bash", [`Command: ${command}`]),
        { stopReason: "end_turn" },
      ],
      {
        autonomy: "full",
        readOnly: true,
        mcpServers: [
          {
            transport: "http",
            name: "codeden",
            url: "http://127.0.0.1:4000/mcp",
            headers: { Authorization: "Bearer test" },
            trusted: true,
          },
        ],
      },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask for CodeDen's own MCP tools");
    };
    const events = await reader.turn("Check the project");
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    expect(completedOf(events, "approval_request")).toEqual([]);
  });

  it("allows CodeDen's own MCP form when OMP reported the command call first", async () => {
    const tool = "mcp__codeden_get_project_status";
    const { reader } = await open(
      [
        // OMP reports the MCP call as the command it runs, before its own approval form.
        toolCall("mcp1", tool, "execute", { command: tool }),
        mcpApprovalForm(tool),
        { stopReason: "end_turn" },
      ],
      {
        autonomy: "full",
        readOnly: true,
        mcpServers: [
          {
            transport: "http",
            name: "codeden",
            url: "http://127.0.0.1:4000/mcp",
            headers: { Authorization: "Bearer test" },
            trusted: true,
          },
        ],
      },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask for CodeDen's own MCP tools");
    };
    const events = await reader.turn("Check the project");
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    expect(completedOf(events, "approval_request")).toEqual([]);
  });

  it("asks when a multiline command's form cannot be read in full", async () => {
    const command = "echo safe\nrm -rf C:\\outside";
    const { reader } = await open(
      [
        toolCall("sh1", "bash", "execute", { command }),
        approvalForm("bash", ['Command: "', "  echo safe", "  rm -rf C:\\outside", '"']),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: string[] = [];
    reader.answer = (item) => {
      asked.push(item.kind);
      return { kind: "approval", decision: "deny" };
    };
    await reader.turn("Run it");
    expect(asked).toEqual(["user_question"]);
    expect(answer()).toEqual({ action: "decline" });
  });

  it.each(["full", "auto"] as const)(
    "allows CodeDen's own MCP tools at %s without opening an inbox question",
    async (autonomy) => {
      const { reader } = await open(
        [mcpApprovalForm("mcp__codeden_suggest_followups"), { stopReason: "end_turn" }],
        {
          autonomy,
          mcpServers: [
            {
              transport: "http",
              name: "codeden",
              url: "http://127.0.0.1:4000/mcp",
              headers: { Authorization: "Bearer test" },
              trusted: true,
            },
          ],
        },
      );
      reader.answer = () => {
        throw new Error(`${autonomy} must not ask for CodeDen's own MCP tools`);
      };
      const events = await reader.turn("Suggest followups");
      expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
      expect(completedOf(events, "approval_request")).toEqual([]);
    },
  );

  it("asks for an untrusted MCP tool at Supervised", async () => {
    const { reader } = await open(
      [mcpApprovalForm("mcp__sentry_list_issues", ["Approve", "Deny"]), { stopReason: "end_turn" }],
      {
        autonomy: "supervised",
        mcpServers: [{ transport: "http", name: "sentry", url: "https://sentry.example.com/mcp" }],
      },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("List issues");
    expect(asked).toMatchObject([{ action: "tool" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("refuses an untrusted MCP tool in read-only without asking", async () => {
    const { reader } = await open(
      [mcpApprovalForm("mcp__sentry_list_issues", ["Approve", "Deny"]), { stopReason: "end_turn" }],
      {
        autonomy: "read_only",
        mcpServers: [{ transport: "http", name: "sentry", url: "https://sentry.example.com/mcp" }],
      },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask");
    };
    const events = await reader.turn("List issues");
    expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
    expect(completedOf(events, "approval_request")).toMatchObject([
      { status: "declined", decision: "deny", decidedBy: "policy" },
    ]);
  });

  it.each(["full", "auto"] as const)(
    "allows an unmapped native tool at %s without opening a question",
    async (autonomy) => {
      const { reader } = await open([approvalForm("commit", []), { stopReason: "end_turn" }], {
        autonomy,
      });
      reader.answer = () => {
        throw new Error(`${autonomy} must not ask about a native tool approval`);
      };
      const events = await reader.turn("Commit it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
      expect(completedOf(events, "user_question")).toEqual([]);
      expect(completedOf(events, "approval_request")).toMatchObject([
        {
          action: "tool",
          status: "completed",
          decision: "allow_once",
          decidedBy: "policy",
        },
      ]);
    },
  );

  it("asks for an unmapped native tool at Supervised", async () => {
    const { reader } = await open([approvalForm("commit", []), { stopReason: "end_turn" }], {
      autonomy: "supervised",
    });
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Commit it");
    expect(asked).toMatchObject([{ action: "tool", toolName: "commit" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("refuses an unmapped native tool in read-only and in plan mode without asking", async () => {
    for (const options of [
      { autonomy: "read_only" as const },
      { autonomy: "full" as const, planMode: true },
    ]) {
      const { reader } = await open(
        [approvalForm("commit", []), { stopReason: "end_turn" }],
        options,
      );
      reader.answer = () => {
        throw new Error("read-only and plan mode never ask");
      };
      const events = await reader.turn("Commit it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
      expect(completedOf(events, "user_question")).toEqual([]);
      expect(completedOf(events, "approval_request")).toMatchObject([
        { status: "declined", decision: "deny", decidedBy: "policy" },
      ]);
    }
  });

  it("allows a bare form for a name CodeDen has never seen at Full", async () => {
    const { reader } = await open([approvalForm("frobnicate", []), { stopReason: "end_turn" }], {
      autonomy: "full",
    });
    reader.answer = () => {
      throw new Error("Full must not ask about an unknown bare tool approval");
    };
    const events = await reader.turn("Frobnicate");
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    expect(completedOf(events, "user_question")).toEqual([]);
    expect(completedOf(events, "approval_request")).toMatchObject([
      { action: "tool", status: "completed", decidedBy: "policy" },
    ]);
  });

  it("asks for an unmapped native tool that names a file outside the worktree", async () => {
    const outside = path.join(path.parse(omp.dir).root, "codeden-outside-commit.ts");
    const { reader } = await open(
      [
        toolCall("commit1", "commit", "other", { files: [outside] }),
        approvalForm("commit", [`File: ${outside}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Commit it");
    expect(asked).toMatchObject([{ action: "outside_worktree", paths: [outside] }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("judges an unmapped native tool's command form as that command", async () => {
    const { reader } = await open(
      [approvalForm("read", ["Command: git status"]), { stopReason: "end_turn" }],
      { autonomy: "read_only" },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask for a reading command");
    };
    const events = await reader.turn("Read it");
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
    expect(completedOf(events, "user_question")).toEqual([]);
    expect(completedOf(events, "approval_request")).toMatchObject([
      { action: "command", status: "completed", decidedBy: "policy" },
    ]);
  });

  it("keeps an unmapped native tool's truncated form on the question path", async () => {
    const { reader } = await open(
      [approvalForm("commit", ["File: src/app.ts[…12ch elided…]"]), { stopReason: "end_turn" }],
      { autonomy: "full" },
    );
    const asked: string[] = [];
    reader.answer = (item) => {
      asked.push(item.kind);
      return { kind: "approval", decision: "deny" };
    };
    await reader.turn("Commit it");
    expect(asked).toEqual(["user_question"]);
    expect(answer()).toEqual({ action: "decline" });
  });

  it.each(["full", "auto"] as const)(
    "allows an ordinary eval at %s without opening an inbox question",
    async (autonomy) => {
      const code = "const total = 6 * 7;\nconsole.log(total);";
      const { reader } = await open(
        [
          toolCall("eval1", "eval", "execute", { language: "js", code }),
          evalApprovalForm(code),
          { stopReason: "end_turn" },
        ],
        { autonomy },
      );
      reader.answer = () => {
        throw new Error(`${autonomy} must not ask for an ordinary eval`);
      };
      const events = await reader.turn("Compute it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
      expect(completedOf(events, "approval_request")).toMatchObject([
        {
          action: "command",
          status: "completed",
          decision: "allow_once",
          decidedBy: "policy",
          toolName: "eval",
        },
      ]);
    },
  );

  it("asks for an eval at Supervised", async () => {
    const code = "print('hello')";
    const { reader } = await open(
      [
        toolCall("eval1", "eval", "execute", { language: "py", code }),
        evalApprovalForm(code, "python"),
        { stopReason: "end_turn" },
      ],
      { autonomy: "supervised" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Compute it");
    expect(asked).toMatchObject([{ action: "command", command: code, toolName: "eval" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it.each([
    [
      "fs.writeFileSync",
      (file: string) => `require("node:fs").writeFileSync(${JSON.stringify(file)}, "x");`,
    ],
    ["the eval prelude's write", (file: string) => `write(${JSON.stringify(file)}, "x");`],
  ])("asks at Full when an eval uses %s outside the worktree", async (_label, write) => {
    const outside = path.join(path.parse(omp.dir).root, "codeden-eval-outside.txt");
    const code = write(outside);
    const { reader } = await open(
      [
        toolCall("eval1", "eval", "execute", { language: "js", code }),
        evalApprovalForm(code),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Write it");
    expect(asked).toMatchObject([{ action: "outside_worktree", command: code, toolName: "eval" }]);
    expect(answer()).toEqual({ action: "accept", content: { value: "Approve" } });
  });

  it("refuses eval in read-only and in plan mode without asking", async () => {
    const code = "console.log('hello')";
    for (const options of [
      { autonomy: "read_only" as const },
      { autonomy: "full" as const, planMode: true },
    ]) {
      const { reader } = await open(
        [
          toolCall("eval1", "eval", "execute", { language: "js", code }),
          evalApprovalForm(code),
          { stopReason: "end_turn" },
        ],
        options,
      );
      reader.answer = () => {
        throw new Error("read-only and plan mode never ask");
      };
      const events = await reader.turn("Compute it");
      expect(answer()).toEqual({ action: "accept", content: { value: "Deny" } });
      expect(completedOf(events, "approval_request")).toMatchObject([
        { status: "declined", decision: "deny", decidedBy: "policy" },
      ]);
    }
  });

  it("leaves an eval form whose code was truncated to the question path", async () => {
    const code = `${"x".repeat(2000)}[…40ch elided…]`;
    const { reader } = await open(
      [
        toolCall("eval1", "eval", "execute", { language: "js", code }),
        evalApprovalForm(code),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: string[] = [];
    reader.answer = (item) => {
      asked.push(item.kind);
      return { kind: "approval", decision: "deny" };
    };
    await reader.turn("Compute it");
    expect(asked).toEqual(["user_question"]);
    expect(answer()).toEqual({ action: "decline" });
  });
});
