import type {
  ModelInfo,
  ProviderCapabilities,
  ProviderStatus,
  SessionOptions,
} from "@codeden/contracts";
import { classifyAcpError } from "../acp/errors";
import type { AcpInitializeResult } from "../acp/protocol";
import { AcpSession } from "../acp/session";
import {
  type ProviderAdapter,
  type ProviderSession,
  ProviderSessionError,
  type RefreshModelsOptions,
} from "../adapter";
import { executableFingerprint, ModelFreshness } from "../freshness";
import { ModelCatalog } from "../models";
import { type ResolvedCommand, runCommand } from "../util/exec";
import { findExecutable, type LocateOptions, runsVersion } from "../util/locate";
import {
  detectOmp,
  isSupportedOmpVersion,
  OMP_MIN_VERSION,
  OMP_UPGRADE_COMMAND,
  ompTooOldMessage,
} from "./detect";
import { ompMemoryRoots } from "./memory";
import { fallbackOmpModels, parseOmpModels } from "./models";
import { ompSessionArgs } from "./overlay";
import { OMP_AGENT, OMP_PROVIDER_ID } from "./spec";

export { OMP_PROVIDER_ID };

/**
 * Honest flags (Principle 5). Approvals and the read-only level go through OMP's permission
 * requests, decided by CodeDen's policy for every call, so autonomy changes apply live. Images
 * follow `initialize`; MCP is true once OMP reports HTTP support. Questions, plan mode,
 * compaction, steering and subagent cards are native OMP ACP extensions (form elicitation,
 * `session/set_mode plan`, `/compact`, `_session/steering`, the `task` tool); the adapter keeps
 * their policy and rendering on CodeDen's side. Fork, rollback, skills and a utility model stay
 * off.
 */
const BASE_CAPABILITIES: ProviderCapabilities = {
  resume: true,
  steer: true,
  interrupt: true,
  approvals: true,
  userQuestions: true,
  subagents: true,
  rollback: false,
  fork: false,
  images: false,
  planMode: true,
  reasoningEffort: true,
  mcp: true,
  skills: false,
  liveAutonomy: true,
  readOnly: true,
  compact: true,
};

export interface OmpAdapterOptions {
  executable?: ResolvedCommand;
  /** Where to look for the CLI (tests); default PATH, then its installer's folders. */
  locate?: LocateOptions;
  /** Max time for detection and model discovery. */
  probeTimeoutMs?: number;
  startTimeoutMs?: number;
  interruptTimeoutMs?: number;
}

/** oh-my-pi through its ACP server (`omp acp`), one process per session (§7.2). */
export class OmpAdapter implements ProviderAdapter {
  readonly id = OMP_PROVIDER_ID;
  readonly displayName = "oh-my-pi (OMP)";
  private readonly catalog = new ModelCatalog(fallbackOmpModels());
  private readonly freshness = new ModelFreshness();
  private listed = false;
  private info: AcpInitializeResult | undefined;
  private found: { command: ResolvedCommand; version: string | null } | undefined;
  private probing: Promise<void> | undefined;

  constructor(private readonly options: OmpAdapterOptions = {}) {}

  /** The CLI to run: a given copy, the one found before, or one looked up now. */
  private async executable(): Promise<
    { command: ResolvedCommand; version: string | null } | undefined
  > {
    if (this.options.executable) {
      if (this.found?.command.path === this.options.executable.path) return this.found;
      const check = await runsVersion(
        this.options.executable,
        this.options.probeTimeoutMs ?? 15_000,
      );
      this.found = {
        command: this.options.executable,
        version: check.ok ? check.version : null,
      };
      return this.found;
    }
    if (this.found) return this.found;
    const lookup = await findExecutable("omp", {
      timeoutMs: this.options.probeTimeoutMs ?? 15_000,
      minVersion: OMP_MIN_VERSION,
      ...this.options.locate,
    });
    if (!lookup.command) return undefined;
    this.found = { command: lookup.command, version: lookup.version };
    return this.found;
  }

