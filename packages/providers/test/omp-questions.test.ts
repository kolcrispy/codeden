import type { ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open, logged } = omp;

type Properties = Record<string, Record<string, unknown>>;

const elicitation = (
  properties: Properties,
  extra: { required?: string[]; message?: string } = {},
): Record<string, unknown> => ({
  request: "elicitation/create",
  params: {
    mode: "form",
    message: extra.message ?? "Answer 2 questions",
    requestedSchema: {
      type: "object",
      properties,
      ...(extra.required ? { required: extra.required } : {}),
    },
  },
});

const answer = () => logged("answer:elicitation/create")[0]?.params;

describe("oh-my-pi (OMP) questions", () => {
  it("shows an ask form as a user question and sends its answers back in OMP's shape", async () => {
    const { reader } = await open([
      elicitation({
        q0: {
          type: "string",
          title: "Which colour?",
          oneOf: [
            { const: "blue", title: "Blue" },
            { const: "red", title: "Red" },
          ],
        },
        q0__other: { type: "string", title: "Other" },
        q1: {
          type: "array",
          title: "Regions",
          items: {
            anyOf: [
              { const: "eu", title: "EU" },
              { const: "us", title: "US" },
            ],
          },
        },
        q1__other: { type: "string", title: "Other" },
      }),
      { stopReason: "end_turn" },
    ]);
    const asked: ItemOf<"user_question">[] = [];
    reader.answer = (item) => {
      if (item.kind !== "user_question") return undefined;
      asked.push(item);
      return {
        kind: "answer",
        answers: { q0: ["Blue"], q1: ["EU", "Custom"] },
      };
    };
    expect(logged("initialize")[0]?.params).toMatchObject({
      clientCapabilities: { elicitation: { form: {} } },
    });
    const events = await reader.turn("Ask me");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.questions).toMatchObject([
      {
        id: "q0",
        header: "Which colour?",
        allowFreeText: true,
        multiSelect: false,
      },
      { id: "q1", header: "Regions", allowFreeText: true, multiSelect: true },
    ]);
    expect(answer()).toEqual({
      action: "accept",
      content: { q0: "blue", q1: ["eu"], q1__other: "Custom" },
    });
    expect(completedOf(events, "user_question")[0]).toMatchObject({
      status: "completed",
      answers: { q0: ["Blue"], q1: ["EU", "Custom"] },
    });
  });

  it("turns a cancelled form into a cancel the agent fails closed on", async () => {
    const { reader } = await open([
      elicitation({ q0: { type: "string", title: "Which colour?" } }),
      { stopReason: "end_turn" },
    ]);
    reader.answer = () => ({ kind: "cancel" });
    await reader.turn("Ask me");
    expect(answer()).toEqual({ action: "cancel" });
  });

  it("turns a refused form into a decline, never an empty accept", async () => {
    const { reader } = await open([
      elicitation({ q0: { type: "string", title: "Which colour?" } }),
      { stopReason: "end_turn" },
    ]);
    reader.answer = () => ({ kind: "approval", decision: "deny" });
    await reader.turn("Ask me");
    expect(answer()).toEqual({ action: "decline" });
  });

  it("cancels a schema it can't show safely instead of guessing", async () => {
    const { reader } = await open([
      elicitation({ nested: { type: "object" } }),
      { stopReason: "end_turn" },
    ]);
    reader.answer = () => {
      throw new Error("an unsupported form never opens a question");
    };
    const events = await reader.turn("Ask me");
    expect(completedOf(events, "user_question")).toEqual([]);
    expect(answer()).toEqual({ action: "cancel" });
  });

  it("routes OMP's generic confirmation through the approval flow", async () => {
    const request = {
      request: "elicitation/create",
      params: {
        mode: "form",
        message: "Switch to a cheaper model?",
        requestedSchema: {
          type: "object",
          properties: { value: { type: "boolean", title: "Switch?" } },
        },
      },
    };
    const { reader } = await open([request, { stopReason: "end_turn" }]);
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      expect(item.kind).toBe("approval_request");
      asked.push(item as ItemOf<"approval_request">);
      return { kind: "approval", decision: "allow_once" };
    };
    await reader.turn("Ask me");
    expect(asked[0]).toMatchObject({
      action: "other",
      title: "Switch to a cheaper model?",
      options: ["allow_once", "deny"],
    });
    expect(answer()).toEqual({ action: "accept", content: { value: true } });
  });

  it("answers a denied confirmation with No, not a dismissal", async () => {
    const { reader } = await open([
      {
        request: "elicitation/create",
        params: {
          mode: "form",
          message: "Switch?",
          requestedSchema: { type: "object", properties: { value: { type: "boolean" } } },
        },
      },
      { stopReason: "end_turn" },
    ]);
    reader.answer = () => ({ kind: "approval", decision: "deny" });
    await reader.turn("Ask me");
    expect(answer()).toEqual({ action: "accept", content: { value: false } });
  });
});
