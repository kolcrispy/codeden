import { describe, expect, it } from "vitest";
import { elicitationContent, elicitationForm, LEAVE_EMPTY } from "../src/acp/elicitation";
import type { AcpElicitationRequest } from "../src/acp/protocol";

const request = {
  mode: "form",
  message: "Answer 2 questions",
  requestedSchema: {
    type: "object",
    properties: {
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
      q2: { type: "number", title: "Count", default: 5 },
      q3: { type: "boolean", title: "Notify", default: true },
    },
    required: ["q0"],
  },
} satisfies AcpElicitationRequest;

describe("ACP form elicitation", () => {
  it("maps OMP's ask fields to questions, with Other, defaults and required flags", () => {
    const parsed = elicitationForm(request);
    if ("unsupported" in parsed) throw new Error(parsed.unsupported);
    const { questions } = parsed.form;
    expect(questions.map((q) => q.id)).toEqual(["q0", "q1", "q2", "q3"]);
    expect(questions[0]).toMatchObject({
      header: "Which colour?",
      question: "Which colour?",
      options: [{ label: "Blue" }, { label: "Red" }],
      multiSelect: false,
      allowFreeText: true,
    });
    expect(questions[0]?.options).not.toContainEqual({ label: LEAVE_EMPTY });
    expect(questions[1]).toMatchObject({
      options: [{ label: "EU" }, { label: "US" }, { label: LEAVE_EMPTY }],
      multiSelect: true,
      allowFreeText: true,
    });
    expect(questions[2]).toMatchObject({
      format: "number",
      default: ["5"],
      options: [{ label: LEAVE_EMPTY }],
    });
    expect(questions[3]).toMatchObject({
      options: [{ label: "Yes" }, { label: "No" }, { label: LEAVE_EMPTY }],
      default: ["Yes"],
      allowFreeText: false,
    });
  });

  it("maps answers back to OMP's properties, including its Other fields", () => {
    const parsed = elicitationForm(request);
    if ("unsupported" in parsed) throw new Error(parsed.unsupported);
    expect(
      elicitationContent(parsed.form, {
        q0: ["Blue"],
        q1: ["EU", "Custom"],
        q2: ["1,000"],
        q3: ["No"],
      }),
    ).toEqual({
      content: { q0: "blue", q1: ["eu"], q1__other: "Custom", q2: 1000, q3: false },
    });
  });

  it("uses a field's default when it is left empty, and omits optional fields without one", () => {
    const parsed = elicitationForm(request);
    if ("unsupported" in parsed) throw new Error(parsed.unsupported);
    expect(elicitationContent(parsed.form, { q0: ["Blue"] })).toEqual({
      content: { q0: "blue", q2: 5, q3: true },
    });
  });

  it("takes a typed Other answer for a single choice", () => {
    const parsed = elicitationForm(request);
    if ("unsupported" in parsed) throw new Error(parsed.unsupported);
    expect(elicitationContent(parsed.form, { q0: ["Custom"] })).toMatchObject({
      content: { q0__other: "Custom" },
    });
  });

  it("reports a missing required answer and a choice it can't read", () => {
    const parsed = elicitationForm(request);
    if ("unsupported" in parsed) throw new Error(parsed.unsupported);
    const missing = elicitationContent(parsed.form, { q1: ["EU"] });
    expect("problems" in missing && missing.problems).toEqual(["Which colour?: needs an answer."]);
    const strict = elicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          size: {
            type: "string",
            title: "Size",
            oneOf: [
              { const: "s", title: "Small" },
              { const: "l", title: "Large" },
            ],
          },
        },
        required: ["size"],
      },
    });
    if ("unsupported" in strict) throw new Error(strict.unsupported);
    const wrong = elicitationContent(strict.form, { size: ["Green"] });
    expect("problems" in wrong && wrong.problems).toEqual([
      'Size: "Green" isn\'t one of the options. Pick one of: Small, Large.',
    ]);
  });

  it("refuses a schema it cannot show safely", () => {
    const nested = elicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { nested: { type: "object" } },
      },
    });
    expect(nested).toEqual({ unsupported: "nested: object fields are not supported" });
    const list = elicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { list: { type: "array", title: "List", items: { type: "string" } } },
      },
    });
    expect(list).toMatchObject({ unsupported: expect.stringContaining("no choices") });
    expect(elicitationForm({ mode: "form", requestedSchema: { properties: {} } })).toEqual({
      unsupported: "the form has no fields",
    });
  });
});