  async detect(): Promise<ProviderStatus> {
    // A reinstall or an uninstall since the last detection: look again.
    this.found = undefined;
    return detectOmp({
      ...(this.options.executable ? { executable: this.options.executable } : {}),
      ...(this.options.locate ? { locate: this.options.locate } : {}),
      ...(this.options.probeTimeoutMs ? { timeoutMs: this.options.probeTimeoutMs } : {}),
    });
  }

  /** What OMP reported in `initialize` refines resume, images and MCP; the rest is fixed. */
  capabilities(): ProviderCapabilities {
    const caps = this.info?.agentCapabilities;
    return {
      ...BASE_CAPABILITIES,
      ...(caps
        ? {
            resume: caps.loadSession === true,
            images: caps.promptCapabilities?.image === true,
            mcp: caps.mcpCapabilities?.http === true,
          }
        : {}),
    };
  }

  models(): ModelInfo[] {
    return this.catalog.list();
  }

  onModelsChanged(listener: () => void): () => void {
    return this.catalog.subscribe(listener);
  }

  /** Ask `omp models --json` without a session or a model call. Never throws. */
  async refreshModels(opts: RefreshModelsOptions = {}): Promise<void> {
    const exe = await this.executable();
    if (!exe) return;
    if (exe.version && !isSupportedOmpVersion(exe.version)) {
      if (!this.listed) {
        this.catalog.set(fallbackOmpModels(`${ompTooOldMessage(exe.version)}; update it.`));
      }
      return;
    }
    const fingerprint = executableFingerprint(exe.command);
    if (
      opts.maxAgeMs !== undefined &&
      !this.probing &&
      this.freshness.isFresh(fingerprint, opts.maxAgeMs)
    ) {
      return;
    }
    await this.probe(exe).catch(() => undefined);
  }

  async openSession(opts: SessionOptions): Promise<ProviderSession> {
    const exe = await this.executable();
    if (!exe) {
      throw new Error("oh-my-pi (OMP) is not installed (no `omp` on PATH)");
    }
    if (exe.version && !isSupportedOmpVersion(exe.version)) {
      throw new ProviderSessionError(
        "version_unsupported",
        `${ompTooOldMessage(exe.version)}. Update it with \`${OMP_UPGRADE_COMMAND}\`.`,
        "setup",
      );
    }
    const session = new AcpSession(opts, {
      executable: exe.command,
      spec: { ...OMP_AGENT, args: ompSessionArgs(opts) },
      notesRoots: ompMemoryRoots(),
      onSetup: (_setup, info) => {
        this.info = info;
      },
      ...(this.options.startTimeoutMs ? { startTimeoutMs: this.options.startTimeoutMs } : {}),
      ...(this.options.interruptTimeoutMs
        ? { interruptTimeoutMs: this.options.interruptTimeoutMs }
        : {}),
    });
    try {
      await session.start();
    } catch (error) {
      await session.close();
      throw signInError(error);
    }
    return session;
  }

  /** One model lookup at a time; its models replace the catalog. */
  private probe(exe: { command: ResolvedCommand }): Promise<void> {
    this.probing ??= (async () => {
      const run = await runCommand(exe.command, ["models", "--json"], {
        timeoutMs: this.options.probeTimeoutMs ?? 20_000,
      });
      if (run.code !== 0) {
        if (!this.listed) {
          this.catalog.set(fallbackOmpModels("OMP's model list could not be read."));
        }
        return;
      }
      let models: ModelInfo[];
      try {
        models = parseOmpModels(run.stdout);
      } catch {
        if (!this.listed) {
          this.catalog.set(fallbackOmpModels("OMP's model list was not valid JSON."));
        }
        return;
      }
      if (models.length) {
        this.listed = true;
        this.freshness.confirm(executableFingerprint(exe.command));
        this.catalog.set(models);
      } else if (!this.listed) {
        this.catalog.set(fallbackOmpModels("OMP listed no models yet."));
      }
    })().finally(() => {
      this.probing = undefined;
    });
    return this.probing;
  }
}

/** A session that couldn't start because OMP isn't signed in says how to sign in. */
function signInError(error: unknown): unknown {
  if (classifyAcpError(error) !== "auth") return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ProviderSessionError(
    "not_logged_in",
    `oh-my-pi (OMP) is not signed in (${message.replace(/\.$/, "")}). Run \`omp login\`, then try again.`,
    "auth",
  );
}
