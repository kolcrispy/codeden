import { writeFileSync } from "node:fs";
import type { ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { completedOf, fakeOmpSession } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open, logged } = omp;

const permission = (toolCall: Record<string, unknown>) => ({
  request: "session/request_permission",
  params: {
    toolCall,
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
  },
});

const planApproval = (message: string): Record<string, unknown> => ({
  request: "elicitation/create",
  params: {
    mode: "form",
    message,
    requestedSchema: {
      type: "object",
      properties: {
        value: {
          type: "string",
          title: "Plan",
          oneOf: [
            { const: "Approve and execute", title: "Approve and execute" },
            { const: "Refine plan", title: "Refine plan" },
          ],
        },
      },
    },
  },
});

const setModeCalls = () => logged("session/set_mode").map((m) => m.params.modeId);

const configModeCalls = () =>
  logged("session/set_config_option")
    .filter((m) => m.params.configId === "mode")
    .map((m) => m.params.value);

const answers = () =>
  logged("answer:session/request_permission").map((m) => m.params.outcome as unknown);

describe("oh-my-pi (OMP) plan mode", () => {
  it("enters OMP's plan mode and refuses edits and writing commands at every level", async () => {
    for (const autonomy of ["read_only", "supervised", "auto", "full"] as const) {
      writeFileSync(omp.logFile, "");
      const { session, reader } = await open(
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
          { stopReason: "end_turn" },
        ],
        { planMode: true, autonomy },
      );
      reader.answer = (item) => {
        if (item.kind === "approval_request" && item.command === "pnpm test") {
          return { kind: "approval", decision: "allow_once" };
        }
        throw new Error(`plan mode asked the user at ${autonomy}`);
      };
      await reader.turn("Plan the work");
      expect(setModeCalls()).toEqual(["plan"]);
      expect(configModeCalls()).toEqual([]);
      expect(answers()).toEqual([
        { outcome: "selected", optionId: "reject_once" },
        { outcome: "selected", optionId: "reject_once" },
        { outcome: "selected", optionId: "allow_once" },
      ]);
      expect(session.resumeToken()).toBe("omp-1");
    }
  });

  it("shows the plan, approves through the plan action and leaves plan mode", async () => {
    const { reader } = await open(
      [
        planApproval(
          'Approve plan "Add login" and start implementation?\n\n# Add login\n\n1. Add the form',
        ),
        { update: { sessionUpdate: "current_mode_update", currentModeId: "default" } },
        { stopReason: "end_turn" },
      ],
      { planMode: true, autonomy: "full" },
    );
    const asked: ItemOf<"approval_request">[] = [];
    reader.answer = (item) => {
      if (item.kind !== "approval_request") return undefined;
      asked.push(item);
      return { kind: "approval", decision: "allow_once" };
    };
    const events = await reader.turn("Plan the login");
    expect(asked.at(-1)).toMatchObject({
      action: "plan",
      title: "Implement the plan",
      toolName: "plan",
      options: ["allow_once", "deny"],
    });
    expect(completedOf(events, "plan")[0]).toMatchObject({
      status: "completed",
      text: "# Add login\n\n1. Add the form",
    });
    expect(logged("answer:elicitation/create")[0]?.params).toEqual({
      action: "accept",
      content: { value: "Approve and execute" },
    });
    expect(setModeCalls()).toContain("plan");
    expect(configModeCalls()).toEqual([]);
    // OMP's own mode update or CodeDen's plan approval clears it; either way the session hears it.
    expect(reader.all).toContainEqual({ type: "session.updated", planMode: false });
  });

  it("keeps plan mode when the plan is declined", async () => {
    const { reader } = await open(
      [
        planApproval('Approve plan "Add login" and start implementation?\n\n# Add login'),
        { stopReason: "end_turn" },
      ],
      { planMode: true },
    );
    reader.answer = (item) =>
      item.kind === "approval_request" ? { kind: "approval", decision: "deny" } : undefined;
    const events = await reader.turn("Plan the login");
    expect(logged("answer:elicitation/create")[0]?.params).toEqual({ action: "decline" });
    expect(completedOf(events, "plan")[0]).toMatchObject({ text: "# Add login" });
    expect(
      events.some((event) => event.type === "session.updated" && event.planMode === false),
    ).toBe(false);
    // The plan approval is the only thing that left plan mode; the session is still planning.
    expect(setModeCalls()).toEqual(["plan"]);
    expect(configModeCalls()).toEqual([]);
  });
});
