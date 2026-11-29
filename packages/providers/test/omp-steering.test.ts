import type { ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession, isTurnEnd } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open, logged } = omp;

describe("oh-my-pi (OMP) steering", () => {
  it("injects input into a running turn and records it once", async () => {
    const { session, reader } = await open([{ hang: true }]);
    expect(session.steer).toBeTypeOf("function");
    await session.send({ text: "Start", attachments: [] });
    await reader.until((event) => event.type === "turn.started");
    await session.steer?.({ text: "Also this", attachments: [] });
    expect(logged("_session/steering")[0]?.params).toMatchObject({
      sessionId: "omp-1",
      prompt: [{ type: "text", text: "Also this" }],
      _meta: { steering: { queue: "steering" } },
    });
    await reader.until(
      (event) =>
        event.type === "item.completed" &&
        event.item.kind === "user_message" &&
        event.item.input.text === "Also this",
    );
    const users = completedOf(reader.all, "user_message") as ItemOf<"user_message">[];
    expect(users.map((item) => item.input.text)).toEqual(["Start", "Also this"]);
    await session.interrupt();
    await reader.until(isTurnEnd);
  });

  it("starts a normal turn when steered while idle", async () => {
    const { session, reader } = await open([
      { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi." } } },
      { stopReason: "end_turn" },
    ]);
    await session.steer?.({ text: "Hello", attachments: [] });
    await reader.until(isTurnEnd);
    expect(logged("_session/steering")).toEqual([]);
    const users = completedOf(reader.all, "user_message") as ItemOf<"user_message">[];
    const messages = completedOf(reader.all, "assistant_message") as ItemOf<"assistant_message">[];
    expect(users[0]?.input.text).toBe("Hello");
    expect(messages[0]?.text).toBe("Hi.");
  });

  it("runs the next message as a normal turn after the steered one ends", async () => {
    const { session, reader } = await open([
      [{ hang: true }],
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Follow-up answer." },
          },
        },
        { stopReason: "end_turn" },
      ],
    ]);
    await session.send({ text: "Start", attachments: [] });
    await reader.until((event) => event.type === "turn.started");
    await session.steer?.({ text: "Also this", attachments: [] });
    await session.interrupt();
    await reader.until(isTurnEnd);
    const from = reader.all.length;
    await session.send({ text: "Follow-up", attachments: [] });
    await reader.until(isTurnEnd);
    const next = reader.all.slice(from);
    expect(next.filter((event) => event.type === "turn.started")).toHaveLength(1);
    const messages = completedOf(next, "assistant_message") as ItemOf<"assistant_message">[];
    expect(messages[0]?.text).toBe("Follow-up answer.");
  });

  it("runs a steer OMP could not inject as the next normal turn", async () => {
    const { session, reader } = await open(
      [
        [
          {
            request: "session/request_permission",
            params: {
              toolCall: {
                toolCallId: "ask1",
                kind: "execute",
                title: "ls",
                rawInput: { command: "ls" },
              },
              options: [
                { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                { optionId: "reject_once", name: "Reject", kind: "reject_once" },
              ],
            },
          },
        ],
        [
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Follow-up answer." },
            },
          },
          { stopReason: "end_turn" },
        ],
      ],
      { autonomy: "supervised", env: { FAKE_OMP_STEER_REFUSE: "1" } },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind === "approval_request") {
        asked.push(item);
        return undefined;
      }
      return undefined;
    };
    await session.send({ text: "Start", attachments: [] });
    await reader.until(
      (event) => event.type === "item.started" && event.item.kind === "approval_request",
    );
    await session.steer?.({ text: "Queued follow-up", attachments: [] });
    expect(logged("_session/steering")).toHaveLength(1);
    expect(logged("_session/steering")[0]?.params._meta).toEqual({
      steering: { queue: "steering" },
    });
    expect(asked).toHaveLength(1);
    await session.respond(asked[0]?.requestId ?? "", {
      kind: "approval",
      decision: "allow_once",
    });
    await reader.until(isTurnEnd);
    await reader.until(isTurnEnd);
    expect(
      reader.all.filter(
        (event) => event.type === "turn.started" && event.threadId.endsWith(":thread-root"),
      ),
    ).toHaveLength(2);
    const users = completedOf(reader.all, "user_message") as ItemOf<"user_message">[];
    expect(users.map((item) => item.input.text)).toEqual(["Start", "Queued follow-up"]);
    const messages = completedOf(reader.all, "assistant_message") as ItemOf<"assistant_message">[];
    expect(messages.map((item) => item.text)).toEqual(["Follow-up answer."]);
  });

  it("reports a refused steer instead of silently dropping it", async () => {
    const { session, reader } = await open([{ hang: true }], {
      env: { FAKE_OMP_STEER_FAIL: "1" },
    });
    await session.send({ text: "Start", attachments: [] });
    await reader.until((event) => event.type === "turn.started");
    await expect(session.steer?.({ text: "Also this", attachments: [] })).rejects.toMatchObject({
      code: "steer_failed",
    });
    await session.interrupt();
    await reader.until(isTurnEnd);
  });
});
