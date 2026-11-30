import { randomUUID } from "node:crypto";
import {
  AGENT_ALLOW_LIST_NOTICE,
  type AgentEvent,
  type AutonomyLevel,
  ReasoningEffort,
  type RuntimeResponse,
  type SessionOptions,
  type UserInput,
} from "@codeden/contracts";
import { type ProviderSession, ProviderSessionError, type SessionConfigChange } from "../adapter";
import { ApprovalBroker } from "../approvals";
import { AsyncQueue } from "../async-queue";
import { explicitModel } from "../util/model";
import { answerPermission } from "./approvals";
import { acpMcpServers, agentCan, findOption, modelsOf, skippedNotice } from "./config";
import { exitedOutcome, failedPrompt, stopNotice, stopOutcome } from "./errors";
import { type AcpExtensionHost, type AcpSessionConfig, extensionHost } from "./extensions";
import { blockText, promptBlocks, withInstructions } from "./items";
import { AcpEventMapper } from "./mapper";
import { type AcpPolicy, policyFor } from "./policy";
import { startAgent } from "./process";
import type {
  AcpConfigOption,
  AcpElicitationRequest,
  AcpIncoming,
  AcpInitializeResult,
  AcpPermissionRequest,
  AcpPromptResult,
  AcpSessionNotification,
  AcpSessionSetup,
  AcpSteeringResult,
} from "./protocol";
import { type AcpRpc, AcpRpcError, METHOD_NOT_FOUND } from "./rpc";
import { currentMode, openOrLoad, setEffort, setMode, setModel } from "./setup";
import { AcpSubagents } from "./subagents";

/**
 * The effort an agent's config options report: one of CodeDen's own levels, or null for
 * `auto`/`off` (no fixed level). Undefined when the option is missing or names something else.
 */
function announcedEffort(
  options: readonly AcpConfigOption[],
  category: string | undefined,
): ReasoningEffort | null | undefined {
  if (!category) return undefined;
  const value = findOption(options, category)?.currentValue;
  if (typeof value !== "string") return undefined;
  const effort = ReasoningEffort.safeParse(value);
  if (effort.success) return effort.data;
  return value === "auto" || value === "off" ? null : undefined;
}

/**
 * A session on an ACP agent (§7.2): one agent process per CodeDen session, since every session
 * has its own MCP servers and role-scoped token. A new session runs `session/new` in the
 * worktree; a resumed one `session/load`s the agent's own session (the resume token) and drops
 * its replayed history. When the agent exits, the next `send()` starts it again and resumes.
 * Subagents the agent runs as child sessions are child threads (`AcpSubagents`): updates and
 * requests are routed by the ACP session id they carry.
 */
export class AcpSession implements ProviderSession {
  readonly events = new AsyncQueue<AgentEvent>();
  /** Advertised only by agents whose spec names the shared `_session/steering` method. */
  readonly steer?: (input: UserInput) => Promise<void>;
  /** Advertised only by agents whose spec names a compact command. */
  readonly compact?: () => Promise<void>;
  private readonly mapper: AcpEventMapper;
  private readonly subagents: AcpSubagents;
  private readonly broker: ApprovalBroker;
  private readonly policy: AcpPolicy;
  private readonly mcpServers: string[];
  private rpc: AcpRpc | undefined;
  private starting: Promise<AcpRpc> | undefined;
  private info: AcpInitializeResult = {};
  private acpSession: string | undefined;
  private setup: AcpSessionSetup = {};
  private closed = false;
  private turnPending = false;
  /** A `send()` still starting the agent (or switching its model): no turn or prompt yet. */
  private startingSend: StartingSend | undefined;
  private interrupted = false;
  private model: string | undefined;
  /** The model the bar reflects: CodeDen's own change, or the agent's last report. */
  private reportedModel: string | undefined;
  /** The model CodeDen is setting right now: the agent's echo of it is not news. */
  private settingModel: string | undefined;
  private nextModel: string | null | undefined;
  private effort: ReasoningEffort | undefined;
  /** The effort the agent reports it runs: CodeDen's own change is announced once, not twice. */
  private reportedEffort: ReasoningEffort | null | undefined;
  /** The effort CodeDen is setting right now: the agent's echo of it is not news. */
  private settingEffort: ReasoningEffort | null | undefined;
  private nextEffort: ReasoningEffort | null | undefined;
  private instructions: string | undefined;
  private mode: string | undefined;
  private planning: boolean;
  /** The manual compaction turn, while one runs. */
  private compacting: Compacting | undefined;
  /** The "compacting" notice of an automatic compaction in the running turn. */
  private autoCompacting: string | undefined;
  /** Steers OMP answered `promptRequired` for: they run as the next normal turn. */
  private pendingSteers: UserInput[] = [];
  /** Warnings for the next turn's transcript (a notice needs a turn to sit in). */
  private notices: Array<{ message: string; code: string }> = [];

