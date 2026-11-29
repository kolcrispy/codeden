import type { AgentEvent } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession, isTurnEnd } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open } = omp;

const notices = (events: AgentEvent[]) =>
  events.flatMap((event) =>
    event.type === "item.completed" && event.item.kind === "notice"
      ? [{ id: event.item.id, code: event.item.code, message: event.item.message }]
      : [],
  );

const output = (text: string) => ({
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

describe("oh-my-pi (OMP) compaction", () => {
  it("compacts as a turn of its own, with notices, token counts and no user message", async () => {
    const { session, reader } = await open([
      { notify: { method: "_omp/compaction/start", params: { reason: "manual" } } },
      output("Compaction complete. Tokens: 120,000 -> 8,000 (saved 112,000)."),
      { notify: { method: "_omp/compaction/end", params: { skipped: false } } },
      { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    expect(session.compact).toBeTypeOf("function");
    await session.compact?.();
    await reader.until(isTurnEnd);
    expect(omp.logged("session/prompt")[0]?.params.prompt).toEqual([
      { type: "text", text: "/compact" },
    ]);
    const [compacting, compacted] = notices(reader.all);
    expect(compacting).toMatchObject({ code: "compacting" });
    expect(compacted).toMatchObject({ id: compacting?.id, code: "context_compacted" });
    const usage = reader.all.findLast((event) => event.type === "usage.updated");
    expect(usage?.type === "usage.updated" && usage.usage.contextTokens).toBe(8_000);
    expect(completedOf(reader.all, "user_message")).toEqual([]);
    // The command's own output is a notice, not an assistant message.
    expect(completedOf(reader.all, "assistant_message")).toEqual([]);
    expect(reader.all.at(-1)).toMatchObject({ type: "turn.completed" });
  });

  it("shows a skipped compaction as nothing to compact, not a failure", async () => {
    const { session, reader } = await open([
      output("Compaction failed: Nothing to compact (session too small)."),
      { stopReason: "end_turn" },
    ]);
    await session.compact?.();
    await reader.until(isTurnEnd);
    expect(notices(reader.all).at(-1)).toMatchObject({
      code: "compact_skipped",
      message: "Nothing to compact",
    });
    expect(reader.all.at(-1)).toMatchObject({ type: "turn.completed" });
  });

  it("reports a failed compaction's detail and ends the turn as failed", async () => {
    const { session, reader } = await open([
      output("Compaction failed: No model selected."),
      { stopReason: "end_turn" },
    ]);
    await session.compact?.();
    await reader.until(isTurnEnd);
    expect(notices(reader.all).at(-1)).toMatchObject({
      code: "compact_failed",
      message: "Compaction failed: No model selected",
    });
    expect(reader.all.at(-1)).toMatchObject({
      type: "turn.failed",
      error: { code: "compact_failed", message: "Compaction failed: No model selected" },
    });
  });

  it("takes a failure OMP reports only in its end notification", async () => {
    const { session, reader } = await open([
      { notify: { method: "_omp/compaction/end", params: { errorMessage: "summarizer failed" } } },
      { stopReason: "end_turn" },
    ]);
    await session.compact?.();
    await reader.until(isTurnEnd);
    expect(notices(reader.all).at(-1)).toMatchObject({
      code: "compact_failed",
      message: "Compaction failed: summarizer failed",
    });
    expect(reader.all.at(-1)).toMatchObject({ type: "turn.failed" });
  });

  it("refuses while a turn runs", async () => {
    const { session, reader } = await open([{ hang: true }]);
    await session.send({ text: "Start", attachments: [] });
    await reader.until((event) => event.type === "turn.started");
    await expect(session.compact?.()).rejects.toMatchObject({ code: "turn_running" });
    await session.interrupt();
    await reader.until(isTurnEnd);
  });
});
