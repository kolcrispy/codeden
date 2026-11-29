import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open } = omp;

const taskCall = (input: Record<string, unknown> = {}) => ({
  update: {
    sessionUpdate: "tool_call",
    toolCallId: "task1",
    name: "task",
    kind: "other",
    status: "in_progress",
    title: "Find the auth routes",
    rawInput: {
      agent: "scout",
      name: "Find auth",
      task: "Find the auth routes.",
      ...input,
    },
  },
});

const taskDone = (extra: Record<string, unknown> = {}) => ({
  update: {
    sessionUpdate: "tool_call_update",
    toolCallId: "task1",
    status: "completed",
    rawOutput: {
      content: [{ type: "content", content: { type: "text", text: "Found the auth routes." } }],
      details: {
        results: [
          {
            index: 0,
            id: "scout-a1",
            agent: "scout",
            agentSource: "bundled",
            task: "Find the auth routes.",
            description: "Find auth",
            exitCode: 0,
            output: "Found the auth routes.",
            stderr: "",
            truncated: false,
            durationMs: 1234,
            tokens: 900,
            requests: 2,
            usage: {
              input: 500,
              output: 200,
              cacheRead: 100,
              cacheWrite: 100,
              totalTokens: 900,
              cost: { total: 0.01 },
            },
            resolvedModel: "anthropic/claude-sonnet-4-5",
            ...extra,
          },
        ],
        totalDurationMs: 1234,
        progress: [{ index: 0, id: "scout-a1", agent: "scout", status: "completed", toolCount: 7 }],
      },
    },
  },
});

/** A child session file in OMP's layout: `<root stem>/<agent id>.jsonl`. */
function transcript(agentDir: string, agentId: string, lines: Record<string, unknown>[]): void {
  const project = join(agentDir, "sessions", "project");
  const root = join(project, "20260101_omp-1.jsonl");
  mkdirSync(join(project, "20260101_omp-1"), { recursive: true });
  writeFileSync(root, `${JSON.stringify({ type: "session", id: "omp-1", cwd: "/repo" })}\n`);
  writeFileSync(
    join(project, "20260101_omp-1", `${agentId}.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
}

const messages = (events: AgentEvent[]) =>
  completedOf(events, "assistant_message")
    .filter((item): item is ItemOf<"assistant_message"> => item.kind === "assistant_message")
    .map((item) => item.text);

const topic = (events: AgentEvent[]) =>
  events.flatMap((event) =>
    event.type === "item.started" && event.item.kind === "subagent" ? [event.item] : [],
  );

describe("oh-my-pi (OMP) subagents", () => {
  it("turns a task call into a subagent card and its own child thread", async () => {
    const { reader } = await open([taskCall(), taskDone(), { stopReason: "end_turn" }], {
      env: { PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), "codeden-omp-home-")) },
    });
    const events = await reader.turn("Find the auth routes");
    const card = topic(events)[0];
    expect(card).toMatchObject({
      kind: "subagent",
      status: "in_progress",
      agentType: "scout",
      description: "Find auth",
      prompt: "Find the auth routes.",
    });
    expect(
      reader.all.find(
        (event) => event.type === "thread.started" && event.thread.id === card?.childThreadId,
      ),
    ).toMatchObject({
      thread: { parentItemId: card?.id, title: "Find auth", agentType: "scout" },
    });
    const finished = completedOf(events, "subagent")[0];
    expect(finished).toMatchObject({
      status: "completed",
      summary: "Found the auth routes.",
      stats: {
        totalTokens: 900,
        toolUses: 7,
        durationMs: 1234,
        usage: [
          {
            model: "anthropic/claude-sonnet-4-5",
            inputTokens: 500,
            outputTokens: 200,
            cacheReadTokens: 100,
            cacheWriteTokens: 100,
            costUsd: 0.01,
          },
        ],
      },
    });
    // The task call is the card, not a second generic tool row.
    expect(completedOf(events, "tool_call")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
  });

  it("attaches the child's transcript from OMP's session file", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "codeden-omp-home-"));
    transcript(agentDir, "scout-a1", [
      {
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "Find the auth routes." }],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "I found them in src/auth.ts." }],
        },
      },
    ]);
    const { reader } = await open([taskCall(), taskDone(), { stopReason: "end_turn" }], {
      env: { PI_CODING_AGENT_DIR: agentDir },
    });
    const events = await reader.turn("Find the auth routes");
    const card = completedOf(events, "subagent")[0] as ItemOf<"subagent">;
    const child = events.filter(
      (event) =>
        event.type === "item.completed" &&
        event.threadId === card.childThreadId &&
        event.item.kind === "assistant_message",
    );
    expect(child).toHaveLength(1);
    expect(child[0]?.type === "item.completed" && child[0].item.kind === "assistant_message").toBe(
      true,
    );
    expect(messages(events)).toContain("I found them in src/auth.ts.");
  });

  it("keeps the card when the child's session file is missing", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "codeden-omp-home-"));
    transcript(agentDir, "someone-else", []);
    const { reader } = await open([taskCall(), taskDone(), { stopReason: "end_turn" }], {
      env: { PI_CODING_AGENT_DIR: agentDir },
    });
    const events = await reader.turn("Find the auth routes");
    expect(completedOf(events, "subagent")[0]).toMatchObject({
      status: "completed",
      summary: "Found the auth routes.",
      stats: { totalTokens: 900 },
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
    expect(messages(events)).not.toContain("I found them in src/auth.ts.");
  });

  it("marks a failed task's card failed with its result", async () => {
    const { reader } = await open([
      taskCall(),
      taskDone({ exitCode: 1, output: "The auth routes could not be found.", error: "not found" }),
      { stopReason: "end_turn" },
    ]);
    const events = await reader.turn("Find the auth routes");
    expect(completedOf(events, "subagent")[0]).toMatchObject({
      status: "failed",
      summary: "The auth routes could not be found.",
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
  });
});