  constructor(
    private readonly opts: SessionOptions,
    private readonly config: AcpSessionConfig,
  ) {
    const emit = (event: AgentEvent) => {
      if (
        (event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.interrupted") &&
        event.threadId === this.mapper.threadId
      ) {
        this.turnPending = false;
        if (this.compacting?.turnId === event.turnId) this.compacting = undefined;
      }
      this.events.push(event);
    };
    this.mcpServers = opts.mcpServers.map((s) => s.name);
    const tools = { cwd: opts.cwd, mcpServers: this.mcpServers };
    this.subagents = new AcpSubagents({ sessionId: opts.sessionId, emit, tools });
    const ext = config.spec.extensions;
    this.mapper = new AcpEventMapper({
      sessionId: opts.sessionId,
      emit,
      tools,
      onMode: (mode) => this.onAgentMode(mode),
      onConfigOptions: (options) => this.onConfigOptions(options),
      beforeEnd: (ok) => this.subagents.endAll(ok),
      onToolDone: (state) => this.subagents.toolDone(this.mapper, state),
      ...(ext?.toolCall
        ? { describeTool: (call) => ext.toolCall?.(call, this.host(undefined)) }
        : {}),
    });
    this.broker = new ApprovalBroker(emit);
    this.policy = policyFor(opts, config.notesRoots);
    this.planning = opts.planMode && !!config.spec.modes.plan;
    this.policy.planning = this.planning;
    this.model = explicitModel(opts.model);
    this.effort = opts.effort;
    this.acpSession = opts.resumeToken;
    if (config.spec.steering) this.steer = (input) => this.steerTurn(input);
    if (config.spec.compact) this.compact = () => this.compactNow();
  }

  /** Start the agent and open (or resume) its session. */
  async start(): Promise<void> {
    this.events.push({ type: "thread.started", thread: { id: this.mapper.threadId } });
    this.addNotice(this.config.spec.allowListNotice?.(this.opts.cwd), AGENT_ALLOW_LIST_NOTICE);
    await this.ensureAgent();
  }

  resumeToken(): string | undefined {
    return this.acpSession;
  }

  async configure(change: SessionConfigChange): Promise<void> {
    if (change.model !== undefined) this.nextModel = change.model;
    if (change.effort !== undefined) this.nextEffort = change.effort;
  }

  /** Applies from the next permission request; read-only also switches to the read-only mode. */
  async setAutonomy(level: AutonomyLevel): Promise<void> {
    this.policy.setAutonomy(level);
    if (!this.planning) await this.applyMode().catch(() => undefined);
  }

  async setPlanMode(on: boolean): Promise<void> {
    if (!this.config.spec.modes.plan) {
      throw new ProviderSessionError("unsupported", `${this.config.spec.label} has no plan mode`);
    }
    this.planning = on;
    this.policy.planning = on;
    await this.applyMode().catch(() => undefined);
  }

  async send(input: UserInput): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    const pending: StartingSend = { turnId: `turn-${randomUUID()}`, input, stopped: false };
    this.startingSend = pending;
    let prompt: ReturnType<typeof promptBlocks> | undefined;
    let rpc: AcpRpc;
    try {
      rpc = await this.ensureAgent();
      if (!pending.stopped) {
        await this.applyChanges(rpc);
        prompt = promptBlocks(
          withInstructions(input, this.instructions),
          agentCan(this.info, "images"),
        );
      }
    } catch (error) {
      // Stopped while starting: the turn already ended as interrupted, so the failure is moot.
      if (pending.stopped) return;
      if (this.startingSend === pending) this.startingSend = undefined;
      this.turnPending = false;
      throw error;
    }
    if (pending.stopped || !prompt) return;
    if (this.startingSend === pending) this.startingSend = undefined;
    this.instructions = undefined;
    this.interrupted = false;
    this.mapper.beginTurn(pending.turnId);
    this.mapper.userMessage(input);
    this.flushNotice();
    void this.runPrompt(rpc, pending.turnId, prompt);
  }

