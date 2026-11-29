import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmpAdapter } from "../src/omp/adapter";
import {
  detectOmp,
  OMP_MIN_VERSION,
  OMP_UPGRADE_COMMAND,
  ompInstallCommand,
} from "../src/omp/detect";
import { fallbackOmpModels, parseOmpModels } from "../src/omp/models";
import { isProviderLoginFile } from "../src/policy/provider-logins";
import { pathCandidates, spawnArgs } from "../src/util/exec";
import { knownLocations } from "../src/util/known-locations";
import { clearExecutableCache } from "../src/util/locate";
import { fakeOmp } from "./support/fake-omp";

afterEach(() => {
  for (const key of ["FAKE_OMP_VERSION", "FAKE_OMP_MODELS_FAIL", "FAKE_OMP_MODELS_JSON"]) {
    delete process.env[key];
  }
  clearExecutableCache();
});

describe("OMP models", () => {
  const json = JSON.stringify({
    models: [
      {
        provider: "anthropic",
        kind: "chat",
        id: "claude-sonnet-4-5",
        selector: "anthropic/claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        reasoning: true,
        thinking: ["minimal", "low", "medium", "high"],
      },
      {
        provider: "local",
        kind: "chat",
        id: "llama-3.3-70b",
        selector: "local/llama-3.3-70b",
        contextWindow: 128_000,
        reasoning: false,
        thinking: null,
      },
      { provider: "openai", id: "gpt-5.2", reasoning: true, thinking: ["low"] },
    ],
  });

  it("parses selectors, labels, providers, context windows and thinking levels", () => {
    expect(parseOmpModels(json)).toEqual([
      {
        id: "anthropic/claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        description: "anthropic",
        efforts: ["minimal", "low", "medium", "high"],
        contextWindow: 200_000,
      },
      {
        id: "local/llama-3.3-70b",
        label: "Llama 3.3 70b",
        description: "local",
        efforts: [],
        contextWindow: 128_000,
      },
      {
        id: "openai/gpt-5.2",
        label: "Gpt 5.2",
        description: "openai",
        efforts: ["low"],
      },
    ]);
  });

  it("leaves a clear fallback when OMP is missing or its list fails", () => {
    expect(fallbackOmpModels()).toMatchObject([{ id: "default", isDefault: true }]);
    expect(fallbackOmpModels("OMP listed no models yet.")?.[0]?.description).toContain(
      "OMP listed no models yet.",
    );
  });

  it("refreshes the catalog and reports changes to listeners", async () => {
    const adapter = new OmpAdapter({ executable: fakeOmp });
    let changes = 0;
    const off = adapter.onModelsChanged(() => {
      changes += 1;
    });
    await adapter.refreshModels();
    off();
    expect(adapter.models().map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5.2",
      "local/llama-3.3-70b",
    ]);
    expect(adapter.models()[0]?.efforts).toEqual(["minimal", "low", "medium", "high"]);
    expect(changes).toBe(1);
  });

  it("keeps an honest fallback when omp models fails", async () => {
    process.env.FAKE_OMP_MODELS_FAIL = "1";
    const adapter = new OmpAdapter({ executable: fakeOmp });
    await adapter.refreshModels();
    expect(adapter.models()).toMatchObject([{ id: "default", label: "Default", isDefault: true }]);
  });
});

describe("OMP detection", () => {
  it("reports a supported install without reading OMP's login", async () => {
    const status = await detectOmp({ executable: fakeOmp });
    expect(status).toMatchObject({
      providerId: "omp",
      installed: true,
      version: "18.12.6",
      executablePath: fakeOmp.script,
      loggedIn: null,
      authMethod: null,
      supported: true,
      issues: [],
    });
  });

  it("reports an old OMP with the upgrade fix and the minimum version", async () => {
    process.env.FAKE_OMP_VERSION = "18.12.5";
    const status = await detectOmp({ executable: fakeOmp });
    expect(status.supported).toBe(false);
    expect(status.issues).toEqual([
      {
        code: "version_unsupported",
        message: "oh-my-pi (OMP) 18.12.5 is too old (needs 18.12.6+). Update it.",
        fix: { kind: "upgrade", command: OMP_UPGRADE_COMMAND },
        minVersion: OMP_MIN_VERSION,
      },
    ]);
  });

  it("reports the platform installer when nothing is installed", async () => {
    const status = await detectOmp({
      locate: { pathEnv: "", knownLocations: [], platform: "linux" },
    });
    expect(status.installed).toBe(false);
    expect(status.issues[0]).toMatchObject({
      code: "not_installed",
      fix: { kind: "install", command: ompInstallCommand("linux") },
    });
    expect(ompInstallCommand("win32")).toContain("https://omp.sh/install.ps1");
  });

  it("finds OMP's installer folders and prefers omp.exe on Windows", () => {
    const locations = knownLocations("omp", {
      platform: "win32",
      home: "C:\\Users\\me",
      env: {
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
        BUN_INSTALL: "C:\\bun",
      },
    });
    expect(locations).toEqual([
      "C:\\Users\\me\\AppData\\Local\\omp\\omp.exe",
      "C:\\Users\\me\\.local\\bin\\omp.exe",
      "C:\\bun\\bin\\omp.exe",
    ]);
    const candidates = pathCandidates("omp", {
      platform: "win32",
      pathEnv: "C:\\tools",
      pathExt: ".EXE;.CMD",
    });
    expect(candidates[0]?.toLowerCase().endsWith(".exe")).toBe(true);
    expect(candidates[1]?.toLowerCase().endsWith(".cmd")).toBe(true);
  });

  it("never launches a .cmd shim directly", () => {
    const [file, argv] = spawnArgs({ kind: "shell-script", path: "C:\\tools\\omp.cmd" }, ["acp"]);
    expect(file.toLowerCase()).toContain("cmd.exe");
    expect(argv).toContain("/c");
    expect(argv.at(-1)).toContain("omp.cmd");
  });

  it("guards OMP's credential store like the other CLIs' logins", () => {
    const home = mkdtempSync(join(tmpdir(), "codeden-omp-home-"));
    expect(isProviderLoginFile(join(home, ".omp", "agent", "agent.db"), home, {})).toBe(true);
  });

  it("refines its capabilities from initialize", async () => {
    const adapter = new OmpAdapter({ executable: fakeOmp });
    expect(adapter.capabilities()).toMatchObject({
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
    const session = await adapter.openSession({
      sessionId: "s1",
      role: "agent",
      cwd: mkdtempSync(join(tmpdir(), "codeden-omp-cap-")),
      autonomy: "auto",
      mcpServers: [],
      additionalDirectories: [],
      planMode: false,
      env: {},
    });
    try {
      expect(adapter.capabilities()).toMatchObject({ images: true, mcp: true, resume: true });
    } finally {
      await session.close();
    }
  });
});
