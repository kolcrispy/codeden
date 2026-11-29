import { ProviderInfo } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { getProvider, listProviders, providerInfo } from "../src";

describe("provider registry", () => {
  it("lists the built-in providers with honest capabilities", () => {
    expect(listProviders().map((p) => p.id)).toEqual([
      "claude",
      "codex",
      "opencode",
      "cursor",
      "gemini",
      "omp",
    ]);
    const claude = getProvider("claude");
    const codex = getProvider("codex");
    expect(claude?.capabilities()).toMatchObject({ subagents: true, planMode: true, steer: true });
    expect(codex?.capabilities()).toMatchObject({ subagents: true, planMode: false, steer: true });
    expect(getProvider("opencode")?.capabilities()).toMatchObject({
      subagents: true,
      planMode: false,
      steer: true,
      liveAutonomy: true,
    });
    // Cursor: ACP has no steering, and subagents are not wired up yet.
    expect(getProvider("cursor")?.capabilities()).toMatchObject({
      subagents: false,
      planMode: true,
      steer: false,
      readOnly: true,
      liveAutonomy: true,
    });
    // Gemini CLI: no questions over ACP (it drops its ask_user tool), no steering.
    const gemini = getProvider("gemini");
    expect(gemini?.displayName).toBe("Gemini CLI");
    expect(gemini?.capabilities()).toMatchObject({
      userQuestions: false,
      planMode: true,
      steer: false,
      readOnly: true,
      liveAutonomy: true,
    });
    const omp = getProvider("omp");
    expect(omp?.displayName).toBe("oh-my-pi (OMP)");
    expect(omp?.capabilities()).toMatchObject({
      resume: true,
      steer: false,
      interrupt: true,
      approvals: true,
      userQuestions: false,
      subagents: false,
      rollback: false,
      fork: false,
      images: false,
      planMode: false,
      reasoningEffort: true,
      mcp: true,
      skills: false,
      liveAutonomy: true,
      readOnly: true,
      compact: false,
    });
    for (const p of listProviders()) {
      ProviderInfo.parse(providerInfo(p));
      // Cursor and Gemini CLI offer no one-shot calls for the utility model.
      if (p.utilityModel) expect(p.utilityModel().providerId).toBe(p.id);
    }
    expect(getProvider("nope")).toBeUndefined();
  });
});
