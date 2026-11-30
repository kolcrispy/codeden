import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProviderInfo,
  Settings,
  StartSessionRequest,
  type StartSessionRequestInit,
} from "@codeden/contracts";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import type { ProviderRunnable } from "../src/services/factory/availability";
import { SessionRepo } from "../src/services/sessions/repo";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { removeTree } from "./support/remove-tree";

// Issue #12: every start (a person's, a PM's, an automation's or the factory's) goes through
// SessionService, so a provider detection says can't run new work is refused there, before the
// session row and its worktree exist.

const info = (id: string): ProviderInfo =>
  ({ id, displayName: id, models: [], capabilities: {} }) as unknown as ProviderInfo;

describe("SessionService.start with an unlaunchable provider", () => {
  it("refuses it, picks the next ready one for auto, and starts an explicit ready one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeden-provider-ready-"));
    const database = openDatabase(join(dir, "codeden.db"));
    try {
      const repo = new SessionRepo(database.db, new EventStore(database.db));
      const launch = vi.fn(async () => {});
      const sessions = new SessionService({
        repo,
        projects: {
          get: () => ({
            id: "p1",
            path: dir,
            defaultProvider: null,
            archivedAt: null,
            autonomy: null,
          }),
        },
        runner: {
          providers: () => [info("claude"), info("omp")],
          isConnected: () => true,
        },
        settings: { get: () => Settings.parse({}) },
        launcher: { launch },
      } as unknown as SessionServiceDeps);
      const unlaunchable: ProviderRunnable = {
        runnable: false,
        reason: "not launchable",
        until: null,
        detail: "Claude Code is a shell shim",
        fix: { kind: "install", command: "install-claude" },
        message: "Claude Code is not launchable: run `install-claude`",
      };
      sessions.setProviderRunnable((id) =>
        id === "claude"
          ? unlaunchable
          : { ...unlaunchable, runnable: true, reason: null, message: null },
      );
      const start = (over: Partial<StartSessionRequestInit> = {}) =>
        sessions.start(
          StartSessionRequest.parse({ projectId: "p1", purpose: "Fix the parser", ...over }),
        );

      // The Settings default is auto, so claude is tried first and skipped.
      const auto = await start({ workKey: "request:one" });
      if (auto.status !== "started") throw new Error(auto.status);
      expect(repo.get(auto.sessionId).provider).toBe("omp");

      // A named unlaunchable provider is refused before anything is created.
      const before = repo.list({}).length;
      await expect(start({ provider: "claude", workKey: "request:two" })).rejects.toMatchObject({
        status: 400,
        code: "provider_unavailable",
        message: expect.stringContaining("Claude Code is not launchable"),
      });
      expect(repo.list({}).length).toBe(before);

      // A named ready provider starts normally.
      const named = await start({ provider: "omp", workKey: "request:three" });
      if (named.status !== "started") throw new Error(named.status);
      expect(repo.get(named.sessionId).provider).toBe("omp");
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      database.close();
      await removeTree(dir);
    }
  });
});
