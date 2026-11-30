import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { builtinProviders, type ProviderAdapter } from "@codeden/providers";
import { describe, expect, it } from "vitest";

/**
 * The docs that enumerate providers by hand (#47). AGENTS.md is always loaded and PMs and
 * agents answer from these guides, so a provider that ships must reach every list or readers
 * are told the wrong set.
 */
const repoFile = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

/** The built-in providers, without the scripted Fake one. */
const providers = builtinProviders();

/** How the docs name a provider, with the short names their prose uses. */
const DOC_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  omp: "OMP",
};

function name(provider: ProviderAdapter): string {
  return DOC_NAMES[provider.id] ?? provider.displayName;
}

type Capability = "liveAutonomy" | "planMode" | "readOnly";

function withCapability(capability: Capability): string[] {
  return providers.filter((provider) => provider.capabilities()[capability]).map(name);
}

function line(text: string, marker: string): string {
  const found = text.split("\n").find((l) => l.includes(marker));
  expect(found, `no line contains ${JSON.stringify(marker)}`).toBeDefined();
  return found ?? "";
}

function expectNames(text: string, names: readonly string[]): void {
  for (const providerName of names) expect.soft(text, providerName).toContain(providerName);
}

describe("provider enumerations in the docs (#47)", () => {
  it("AGENTS.md lists every adapter in the providers package", () => {
    const text = repoFile("AGENTS.md");
    expectNames(line(text, "ProviderAdapter / ProviderSession interfaces"), providers.map(name));
  });

  it("orchestration names every provider a role can run on, and the Auto fallback", () => {
    const text = repoFile("docs/orchestration.md");
    expectNames(line(text, "They're all ordinary agent sessions on"), providers.map(name));
    expectNames(line(text, "The orchestrator and PMs run **read-only**"), providers.map(name));
    const auto = line(text, "On **Auto** they take the first provider");
    expect(auto).toContain("preferred");
    expect(auto).toMatch(/any other provider the runner loaded, in the runner order/);
  });

  it("workbench follows live permission changes and plan mode on every provider that has them", () => {
    const text = repoFile("docs/workbench.md");
    expectNames(line(text, "applies from the next tool call on"), withCapability("liveAutonomy"));
    expectNames(line(text, "on providers with a plan mode"), withCapability("planMode"));
  });

  it("security names every provider for read-only, live levels and logins", () => {
    const text = repoFile("docs/security.md");
    expectNames(line(text, "They always run read-only, whatever their level"), providers.map(name));
    expectNames(
      line(text, "Read-only is offered only on providers that report"),
      withCapability("readOnly"),
    );
    expectNames(line(text, "follow it from their next tool call"), withCapability("liveAutonomy"));
    expectNames(line(text, "**Provider logins**"), providers.map(name));
  });

  it("the design intro names every provider", () => {
    const text = repoFile("docs/DESIGN.md");
    expectNames(
      line(text, "CodeDen is a local-first harness for coding agents"),
      providers.map(name),
    );
  });
});
