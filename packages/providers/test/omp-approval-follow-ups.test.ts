import { homedir } from "node:os";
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
  details: readonly string[] = [],
  choices: readonly string[] = ["Approve", `Approve ${tool} for this session`, "Deny"],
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

const recordAnswers = (
  reader: Reader,
  asked: ItemOf<"approval_request">[],
  decision: "allow_once" | "allow_session" = "allow_once",
) => {
  reader.answer = (item) => {
    if (item.kind === "approval_request") asked.push(item);
    return { kind: "approval", decision };
  };
};

/** OMP's default local stores, which its memory tools write outside the worktree. */
const ompMemories = path.join(homedir(), ".omp", "agent", "memories");

describe("OMP approval follow-ups", () => {
  it("asks when an LSP rename_file moves a file outside the worktree", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    const outside = path.join(path.parse(omp.dir).root, "codeden-outside-rename.ts");
    const { reader } = await open(
      [
        toolCall("lsp1", "lsp", "other", {
          action: "rename_file",
          file,
          new_name: outside,
        }),
        approvalForm("lsp", ["Action: rename_file", `File: ${file}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    recordAnswers(reader, asked);
    await reader.turn("Move it");
    expect(asked.map((item) => item.toolName)).toEqual(["lsp"]);
    expect(asked[0]?.paths, "the destination is part of the ask").toEqual(
      expect.arrayContaining([file, outside]),
    );
  });

  it("asks at Full for a symbol rename, whose rewritten files the form does not list", async () => {
    const file = path.join(omp.dir, "src", "app.ts");
    const { reader } = await open(
      [
        toolCall("lsp1", "lsp", "other", {
          action: "rename",
          file,
          line: 3,
          character: 5,
          new_name: "renamedApi",
        }),
        approvalForm("lsp", ["Action: rename", `File: ${file}`]),
        { stopReason: "end_turn" },
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    recordAnswers(reader, asked);
    await reader.turn("Rename it");
    expect(asked.map((item) => item.toolName)).toEqual(["lsp"]);
  });

  it("judges OMP's memory writes at the memory folder, not as unproven tools", async () => {
    for (const tool of ["learn", "retain", "memory_edit"] as const) {
      const { reader } = await open(
        [
          toolCall(`${tool}1`, tool, "other", {
            ...(tool === "learn" ? { memory: "Use pnpm here" } : {}),
            ...(tool === "retain" ? { items: [{ content: "Use pnpm here" }] } : {}),
            ...(tool === "memory_edit" ? { op: "update", id: "mem-1", content: "Use pnpm" } : {}),
          }),
          approvalForm(tool),
          { stopReason: "end_turn" },
        ],
        { autonomy: "full" },
      );
      reader.answer = () => {
        throw new Error(`Full must not ask for ${tool}`);
      };
      const events = await reader.turn("Remember it");
      const item = completedOf(events, "approval_request").find(
        (entry): entry is ItemOf<"approval_request"> => entry.kind === "approval_request",
      );
      expect(item, tool).toMatchObject({ action: "file_change", decidedBy: "policy" });
      expect(
        item?.paths?.some(
          (file) => file === ompMemories || file.startsWith(`${ompMemories}${path.sep}`),
        ),
        tool,
      ).toBe(true);
    }
  });

  it("does not let a session grant for one browser action cover another", async () => {
    const { reader } = await open(
      [
        [
          toolCall("b1", "browser", "other", { action: "click", x: 10, y: 20 }),
          approvalForm("browser"),
          { update: { sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed" } },
          { stopReason: "end_turn" },
        ],
        [
          toolCall("b2", "browser", "other", { action: "navigate", url: "https://example.com" }),
          approvalForm("browser"),
          { update: { sessionUpdate: "tool_call_update", toolCallId: "b2", status: "completed" } },
          { stopReason: "end_turn" },
        ],
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: asked.length === 1 ? "allow_session" : "allow_once" };
    };
    await reader.turn("Click it");
    await reader.turn("Navigate to the site");
    expect(asked.map((item) => item.toolName)).toEqual(["browser", "browser"]);
  });

  it("does not remember a session grant for a browser form that names no action", async () => {
    const { reader } = await open(
      [
        [approvalForm("browser"), { stopReason: "end_turn" }],
        [approvalForm("browser"), { stopReason: "end_turn" }],
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_session" };
    };
    await reader.turn("Use the browser");
    await reader.turn("Use the browser again");
    expect(asked).toHaveLength(2);
    expect(asked[0]?.options).toEqual(["allow_once", "deny"]);
  });

  it("keeps browser, computer and computer.control session grants separate", async () => {
    const { reader } = await open(
      [
        [
          toolCall("c1", "computer", "other", { action: "capture" }),
          approvalForm("computer"),
          { update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" } },
          { stopReason: "end_turn" },
        ],
        [approvalForm("browser"), { stopReason: "end_turn" }],
        [approvalForm("computer.control"), { stopReason: "end_turn" }],
      ],
      { autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") asked.push(item);
      return { kind: "approval", decision: "allow_session" };
    };
    await reader.turn("Capture it");
    await reader.turn("Use the browser");
    await reader.turn("Control the desktop");
    expect(asked.map((item) => item.toolName)).toEqual(["computer", "browser", "computer.control"]);
  });

  it("refuses browser and computer actions in read-only and plan mode without asking", async () => {
    const tools = ["browser", "computer", "computer.control"] as const;
    for (const [label, options] of [
      ["read-only", { autonomy: "read_only" }],
      ["plan", { planMode: true, autonomy: "full" }],
    ] as const) {
      const { reader } = await open(
        tools.map((tool) => [approvalForm(tool), { stopReason: "end_turn" }]),
        options,
      );
      reader.answer = () => {
        throw new Error(`${label} must not ask`);
      };
      for (const tool of tools) {
        const events = await reader.turn("Use it");
        expect(logged("answer:elicitation/create").at(-1)?.params, `${label} ${tool}`).toEqual({
          action: "accept",
          content: { value: "Deny" },
        });
        expect(completedOf(events, "approval_request"), `${label} ${tool}`).toMatchObject([
          { status: "declined", decision: "deny", decidedBy: "policy" },
        ]);
      }
    }
  });
});
