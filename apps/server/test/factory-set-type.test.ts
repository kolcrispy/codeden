import type { FactoryItem } from "@codeden/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * #24: correcting a queued item's type is a queue update, not a GitHub round trip. While a
 * builder and a review run, `factory_set_type` must record the new type and answer at once,
 * even when the GitHub announcement is slow; an item that already started conflicts at once.
 */

const TIMEOUT_MS = 2_000;

let env: FactoryEnv;
afterEach(async () => {
  await env?.close();
});

const enable = () =>
  env.factory.setMode(env.project.id, {
    mode: "software_factory",
    limits: env.project.factoryLimits,
  });
const tick = () => env.factory.tick(env.project.id);
const item = (id: string) => env.factory.data.item(id) as FactoryItem;
const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as FactoryItem;
const issue = (title: string, labels: string[] = []) =>
  env.gh.openIssue({ projectId: env.project.id, title, author: "codeden", labels });
const builderOf = (id: string) => env.repo.get(item(id).builderSessionId as string);

/** A builder at work on a bug, and a reviewer at work on a feature. */
async function busyFactory(): Promise<void> {
  const bug = issue("Save crashes on empty title", ["bug"]);
  await tick();
  expect(item(byIssue(bug.number).id)).toMatchObject({ stage: "building" });

  const feat = issue("Add CSV export", ["enhancement"]);
  await tick();
  const featureId = byIssue(feat.number).id;
  await env.factory.submitAnalysis(builderOf(featureId), {
    decision: "implement",
    summary: "Not there yet",
    spec: "An Export button that downloads CSV",
    acceptanceCriteria: ["Export downloads a CSV"],
  });
  env.gh.openPr({
    sessionId: item(featureId).builderSessionId as string,
    title: "Export",
    files: ["src/export.ts"],
  });
  await env.setStatus(item(featureId).builderSessionId as string, "idle");
  await tick();
  expect(item(featureId)).toMatchObject({ stage: "verifying" });
  expect(env.repo.get(item(featureId).reviewerSessionId as string).status).toBe("running");
}

/** A GitHub whose label and comment calls wait until `release` is called. */
function slowGithub(): { release: () => void } {
  const gate = Promise.withResolvers<void>();
  env.gh.labelIssue = () => gate.promise;
  env.gh.comment = () => gate.promise;
  return { release: gate.resolve };
}

describe("factory_set_type (#24)", () => {
  it("corrects a queued item at once while a builder and a review run, even with GitHub slow", async () => {
    env = createFactoryEnv();
    await enable();
    // Both agent slots are taken, so a newly classified item waits in the queue.
    await busyFactory();
    const docs = issue("Explain the config options", ["documentation"]);
    await tick();
    const id = byIssue(docs.number).id;
    expect(item(id)).toMatchObject({ stage: "backlog", type: "docs" });

    const github = slowGithub();
    try {
      const corrected = await Promise.race([
        env.factory.setType(
          env.project.id,
          { itemId: id, type: "bug", reason: "It changes code" },
          "pm",
        ),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), TIMEOUT_MS)),
      ]);
      expect(corrected, "factory_set_type waited on its GitHub announcement").not.toBe("timeout");
      expect(item(id).type).toBe("bug");
    } finally {
      github.release();
    }
    // The announcement is off the caller's path, not dropped: it still lands on GitHub.
    await vi.waitFor(
      () =>
        expect(env.gh.comments.some((c) => c.body.includes("classified as a **bug**"))).toBe(true),
      { timeout: 5_000 },
    );
  });

  it("refuses an item that already started immediately", async () => {
    env = createFactoryEnv();
    await enable();
    const bug = issue("Save crashes on empty title", ["bug"]);
    await tick();
    const id = byIssue(bug.number).id;
    expect(item(id).stage).toBe("building");

    const started = Date.now();
    await expect(
      env.factory.setType(env.project.id, { itemId: id, type: "docs" }, "pm"),
    ).rejects.toThrow(/already started/);
    expect(Date.now() - started).toBeLessThan(TIMEOUT_MS);
  });
});
