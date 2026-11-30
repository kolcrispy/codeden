import { describe, expect, it } from "vitest";
import { detectClaude } from "../src/claude/detect";
import { executableOptions } from "../src/claude/options";
import type { ResolvedCommand } from "../src/util/exec";
import type { ExecutableLookup } from "../src/util/locate";

// Issue #12: on Windows, an npm `claude.cmd` shim that `classify` cannot unwrap to a Node
// entry point (`shell-script`) was reported as installed and supported, and opening a session
// then threw "Cannot launch ... directly" after the session (and its worktree) existed.

const SHIM = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd";

/** A `.cmd` shim with no JS entry point: the adapter's session options cannot launch it. */
const command: ResolvedCommand = { kind: "shell-script", path: SHIM };
const shim: ExecutableLookup = { command, version: "2.1.300", broken: [] };

describe("Claude detection of an npm .cmd shim", () => {
  it("refuses a shim sessions cannot launch, naming it", async () => {
    // The failure users hit at launch: the SDK is pointed at an executable, not a shell.
    expect(() => executableOptions(command)).toThrow(/Cannot launch/);

    const status = await detectClaude({ lookup: shim, timeoutMs: 2_000 });
    const named = status.issues.find((issue) => issue.message.includes(SHIM));
    expect(named?.message).toMatch(/launch/i);
  });
});