  /**
   * `session/cancel`; the prompt then ends as cancelled. Waiting requests are cancelled. A turn
   * still starting the agent ends at once, and its prompt is never sent.
   */
  async interrupt(): Promise<void> {
    this.pendingSteers = [];
    const turnId = this.mapper.currentTurnId;
    if (!turnId) {
      this.stopStartingSend();
      return;
    }
    this.interrupted = true;
    this.broker.cancelAll();
    if (this.acpSession) this.rpc?.notify("session/cancel", { sessionId: this.acpSession });
    setTimeout(() => {
      if (this.mapper.currentTurnId === turnId) this.mapper.endTurn({ type: "interrupted" });
    }, this.config.interruptTimeoutMs ?? 10_000).unref();
  }

  /**
   * Inject input into the running turn through the agent's `_session/steering` extension. When
   * no turn runs it starts a normal one. An agent that answers `promptRequired` (the turn ended
   * while the message was on its way) gets it as the next normal turn instead.
   */
  private async steerTurn(input: UserInput): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    const steering = this.config.spec.steering;
    if (!steering || this.info._meta?.steering?.supported === false)
      throw new ProviderSessionError("unsupported", `${this.config.spec.label} cannot steer turns`);
    if (!this.mapper.currentTurnId) {
      if (this.turnPending) {
        throw new ProviderSessionError(
          "no_turn",
          "The turn is still starting; send the message instead",
        );
      }
      await this.send(input);
      return;
    }
    const rpc = await this.ensureAgent();
    // OMP also routes `_meta.steering.queue: "followUp"` to its own next-turn queue; CodeDen's
    // outbox already orders messages after a turn, so a steer here is for the running turn.
    const result = await rpc.request<AcpSteeringResult>(steering.method, {
      sessionId: this.acpSession,
      prompt: promptBlocks(
        withInstructions(input, this.instructions),
        agentCan(this.info, "images"),
      ),
      _meta: { steering: { queue: "steering" } },
    });
    if (result?.outcome === "injected") {
      this.mapper.userMessage(input);
      return;
    }
    if (result?.outcome === "promptRequired") {
      this.pendingSteers.push(input);
      return;
    }
    throw new ProviderSessionError(
      "steer_failed",
      result?.reason?.trim() || `${this.config.spec.label} did not accept the message`,
      "transient",
    );
  }

  /**
   * Compact now: the agent's `/compact` command as a turn of its own, with no user message.
   * Its compaction notifications and its command output give the notices and the context left.
   */
  private async compactNow(): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    const compact = this.config.spec.compact;
    if (!compact) {
      throw new ProviderSessionError("unsupported", `${this.config.spec.label} cannot compact`);
    }
    this.turnPending = true;
    const turnId = `turn-${randomUUID()}`;
    const noticeId = `compacting-${turnId}`;
    this.compacting = { turnId, noticeId, output: [] };
    try {
      const rpc = await this.ensureAgent();
      await this.applyChanges(rpc);
      this.mapper.beginTurn(turnId);
      this.mapper.emitItem(compactingNotice(noticeId));
      void this.runCompaction(rpc, turnId, compact.command);
    } catch (error) {
      if (this.compacting?.turnId === turnId) this.compacting = undefined;
      this.turnPending = false;
      throw error;
    }
  }

  private async runCompaction(rpc: AcpRpc, turnId: string, command: string): Promise<void> {
    try {
      const result = await rpc.request<AcpPromptResult>("session/prompt", {
        sessionId: this.acpSession,
        prompt: [{ type: "text", text: command }],
      });
      if (this.mapper.currentTurnId !== turnId) return;
      this.mapper.promptUsage(result?.usage);
      this.finishCompaction(turnId, result?.stopReason);
    } catch (error) {
      if (this.mapper.currentTurnId !== turnId) return;
      const message = error instanceof Error ? error.message : String(error);
      this.finishCompaction(turnId, undefined, message);
    }
  }

  private finishCompaction(turnId: string, stopReason?: string, failure?: string): void {
    const state = this.compacting;
    if (!state || state.turnId !== turnId) return;
    const outcome = compactionOutcome(state, failure);
    if (outcome.type === "skipped") {
      this.mapper.emitItem({
        ...skippedCompactionNotice(state.noticeId),
        message: outcome.message,
      });
      this.mapper.endTurn({ type: "completed", stopReason: "end_turn" });
    } else if (outcome.type === "failed") {
      this.mapper.emitItem({
        id: state.noticeId,
        kind: "notice",
        status: "completed",
        level: "warning",
        code: "compact_failed",
        message: outcome.message,
      });
      this.mapper.endTurn({ type: "failed", code: "compact_failed", message: outcome.message });
    } else {
      if (outcome.tokensAfter !== undefined) this.mapper.setContextTokens(outcome.tokensAfter);
      this.mapper.emitItem({
        id: state.noticeId,
        kind: "notice",
        status: "completed",
        level: "info",
        code: "context_compacted",
        message: "Context compacted",
      });
      this.mapper.endTurn(
        stopReason === "cancelled"
          ? { type: "interrupted", reason: "user" }
          : { type: "completed", stopReason: stopReason ?? "end_turn" },
      );
    }
    this.compacting = undefined;
  }

  async respond(requestId: string, response: RuntimeResponse): Promise<void> {
    this.broker.respond(requestId, response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pendingSteers = [];
    this.compacting = undefined;
    this.broker.cancelAll();
    this.mapper.endTurn({ type: "interrupted" });
    this.events.close();
    await this.rpc?.close();
  }

  // ---------------------------------------------------------------- internals

  /**
   * Stop pressed while `send()` still starts the agent: the turn ends now as interrupted (with
   * the user's message, so the transcript shows what was stopped) and its prompt is never sent.
   * The agent keeps starting, for the next message.
   */
  private stopStartingSend(): void {
    const pending = this.startingSend;
    if (!pending || this.closed) return;
    this.startingSend = undefined;
    pending.stopped = true;
    this.mapper.beginTurn(pending.turnId);
    this.mapper.userMessage(pending.input);
    this.flushNotice();
    this.mapper.endTurn({ type: "interrupted" });
  }

  private async runPrompt(rpc: AcpRpc, turnId: string, prompt: unknown): Promise<void> {
    try {
      const result = await rpc.request<AcpPromptResult>("session/prompt", {
        sessionId: this.acpSession,
        prompt,
      });
      if (this.mapper.currentTurnId !== turnId) return;
      this.mapper.promptUsage(result?.usage);
      const outcome = stopOutcome(result?.stopReason, this.config.spec.label);
      const limit = stopNotice(result?.stopReason, this.config.spec.label);
      if (limit) this.mapper.notice("warning", limit, String(result?.stopReason));
      this.mapper.endTurn(
        this.interrupted && outcome.type === "completed" ? { type: "interrupted" } : outcome,
      );
    } catch (error) {
      if (this.mapper.currentTurnId !== turnId) return;
      this.mapper.endTurn(
        this.interrupted ? { type: "interrupted" } : failedPrompt(error, this.config.spec.label),
      );
    } finally {
      this.flushSteers();
    }
  }

  /** A steer OMP refused because the turn ended runs as the next normal turn. */
  private flushSteers(): void {
    if (this.closed || this.turnPending || this.mapper.currentTurnId) return;
    const next = this.pendingSteers.shift();
    if (next) void this.send(next).catch(() => undefined);
  }

  private ensureAgent(): Promise<AcpRpc> {
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    this.starting ??= this.boot().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async boot(): Promise<AcpRpc> {
    const { spec } = this.config;
    // Set once the handshake is done: an exit during it rejects `startAgent` instead.
    let started: AcpRpc | undefined;
    const { rpc, info } = await startAgent(
      this.config.executable,
      {
        onNotification: (m) => this.onNotification(m),
        onRequest: (m) => this.onRequest(m),
        onExit: (code, stderr) => {
          if (started) this.onExit(started, code, stderr);
        },
      },
      {
        args: spec.args,
        label: spec.label,
        ...(spec.authMethod ? { authMethod: spec.authMethod } : {}),
        ...(spec.authGuard
          ? {
              authGuard: () =>
                spec.authGuard?.(this.config.executable) ?? Promise.resolve(undefined),
            }
          : {}),
        ...(spec.extensions?.clientCapabilities
          ? { clientCapabilities: spec.extensions.clientCapabilities }
          : {}),
        cwd: this.opts.cwd,
        ...(this.opts.env ? { env: this.opts.env } : {}),
        ...(this.config.startTimeoutMs ? { timeoutMs: this.config.startTimeoutMs } : {}),
      },
    );
    started = rpc;
    try {
      if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
      this.rpc = rpc;
      this.info = info;
      await this.openSession(rpc);
      return rpc;
    } catch (error) {
      this.rpc = undefined;
      await rpc.close();
      throw error;
    }
  }

  /** `session/load` the resume token when the agent can; else (or when that fails) a new one. */
  private async openSession(rpc: AcpRpc): Promise<void> {
    const { label } = this.config.spec;
    const { servers, skipped } = acpMcpServers(this.opts.mcpServers, agentCan(this.info, "http"));
    this.addNotice(skippedNotice(label, skipped));
    // `session/load` replays the history first, mode and config updates included: none of it
    // is news, and a replayed mode change must not end plan mode.
    this.mapper.replaying = true;
    const opened = await openOrLoad(rpc, {
      cwd: this.opts.cwd,
      mcpServers: servers,
      ...(this.acpSession ? { resumeId: this.acpSession } : {}),
      canLoad: agentCan(this.info, "load"),
      label,
    }).finally(() => {
      this.mapper.replaying = false;
    });
    this.addNotice(opened.notice);
    this.acpSession = opened.sessionId;
    if (!opened.resumed) this.instructions = this.opts.systemPrompt?.trim() || undefined;
    this.setup = opened.setup;
    this.reportedModel = modelsOf(opened.setup)?.current;
    this.mode = currentMode(opened.setup);
    this.config.onSetup?.(opened.setup, this.info);
    await this.applyMode();
    if (this.model) {
      const setup = this.setup;
      this.setup = await this.switchModel(rpc, opened.sessionId, setup, this.model).catch(
        () => setup,
      );
    }
    if (this.effort && this.config.spec.effortOption) {
      const setup = this.setup;
      this.settingEffort = this.effort;
      try {
        this.setup = await setEffort(
          rpc,
          opened.sessionId,
          setup,
          this.config.spec.effortOption,
          this.effort,
        ).catch(() => setup);
      } finally {
        this.settingEffort = undefined;
      }
    }
    this.reportedEffort = announcedEffort(
      this.setup.configOptions ?? [],
      this.config.spec.effortOption,
    );
    const model = this.model ?? modelsOf(opened.setup)?.current;
    this.reportedModel = model;
    this.events.push({
      type: "session.updated",
      resumeToken: opened.sessionId,
      ...(model ? { model } : {}),
    });
  }

  /** Put the agent in the mode the session needs: planning, read-only, or full tools. */
  private async applyMode(): Promise<void> {
    const { modes } = this.config.spec;
    const want =
      this.planning && modes.plan
        ? modes.plan
        : this.policy.isReadOnly && modes.readOnly
          ? modes.readOnly
          : modes.agent;
    const rpc = this.rpc;
    if (!rpc || !this.acpSession || want === this.mode) return;
    const next = await setMode(rpc, this.acpSession, this.setup, want, this.config.spec.modeSet);
    if (!next) return;
    this.setup = next;
    this.mode = want;
  }

  /** Apply a queued model and/or effort change before the next prompt. */
  private async applyChanges(rpc: AcpRpc): Promise<void> {
    if (!this.acpSession) return;
    const nextModel = this.nextModel;
    this.nextModel = undefined;
    if (nextModel !== undefined) {
      const model = explicitModel(nextModel);
      // The agent may have left `this.model` for a fallback: compare with the live model, so
      // choosing the primary again asks the agent rather than being taken for a no-op.
      const live = this.reportedModel ?? this.model;
      if (model && model !== live) {
        this.setup = await this.switchModel(rpc, this.acpSession, this.setup, model);
        this.model = model;
        this.reportedModel = model;
        this.events.push({ type: "session.updated", model });
      }
    }
    const nextEffort = this.nextEffort;
    this.nextEffort = undefined;
    const category = this.config.spec.effortOption;
    if (nextEffort === undefined || !category) return;
    if (nextEffort === null) {
      const fallback = this.config.spec.effortDefault;
      if (fallback) {
        this.settingEffort = null;
        try {
          this.setup = await setEffort(rpc, this.acpSession, this.setup, category, fallback);
        } finally {
          this.settingEffort = undefined;
        }
      }
      this.effort = undefined;
      const announced = announcedEffort(this.setup.configOptions ?? [], category);
      const applied = announced === undefined ? null : announced;
      if (applied !== this.reportedEffort) {
        this.reportedEffort = applied;
        this.events.push({ type: "session.updated", effort: applied });
      }
      return;
    }
    // The agent may have left the effort CodeDen chose for a fallback model's own level: compare
    // with what it reports, so choosing that level again asks the agent rather than being a no-op.
    if (nextEffort === this.reportedEffort) return;
    this.settingEffort = nextEffort;
    try {
      this.setup = await setEffort(rpc, this.acpSession, this.setup, category, nextEffort);
    } finally {
      this.settingEffort = undefined;
    }
    this.effort = nextEffort;
    // The agent's echo was CodeDen's own change: report it once, from what the agent now runs.
    const announced = announcedEffort(this.setup.configOptions ?? [], category);
    const applied = announced === undefined ? nextEffort : announced;
    if (applied !== this.reportedEffort) {
      this.reportedEffort = applied;
      this.events.push({ type: "session.updated", effort: applied });
    }
  }

  /** `setModel`, marking its `config_option_update` echo so `applyChanges` emits once. */
  private async switchModel(
    rpc: AcpRpc,
    sessionId: string,
    setup: AcpSessionSetup,
    model: string,
  ): Promise<AcpSessionSetup> {
    this.settingModel = model;
    try {
      return await setModel(rpc, sessionId, setup, model);
    } finally {
      this.settingModel = undefined;
    }
  }

  private onAgentMode(mode: string): void {
    this.mode = mode;
    const plan = this.config.spec.modes.plan;
    if (plan && this.planning && mode !== plan) {
      this.planning = false;
      this.policy.planning = false;
      this.events.push({ type: "session.updated", planMode: false });
    }
  }

  private onConfigOptions(options: AcpConfigOption[]): void {
    this.setup = { ...this.setup, configOptions: options };
    const mode = currentMode({ configOptions: options });
    if (mode && mode !== this.mode) this.onAgentMode(mode);
    // The agent can switch models itself (OMP's retry fallback reverts later): the bar follows
    // the live model, not the one CodeDen asked for. CodeDen's own change already emits.
    const model = modelsOf({ configOptions: options })?.current;
    if (model && model !== this.reportedModel) {
      const echo = model === this.settingModel;
      this.reportedModel = model;
      if (!echo) this.events.push({ type: "session.updated", model });
    }
    // A fallback model can switch the effort as well (OMP's `thought_level`): the bar follows
    // what the agent reports. CodeDen's own change is announced once by `applyChanges`, not here
    // from the agent's echo of it.
    const effort = announcedEffort(options, this.config.spec.effortOption);
    if (effort !== undefined && effort !== this.reportedEffort && effort !== this.settingEffort) {
      this.reportedEffort = effort;
      this.events.push({ type: "session.updated", effort });
    }
    this.config.onSetup?.(this.setup, this.info);
  }

  /** The host for an extension call from the ACP session `acpSessionId` (the root or a child). */
  private host(acpSessionId: string | undefined): AcpExtensionHost {
    return extensionHost({
      cwd: this.opts.cwd,
      ...(this.opts.env ? { env: this.opts.env } : {}),
      agentSessionId: acpSessionId ?? this.acpSession,
      broker: this.broker,
      policy: this.policy,
      mcpServers: this.mcpServers,
      mapper: this.mapperOf(acpSessionId) ?? this.mapper,
      subagents: this.subagents,
      childSessions: () => agentCan(this.info, "subagents"),
      planning: () => this.planning,
      exitPlanMode: () => this.exitPlanMode(),
    });
  }

  /** The mapper for an ACP session id: the root session's, a child's, or none (unknown). */
  private mapperOf(acpSessionId: string | undefined): AcpEventMapper | undefined {
    if (!acpSessionId || acpSessionId === this.acpSession) return this.mapper;
    return this.subagents.mapperFor(acpSessionId);
  }

  /** The user approved the plan: leave plan mode for the session's level, and say so. */
  private async exitPlanMode(): Promise<void> {
    if (!this.planning) return;
    this.planning = false;
    this.policy.planning = false;
    this.events.push({ type: "session.updated", planMode: false });
    await this.applyMode().catch(() => undefined);
  }

  /**
   * Updates go to the mapper of the session they name: the root session's, or a subagent's
   * child session's. Updates of sessions CodeDen doesn't know are dropped.
   */
  private onNotification(message: AcpIncoming): void {
    const compact = this.config.spec.compact;
    if (compact && message.method === compact.startNotification) {
      this.onCompaction("start", message.params);
      return;
    }
    if (compact && message.method === compact.endNotification) {
      this.onCompaction("end", message.params);
      return;
    }
    if (message.method === "session/update") {
      const params = message.params as AcpSessionNotification | undefined;
      const mapper = params?.sessionId ? this.mapperOf(params.sessionId) : undefined;
      if (!params?.update || !mapper) return;
      // `/compact` reports itself in the conversation; CodeDen turns its output into notices
      // instead of an assistant message, and takes its token count for the context left.
      const compacting = this.compacting;
      if (
        mapper === this.mapper &&
        compacting &&
        compacting.turnId === this.mapper.currentTurnId &&
        params.update.sessionUpdate === "agent_message_chunk"
      ) {
        const text = blockText((params.update as { content?: never }).content);
        if (text) compacting.output.push(text);
        return;
      }
      if (!this.subagents.handle(params.update, mapper)) mapper.handle(params.update);
      return;
    }
    const host = this.host(sessionIdOf(message.params));
    this.config.spec.extensions?.notification?.(message.method, message.params, host);
  }

  /**
   * A compaction's progress. During a manual compaction the turn's own output decides the
   * outcome; otherwise (the agent compacting itself) the notice goes into the running turn.
   */
  private onCompaction(kind: "start" | "end", params: unknown): void {
    const event = (params ?? {}) as Record<string, unknown>;
    const manual = this.compacting;
    if (manual && manual.turnId === this.mapper.currentTurnId) {
      if (kind === "end") {
        if (event.skipped === true) manual.outcome = "skipped";
        else if (typeof event.errorMessage === "string" && event.errorMessage.trim()) {
          manual.outcome = "failed";
          manual.error = event.errorMessage.trim();
        } else manual.outcome ??= "completed";
      }
      return;
    }
    const ctx = this.mapper.ctx();
    if (!ctx) return;
    if (kind === "start") {
      if (this.autoCompacting) return;
      this.autoCompacting = `compacting-${ctx.turnId}`;
      this.mapper.emitItem(compactingNotice(this.autoCompacting));
      return;
    }
    const id = this.autoCompacting ?? `compacting-${ctx.turnId}`;
    this.autoCompacting = undefined;
    if (event.skipped === true) {
      this.mapper.emitItem({ ...skippedCompactionNotice(id), message: "Nothing to compact" });
    } else if (typeof event.errorMessage === "string" && event.errorMessage.trim()) {
      this.mapper.emitItem({
        id,
        kind: "notice",
        status: "completed",
        level: "warning",
        code: "compact_failed",
        message: `Compaction failed: ${event.errorMessage.trim()}`,
      });
    } else {
      this.mapper.emitItem({
        id,
        kind: "notice",
        status: "completed",
        level: "info",
        code: "context_compacted",
        message: "Context compacted",
      });
    }
  }

  /** Requests from a child session (permissions, vendor requests) go to its child thread. */
  private async onRequest(message: AcpIncoming): Promise<unknown> {
    const mapper = this.mapperOf(sessionIdOf(message.params)) ?? this.mapper;
    if (message.method === "session/request_permission") {
      const req = message.params as AcpPermissionRequest;
      const ext = this.config.spec.extensions;
      return answerPermission(req, {
        broker: this.broker,
        policy: this.policy,
        mapper,
        cwd: this.opts.cwd,
        mcpServers: this.mcpServers,
        ...(ext?.permission
          ? { own: (call) => ext.permission?.(req, call, this.host(sessionIdOf(req))) }
          : {}),
      });
    }
    if (message.method === "elicitation/create") {
      const ext = this.config.spec.extensions;
      if (!ext?.elicitation) {
        throw new AcpRpcError(METHOD_NOT_FOUND, "CodeDen does not support elicitation");
      }
      return ext.elicitation(
        message.params as AcpElicitationRequest,
        this.host(sessionIdOf(message.params)),
      );
    }
    const handled = this.config.spec.extensions?.request?.(
      message.method,
      message.params,
      this.host(sessionIdOf(message.params)),
    );
    if (handled) return handled;
    throw new AcpRpcError(METHOD_NOT_FOUND, `CodeDen does not support ${message.method}`);
  }

  /** Show a warning in the next turn (once, however often the agent restarts before it). */
  private addNotice(message: string | undefined, code = "provider_notice"): void {
    if (message && !this.notices.some((n) => n.message === message)) {
      this.notices.push({ message, code });
    }
  }

  private flushNotice(): void {
    const notices = this.notices;
    this.notices = [];
    for (const { message, code } of notices) this.mapper.notice("warning", message, code);
  }

  private onExit(rpc: AcpRpc, code: number | null, stderr: string): void {
    if (this.closed || rpc !== this.rpc) return;
    this.rpc = undefined;
    this.broker.cancelAll();
    this.mapper.endTurn(exitedOutcome(this.config.spec.label, code, stderr));
    this.turnPending = false;
  }
}

/** A message `send()` took while the agent was starting; `stopped` once Stop ended its turn. */
type StartingSend = { turnId: string; input: UserInput; stopped: boolean };

/** A manual compaction turn: its prompt output and the outcome its notifications reported. */
type Compacting = {
  turnId: string;
  noticeId: string;
  output: string[];
  outcome?: "completed" | "failed" | "skipped";
  error?: string;
};

/** The "compacting" notice a compaction's outcome replaces (same id). */
function compactingNotice(id: string) {
  return {
    id,
    kind: "notice" as const,
    status: "completed" as const,
    level: "info" as const,
    code: "compacting",
    message: "Compacting the conversation to free up context.",
  };
}

function skippedCompactionNotice(id: string) {
  return {
    id,
    kind: "notice" as const,
    status: "completed" as const,
    level: "info" as const,
    code: "compact_skipped",
    message: "Nothing to compact",
  };
}

/**
 * What a manual compaction did, from its command output (`Compaction complete. Tokens: …`) and
 * the notifications it sent. A no-op compaction (`Nothing to compact`, `Already compacted`) is
 * a skip, not a failure.
 */
function compactionOutcome(
  state: Compacting,
  failure?: string,
):
  | { type: "completed"; tokensAfter?: number }
  | { type: "skipped"; message: string }
  | { type: "failed"; message: string } {
  const text = state.output.join("").trim();
  const failed = /Compaction failed:\s*([\s\S]+)/i.exec(text)?.[1];
  const reason = (failure ?? state.error ?? failed)?.trim().replace(/\.$/, "");
  if (reason && /nothing to compact|already compacted/i.test(reason)) {
    return { type: "skipped", message: "Nothing to compact" };
  }
  if (state.outcome === "skipped") return { type: "skipped", message: "Nothing to compact" };
  if (reason || state.outcome === "failed") {
    return {
      type: "failed",
      message: `Compaction failed: ${reason || "OMP reported an error"}`,
    };
  }
  const tokens = /Compaction complete\.\s*Tokens:\s*([\d,]+)\s*->\s*([\d,]+)/i.exec(text);
  const after = tokens?.[2] ? Number(tokens[2].replace(/,/g, "")) : undefined;
  return {
    type: "completed",
    ...(after !== undefined && Number.isFinite(after) ? { tokensAfter: after } : {}),
  };
}

/** The ACP session id a request or notification names, if any. */
function sessionIdOf(params: unknown): string | undefined {
  const id = (params as { sessionId?: unknown } | null | undefined)?.sessionId;
  return typeof id === "string" && id ? id : undefined;
}
