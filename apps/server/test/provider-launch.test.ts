import type { ProviderStatus } from "@codeden/contracts";
import { detectClaude } from "@codeden/providers";
import { afterEach, describe, expect, it } from "vitest";
import { startSession } from "../src/mcp/tools/pm/sessions";
import type { AppServices } from "../src/services/container";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

// Issue #12: a Windows machine whose only `claude` is an npm `.cmd` shim reported Claude as
// usable, so `start_session` without a provider created the session and its worktree on a
// provider that fails at launch ("Cannot launch ... directly"). The next ready provider should
// be chosen, or the call refused before anything is created.

const SHIM = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd";

/**
 * What Claude's detection reports for that machine: the shim as `findExecutable` resolves it
 * (a shell script, version checked) and `claude auth status` run through it.
 */
async function unlaunchableClaude(): Promise<ProviderStatus> {
  return detectClaude({
    lookup: {
      command: { kind: "shell-script", path: SHIM },
      version: "2.1.300",
      broken: [],
    },
    timeoutMs: 2_000,
  });
}

let env: FactoryEnv;
afterEach(() => env?.close());

const services = () =>
  ({
    factory: env.factory,
    sessions: env.sessions,
    projects: env.factory.ctx.projects,
    settings: env.settings,
  }) as unknown as AppServices;

const ctx = () =>
  ({
    services: services(),
    role: "pm",
    caller: "mcp",
    signal: new AbortController().signal,
    projectId: env.project.id,
    sessionId: null,
  }) as never;

/** A PM's `start_session`, on a project with no provider default of its own. */
const start = (extra: Record<string, unknown> = {}) =>
  startSession.handler(
    { prompt: "Fix the parser", purpose: "Fix the parser", workKey: "request:parser", ...extra },
    ctx(),
  );

describe("a default provider that cannot launch", () => {
  it("is not offered as ready", async () => {
    env = createFactoryEnv({ providers: ["claude", "omp"] });
    env.detected.claude = await unlaunchableClaude();

    const choices = await env.factory.providerChoices();

    expect(choices.find((c) => c.id === "claude")).toMatchObject({ runnable: false });
  });

  it("refuses start_session and creates no session", async () => {
    env = createFactoryEnv({ providers: ["claude", "omp"] });
    env.detected.claude = await unlaunchableClaude();
    env.settings.update({ providers: { agent: { provider: "claude" } } });

    await expect(start()).rejects.toThrow(/claude\.cmd|launch|not ready/i);
    expect(env.starts).toEqual([]);
  });

  it("is skipped for the next ready provider when the choice is auto", async () => {
    env = createFactoryEnv({ providers: ["claude", "omp"] });
    env.detected.claude = await unlaunchableClaude();

    await start();

    expect(env.starts.map((s) => s.provider)).toEqual(["omp"]);
  });

  it("still starts an explicit ready provider", async () => {
    env = createFactoryEnv({ providers: ["claude", "omp"] });
    env.detected.claude = await unlaunchableClaude();

    await start({ provider: "omp" });

    expect(env.starts.map((s) => s.provider)).toEqual(["omp"]);
  });
});
