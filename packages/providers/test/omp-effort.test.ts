import type { AgentEvent } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { fakeOmpSession } from "./support/fake-omp";

const omp = fakeOmpSession();
const { logged, open } = omp;

/** The effort each `session.updated` reports, in order (null: the agent runs its own default). */
function reportedEfforts(events: AgentEvent[]) {
  return events.flatMap((e) =>
    e.type === "session.updated" && e.effort !== undefined ? [e.effort] : [],
  );
}

describe("oh-my-pi (OMP) thinking level", { timeout: 30_000 }, () => {
  it("reports the effort OMP's fallback model switches to", async () => {
    const { reader } = await open([
      { switchModel: "openai/gpt-5.2" },
      { switchEffort: "max" },
      { stopReason: "end_turn" },
    ]);
    const events = await reader.turn("Use the fallback model");
    expect(reportedEfforts(events)).toEqual(["max"]);
  });

  it("emits one effort update for a CodeDen change, not the agent's echo", async () => {
    const { session, reader } = await open([{ stopReason: "end_turn" }]);
    await session.configure?.({ effort: "max" });
    const events = await reader.turn("Hi");
    expect(reportedEfforts(events)).toEqual(["max"]);
  });

  it("asks the agent for the chosen effort again after a fallback", async () => {
    const { session, reader } = await open(
      [[{ switchEffort: "max" }, { stopReason: "end_turn" }], [{ stopReason: "end_turn" }]],
      { effort: "high" },
    );
    expect(reportedEfforts(await reader.turn("Use the fallback model"))).toEqual(["max"]);
    const thinkingSets = () =>
      logged("session/set_config_option").filter((m) => m.params.configId === "thinking");
    const before = thinkingSets().length;
    await session.configure?.({ effort: "high" });
    const events = await reader.turn("Back to high");
    expect(thinkingSets()).toHaveLength(before + 1);
    expect(thinkingSets().at(-1)?.params).toMatchObject({ value: "high" });
    expect(reportedEfforts(events)).toEqual(["high"]);
  });

  it("clears the effort when OMP runs with no fixed level", async () => {
    const { reader } = await open([
      { switchEffort: "max" },
      { switchEffort: "auto" },
      { switchEffort: "off" },
      { stopReason: "end_turn" },
    ]);
    const events = await reader.turn("Hi");
    expect(reportedEfforts(events)).toEqual(["max", null]);
  });
});
