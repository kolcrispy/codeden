import { readFileSync } from "node:fs";
import type { ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { OmpAdapter } from "../src/omp/adapter";
import { validateEventStream } from "../src/replay/validate";
import { completedOf, fakeOmp, fakeOmpSession, isTurnEnd } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open, logged } = omp;

const permission = (toolCall: Record<string, unknown>) => ({
  request: "session/request_permission",
  params: {
    toolCall,
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      { optionId: "reject_always", name: "Always reject", kind: "reject_always" },
    ],
  },
});

const args = (): string[] => {
  const last = logged("args").at(-1);
  return (last?.params.args as string[] | undefined) ?? [];
};
const answers = () =>
  logged("answer:session/request_permission").map((m) => m.params.outcome as unknown);

/** CodeDen's own MCP server, whose tools run without asking. */
const codedenServer = {
  transport: "http" as const,
  name: "codeden",
  url: "http://127.0.0.1:4000/mcp",
  headers: { Authorization: "Bearer test" },
  trusted: true,
};

describe("oh-my-pi (OMP) session over ACP", () => {
  it("opens in the worktree, passes MCP servers, streams text/thinking/tool items and usage", async () => {
    const { session, reader } = await open(
      [
        {
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking about it." },
          },
        },
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Let me check." },
          },
        },
        permission({
          toolCallId: "sh1",
          kind: "execute",
          title: "git status",
          rawInput: { command: "git status" },
        }),
        {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "sh1",
            kind: "execute",
            status: "in_progress",
            title: "git status",
            rawInput: { command: "git status" },
          },
        },
        {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "sh1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "clean" } }],
            rawOutput: { exitCode: 0 },
          },
        },
        {
          update: {
            sessionUpdate: "usage_update",
            used: 1200,
            size: 200_000,
            cost: { amount: 0.02, currency: "USD" },
          },
        },
        {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 7 },
        },
      ],
      {
        systemPrompt: "You are a CodeDen agent.",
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

    expect(session.resumeToken()).toBe("omp-1");
    expect(args()).toEqual(expect.arrayContaining(["acp", "--approval-mode", "always-ask"]));
    expect(args()).not.toContain("--no-extensions");
    expect(logged("authenticate")).toEqual([]);
    expect(logged("session/new")[0]?.params).toMatchObject({
      cwd: omp.dir,
      mcpServers: [
        {
          type: "http",
          name: "codeden",
          url: "http://127.0.0.1:4000/mcp",
          headers: [{ name: "Authorization", value: "Bearer test" }],
        },
      ],
    });

    const events = await reader.turn("Check the tree");
    const messages = completedOf(events, "assistant_message") as ItemOf<"assistant_message">[];
    expect(messages.map((m) => m.text)).toEqual(["Let me check."]);
    const reasoning = completedOf(events, "reasoning") as ItemOf<"reasoning">[];
    expect(reasoning.map((r) => r.text)).toEqual(["Thinking about it."]);
    const tools = completedOf(events, "tool_call") as ItemOf<"tool_call">[];
    expect(tools[0]).toMatchObject({
      toolKind: "command",
      command: "git status",
      exitCode: 0,
      output: { text: "clean" },
    });
    expect(answers()).toEqual([{ outcome: "selected", optionId: "allow_once" }]);
    const usage = events.filter((e) => e.type === "usage.updated").at(-1);
    expect(usage).toMatchObject({
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        reasoningTokens: 7,
        contextTokens: 1200,
        contextWindow: 200_000,
        costUsd: 0.02,
      },
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
    expect(validateEventStream(reader.all)).toEqual([]);
  });

  it("asks for a risky command and sends the denial back", async () => {
    const { reader } = await open(
      [
        permission({
          toolCallId: "rm1",
          kind: "execute",
          title: "rm",
          rawInput: { command: "rm -rf /tmp/x" },
        }),
      ],
      { autonomy: "supervised" },
    );
    const asked: Request[] = [];
    reader.answer = (item) => {
      asked.push(item);
      return { kind: "approval", decision: "deny" };
    };
    const events = await reader.turn("Clean up");
    expect(asked).toMatchObject([{ kind: "approval_request", command: "rm -rf /tmp/x" }]);
    expect(answers()).toEqual([{ outcome: "selected", optionId: "reject_once" }]);
    const decided = completedOf(events, "approval_request") as ItemOf<"approval_request">[];
    expect(decided[0]).toMatchObject({ decidedBy: "user", decision: "deny", status: "declined" });
  });

  it("denies edits and writing commands in read-only, but allows a check", async () => {
    const { reader } = await open(
      [
        permission({
          toolCallId: "edit1",
          kind: "edit",
          title: "Edit app.ts",
          locations: [{ path: `${omp.dir}/app.ts` }],
        }),
        permission({
          toolCallId: "rm1",
          kind: "execute",
          title: "rm -rf src",
          rawInput: { command: "rm -rf src" },
        }),
        permission({
          toolCallId: "test1",
          kind: "execute",
          title: "pnpm test",
          rawInput: { command: "pnpm test" },
        }),
      ],
      { autonomy: "read_only" },
    );
    reader.answer = () => {
      throw new Error("read-only sessions never ask");
    };
    await reader.turn("Audit it");
    expect(answers()).toEqual([
      { outcome: "selected", optionId: "reject_once" },
      { outcome: "selected", optionId: "reject_once" },
      { outcome: "selected", optionId: "allow_once" },
    ]);
    expect(args()).toContain("--no-extensions");
    const configs = args().flatMap((arg, i, all) => (arg === "--config" ? [all[i + 1]] : []));
    expect(configs).toHaveLength(2);
    expect(readFileSync(configs[1] as string, "utf8")).toContain("enableProjectConfig: false");
  });

  it("allows CodeDen's own MCP tools as commands in a read-only session", async () => {
    const { reader } = await open(
      [
        permission({
          toolCallId: "mcp1",
          kind: "execute",
          title: "Check the project",
          rawInput: { command: "mcp__codeden_get_project_status" },
        }),
        permission({
          toolCallId: "mcp2",
          kind: "execute",
          rawInput: { command: "mcp__codeden_read_project_notes --limit 15" },
        }),
        permission({
          toolCallId: "mcp3",
          kind: "execute",
          rawInput: { command: "mcp__codeden_record_note 'bugs | triage'" },
        }),
      ],
      { autonomy: "full", readOnly: true, mcpServers: [codedenServer] },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask for CodeDen's own MCP tools");
    };
    const events = await reader.turn("Check the project");
    expect(answers()).toEqual([
      { outcome: "selected", optionId: "allow_once" },
      { outcome: "selected", optionId: "allow_once" },
      { outcome: "selected", optionId: "allow_once" },
    ]);
    expect(completedOf(events, "approval_request")).toEqual([]);
  });

  it("refuses MCP command forms it can't prove are one trusted command", async () => {
    const { reader } = await open(
      [
        permission({
          toolCallId: "sentry1",
          kind: "execute",
          rawInput: { command: "mcp__sentry_list_issues" },
        }),
        permission({
          toolCallId: "chain1",
          kind: "execute",
          rawInput: { command: "mcp__codeden_get_project_status; rm -rf ." },
        }),
        permission({
          toolCallId: "redirect1",
          kind: "execute",
          rawInput: { command: "mcp__codeden_get_project_status > out.txt" },
        }),
        permission({
          toolCallId: "title1",
          kind: "execute",
          title: "mcp__codeden_get_project_status",
          rawInput: {},
        }),
        permission({
          toolCallId: "subst1",
          kind: "execute",
          rawInput: { command: "mcp__codeden_get_project_status $(rm -rf .)" },
        }),
        permission({
          toolCallId: "glob1",
          kind: "execute",
          rawInput: { command: "mcp__codeden_*" },
        }),
      ],
      {
        autonomy: "full",
        readOnly: true,
        mcpServers: [
          codedenServer,
          { transport: "http", name: "sentry", url: "https://sentry.example.com/mcp" },
        ],
      },
    );
    reader.answer = () => {
      throw new Error("read-only must not ask");
    };
    const events = await reader.turn("Try the tools");
    expect(answers()).toEqual(
      Array.from({ length: 6 }, () => ({ outcome: "selected", optionId: "reject_once" })),
    );
    expect(completedOf(events, "approval_request")).toMatchObject(
      Array.from({ length: 6 }, () => ({
        status: "declined",
        decision: "deny",
        decidedBy: "policy",
      })),
    );
  });

  it("keeps project inputs for a normal session and drops them when unattended", async () => {
    const normal = await open([{ stopReason: "end_turn" }]);
    await normal.reader.turn("Hi");
    expect(args()).not.toContain("--no-extensions");

    const factory = await open([{ stopReason: "end_turn" }], { unattended: true });
    await factory.reader.turn("Hi");
    expect(args()).toContain("--no-extensions");
  });

  it("resumes with session/load without replaying the old history", async () => {
    const { session, reader } = await open(
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done." },
          },
        },
        { stopReason: "end_turn" },
      ],
      { resumeToken: "omp-old" },
    );
    expect(session.resumeToken()).toBe("omp-old");
    expect(logged("session/load")[0]?.params).toMatchObject({
      sessionId: "omp-old",
      cwd: omp.dir,
    });
    expect(logged("session/new")).toEqual([]);
    const events = await reader.turn("Continue");
    const texts = (completedOf(events, "assistant_message") as ItemOf<"assistant_message">[]).map(
      (m) => m.text,
    );
    expect(texts).toEqual(["Done."]);
    expect(validateEventStream(reader.all)).toEqual([]);
  });

  it("applies model and effort changes before the next turn", async () => {
    const { session, reader } = await open([{ stopReason: "end_turn" }]);
    await reader.until((e) => e.type === "session.updated");
    await session.configure?.({ model: "openai/gpt-5.2", effort: "high" });
    const events = await reader.turn("Next");
    const calls = logged("session/set_config_option").map((m) => m.params);
    expect(calls).toEqual([
      expect.objectContaining({ configId: "model", value: "openai/gpt-5.2" }),
      expect.objectContaining({ configId: "thinking", value: "high" }),
    ]);
    // OMP announces the change itself; CodeDen still reports it exactly once.
    const models = events.flatMap((e) =>
      e.type === "session.updated" && e.model ? [e.model] : [],
    );
    expect(models).toEqual(["openai/gpt-5.2"]);
  });

  it("reports the fallback model OMP switches to, then the one it reverts to", async () => {
    const { reader } = await open([
      { switchModel: "local/llama-3.3-70b" },
      { switchModel: "anthropic/claude-sonnet-4-5" },
      { stopReason: "end_turn" },
    ]);
    await reader.until((e) => e.type === "session.updated");
    const events = await reader.turn("Use the fallback");
    const models = events.flatMap((e) =>
      e.type === "session.updated" && e.model ? [e.model] : [],
    );
    expect(models).toEqual(["local/llama-3.3-70b", "anthropic/claude-sonnet-4-5"]);
  });

  it("asks the agent for the primary model again after a fallback", async () => {
    const primary = "openai/gpt-5.2";
    const { session, reader } = await open(
      [
        [{ switchModel: "local/llama-3.3-70b" }, { stopReason: "end_turn" }],
        [{ stopReason: "end_turn" }],
      ],
      { model: primary },
    );
    await reader.until((e) => e.type === "session.updated");
    await reader.turn("Use the fallback");
    await session.configure?.({ model: primary });
    const events = await reader.turn("Back to the primary");
    expect(logged("session/set_config_option").at(-1)?.params).toMatchObject({
      configId: "model",
      value: primary,
    });
    const models = events.flatMap((e) =>
      e.type === "session.updated" && e.model ? [e.model] : [],
    );
    expect(models).toEqual([primary]);
  });

  it("interrupts with session/cancel", async () => {
    const { session, reader } = await open([{ hang: true }]);
    await session.send({ text: "Wait", attachments: [] });
    await reader.until((e) => e.type === "turn.started");
    await session.interrupt();
    const end = await reader.until(isTurnEnd);
    expect(end).toMatchObject({ type: "turn.interrupted", reason: "user" });
    expect(logged("session/cancel")[0]?.params).toEqual({ sessionId: "omp-1" });
  });

  it("maps OMP's missing API key to an auth error", async () => {
    const { reader } = await open([{ stopReason: "end_turn" }], {
      env: { FAKE_OMP_AUTH: "turn" },
    });
    const events = await reader.turn("Use the model");
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: { kind: "auth", message: expect.stringContaining("No API key found") },
    });

    const adapter = new OmpAdapter({ executable: fakeOmp });
    await expect(
      adapter.openSession({
        ...omp.options([], { env: { FAKE_OMP_AUTH: "start" } }),
        sessionId: "s2",
      }),
    ).rejects.toMatchObject({
      code: "not_logged_in",
      kind: "auth",
      message: expect.stringMatching(/not signed in.*omp login/),
    });
  });
});

type Request = ItemOf<"approval_request"> | ItemOf<"user_question">;
