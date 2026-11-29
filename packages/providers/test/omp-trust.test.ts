import { readFileSync } from "node:fs";
import type { SessionOptions } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { fakeOmpSession } from "./support/fake-omp";

const omp = fakeOmpSession();
const { open, logged } = omp;

const args = (): string[] => (logged("args").at(-1)?.params.args as string[] | undefined) ?? [];

const configs = (): string[] =>
  args().flatMap((arg, index, all) => (arg === "--config" ? [all[index + 1] as string] : []));

describe("oh-my-pi (OMP) trust overlays", () => {
  it("keeps project extensions and MCP off in read-only and unattended sessions", async () => {
    const variants: Partial<SessionOptions>[] = [
      { readOnly: true },
      { unattended: true },
      { autonomy: "read_only" },
    ];
    for (const extra of variants) {
      const { reader } = await open([{ stopReason: "end_turn" }], extra);
      await reader.turn("Audit");
      expect(args()).toContain("--no-extensions");
      const files = configs();
      expect(files).toHaveLength(2);
      expect(readFileSync(files[0] as string, "utf8")).toContain("bash: prompt");
      expect(readFileSync(files[1] as string, "utf8")).toContain(
        "mcp:\n  enableProjectConfig: false",
      );
    }
  });

  it("keeps project context for a normal user session, pinned only by the approval overlay", async () => {
    const { reader } = await open([{ stopReason: "end_turn" }], { autonomy: "auto" });
    await reader.turn("Hi");
    expect(args()).not.toContain("--no-extensions");
    const files = configs();
    expect(files).toHaveLength(1);
    const overlay = readFileSync(files[0] as string, "utf8");
    expect(overlay).toContain("approval:\n    bash: prompt");
    expect(overlay).not.toContain("enableProjectConfig");
  });
});
