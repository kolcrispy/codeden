import type { ApprovalAction, AutonomyLevel, SessionOptions } from "@codeden/contracts";
import { asksAtEveryLevel, mostSevere, SAFE, touchesCodeden } from "../policy/assessment";
import { inlineCodeCommands, inlineCodePaths, inlineCodeWrites } from "../policy/inline-code";
import { readOnlyCommandDenial } from "../policy/read-only";
import {
  classifyCommand,
  classifyFetch,
  classifyRead,
  classifyWrite,
  type RiskAssessment,
  type RiskContext,
} from "../policy/risk";
import { workdirRisk } from "../policy/workdir";
import { str } from "../util/text";
import { type AcpToolState, commandOf, mcpOf, pathsOf, workdirOf } from "./items";

/** What CodeDen does with one `session/request_permission`. */
export type AcpPolicyDecision =
  | { kind: "allow" }
  | { kind: "deny"; message: string }
  | { kind: "ask"; action: ApprovalAction; reason: string };

const ALLOW: AcpPolicyDecision = { kind: "allow" };

/**
 * The policy for a session's options: its level, worktree, role and MCP servers. `notesRoots`
 * are the agent's own note folders outside the worktree (OMP's memory store), writable under
 * Auto and Full like temp.
 */
export function policyFor(opts: SessionOptions, notesRoots: readonly string[] = []): AcpPolicy {
  return new AcpPolicy(
    opts.autonomy,
    {
      cwd: opts.cwd,
      extraRoots: opts.additionalDirectories,
      ...(notesRoots.length ? { notesRoots } : {}),
      ...(opts.codedenHome ? { codedenHome: opts.codedenHome } : {}),
      ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    },
    opts.readOnly ?? false,
    trustedServers(opts),
    opts.mcpServers.map((s) => s.name),
  );
}

/** CodeDen's own MCP servers, whose tools run without asking. */
export function trustedServers(opts: Pick<SessionOptions, "mcpServers">): string[] {
  return opts.mcpServers.filter((s) => s.transport === "http" && s.trusted).map((s) => s.name);
}

/** Kinds of tool call that change files. */
export const WRITE_KINDS = new Set(["edit", "delete", "move"]);

/**
 * CodeDen's approval policy for an ACP agent (§11.2). The agent asks before the tool calls its
 * own rules gate (`session/request_permission`); this decides each ask with the same classifier
 * and levels as the other providers, so a level change applies from the next ask:
 * - read_only (or a read-only role) -> edits refused, commands only when read-only
 * - supervised -> every edit and command goes to the user, plus anything risky
 * - auto       -> only risky calls go to the user
 * - full       -> only writes outside the worktree go to the user
 * While planning, edits and writing commands are refused at every level. An OMP `eval` call is
 * judged as code (its writes, reads and commands), and read-only and plan-mode sessions refuse
 * it. Tools of CodeDen's own (trusted) MCP servers never ask; other MCP and unknown tools ask
 * under supervised and are refused for read-only sessions. An OMP native tool whose approval
 * form names no command or file (`opaque`) follows the same rule, reported as a tool ask.
 */
export class AcpPolicy {
  private readonly sessionAllow = new Set<string>();
  /** Plan mode: no edits or writing commands at any level. */
  planning = false;

  constructor(
    private autonomy: AutonomyLevel,
    private readonly ctx: RiskContext,
    /** Read-only sessions (orchestrator, PMs). */
    private readonly readOnly = false,
    /** Names of MCP servers whose tools run without asking (CodeDen's own). */
    private readonly trustedServers: readonly string[] = [],
    /** Names of every MCP server the session has, to recognise MCP tool calls. */
    private readonly mcpServers: readonly string[] = [],
  ) {}

  get level(): AutonomyLevel {
    return this.autonomy;
  }

  get isReadOnly(): boolean {
    return this.readOnly || this.autonomy === "read_only";
  }

  setAutonomy(level: AutonomyLevel): void {
    this.autonomy = level;
    if (level === "read_only") this.sessionAllow.clear();
  }

  /**
   * A call to one of CodeDen's own (trusted) MCP servers: allowed silently at every level, never
   * recorded as a decision. Only calls of kind `other` can be MCP calls (`mcpOf`): a command or
   * an edit is judged as one, whatever the agent titled it.
   */
  isTrusted(call: AcpToolState): boolean {
    const mcp = mcpOf(call, this.mcpServers);
    return mcp !== undefined && this.trustedServers.includes(mcp.server);
  }

  decide(call: AcpToolState): AcpPolicyDecision {
    if (this.isTrusted(call)) return ALLOW;
    if (!this.isReadOnly && !this.planning && this.sessionAllow.has(this.key(call))) return ALLOW;
    const kind = typeof call.kind === "string" ? call.kind : "other";
    if (kind === "execute") return this.shell(call);
    if (WRITE_KINDS.has(kind)) return this.edit(call);
    // An OMP native tool whose form names no command or file: no target to classify, so the
    // level decides, as for any tool CodeDen can't judge.
    if (kind === "opaque") return this.opaque(call);
    if (kind === "read" || kind === "search") {
      return this.gate(this.firstRisk(pathsOf(call, this.ctx.cwd), classifyRead), undefined, true);
    }
    if (kind === "fetch") {
      const url = str(call.rawInput, "url");
      return url
        ? this.gate(classifyFetch(url, this.ctx))
        : this.unknown("network", "The agent asks to use the web");
    }
    if (kind === "think") return ALLOW;
    if (kind === "switch_mode") {
      if (this.isReadOnly) return { kind: "deny", message: "This session cannot change its mode." };
      // Leaving plan mode is the plan approval: the user decides it at every level.
      if (this.planning) {
        return {
          kind: "ask",
          action: "plan",
          reason: "The agent asks to leave plan mode and start",
        };
      }
      return this.unknown("other", "The agent asks to change its mode");
    }
    const mcp = mcpOf(call, this.mcpServers);
    return this.unknown(
      mcp ? "tool" : "other",
      mcp ? `The agent asks to run ${mcp.server}: ${mcp.tool}` : "The agent asks before this tool",
    );
  }

  /**
   * An OMP native tool whose approval form names neither a command nor a file (`commit`, `hub`,
   * `debug`, ...): CodeDen has nothing to classify, so the level decides. Refused while planning
   * or read-only, asks under Supervised, runs at Auto and Full; a session grant for the same
   * name is honoured by `decide`.
   */
  private opaque(call: AcpToolState): AcpPolicyDecision {
    if (this.planning && !this.isReadOnly) {
      return {
        kind: "deny",
        message:
          "Plan mode: this tool is not allowed until the plan is approved. Present the plan instead.",
      };
    }
    if (this.isReadOnly) {
      return { kind: "deny", message: `${this.readOnlyPrefix()}: this tool is not allowed.` };
    }
    if (this.autonomy === "supervised") {
      const tool = call.name?.trim() || "an unknown tool";
      return { kind: "ask", action: "tool", reason: `The agent asks to run ${tool}` };
    }
    return ALLOW;
  }

  /**
   * A call whose target CodeDen cannot judge (`computer`/`browser` control, an LSP rename):
   * the permission level never proves it safe, so it asks under Full and Auto too, and is
   * refused while planning or read-only. A session grant applies only to the same action; a
   * form that names no action keeps none.
   */
  decideUnproven(call: AcpToolState, reason: string): AcpPolicyDecision {
    if (this.isReadOnly || this.planning) {
      return {
        kind: "deny",
        message:
          this.planning && !this.isReadOnly
            ? "Plan mode: no desktop or browser actions until the plan is approved. Present the plan instead."
            : `${this.readOnlyPrefix()}: this tool is not allowed.`,
      };
    }
    if (this.canRemember(call) && this.sessionAllow.has(this.key(call, true))) return ALLOW;
    return { kind: "ask", action: "other", reason };
  }

  /**
   * Whether an unproven call's exact session grant can be pinned to its action. Without the
   * call's own input (an approval form that arrived before its `tool_call`), every action of
   * the tool would share one key, so no grant is kept.
   */
  canRemember(call: AcpToolState): boolean {
    const input = call.rawInput;
    return (
      typeof input === "object" &&
      input !== null &&
      !Array.isArray(input) &&
      Object.keys(input).length > 0
    );
  }

  /**
   * Remember an `allow_session` decision: commands (in their folder) and paths match exactly.
   * `exact` also pins an unproven call's own input, so one browser or desktop action never
   * covers another; without that input, the grant is dropped and the next action asks again.
   */
  allowForSession(call: AcpToolState, exact = false): void {
    if (exact && !this.canRemember(call)) return;
    this.sessionAllow.add(this.key(call, exact));
  }

  private shell(call: AcpToolState): AcpPolicyDecision {
    const command = commandOf(call);
    const dir = workdirOf(call, this.ctx.cwd);
    if (call.name === "eval" && (this.isReadOnly || this.planning)) {
      return { kind: "deny", message: `${this.readOnlyPrefix()}: eval code is not allowed.` };
    }
    // The folder first (#613), so an ordinary risk Full allows can't hide a run outside the worktree.
    const risk = mostSevere([
      workdirRisk([command], dir, this.ctx),
      classifyCommand(command, { ...this.ctx, dir }),
      this.evalRisk(call),
    ]);
    if (this.isReadOnly || this.planning) {
      if (touchesCodeden(risk) && this.isReadOnly) return this.credentialsDenial();
      // Agent sessions (read-only level, or planning) may run the project's checks; roles may not.
      const reason = readOnlyCommandDenial(command, { allowChecks: !this.readOnly });
      if (reason) return { kind: "deny", message: `${this.readOnlyPrefix()}: ${reason}.` };
      if (this.isReadOnly) return ALLOW;
    }
    return this.gate(risk, "command");
  }

  /**
   * What an OMP `eval` call's code may do, read from its text (`../policy/inline-code`): each
   * writing call's rooted target as a write, each path it names as a read, and each command it
   * runs as a command. A heuristic, so code it can't read still asks at Supervised and is refused
   * in read-only sessions; what it can't judge is never silently allowed.
   */
  private evalRisk(call: AcpToolState): RiskAssessment {
    if (call.name !== "eval") return SAFE;
    const code = str(call.rawInput, "code") ?? "";
    if (!code.trim()) return SAFE;
    const at = { ...this.ctx, dir: workdirOf(call, this.ctx.cwd) };
    const found: RiskAssessment[] = [];
    for (const target of inlineCodeWrites(code, true)) found.push(classifyWrite(target, at));
    for (const target of inlineCodePaths(code)) found.push(classifyRead(target, at));
    for (const command of inlineCodeCommands(code, evalBin(call))) {
      found.push(classifyCommand(command, at));
    }
    return mostSevere(found);
  }

  private edit(call: AcpToolState): AcpPolicyDecision {
    if (this.isReadOnly || this.planning) {
      return {
        kind: "deny",
        message: this.planning
          ? "Plan mode: no edits until the plan is approved. Present the plan instead."
          : this.readOnly
            ? "This session is read-only: it cannot edit files. Act through CodeDen tools instead."
            : "This session has read-only permissions: it cannot edit files, commit or push. Report what you found instead.",
      };
    }
    const paths = pathsOf(call, this.ctx.cwd);
    if (!paths.length) return this.unknown("file_change", "The agent didn't say which file");
    return this.gate(this.firstRisk(paths, classifyWrite), "file_change");
  }

  /** An ask CodeDen can't judge: refused when read-only, asked under supervised, else allowed. */
  private unknown(action: ApprovalAction, reason: string): AcpPolicyDecision {
    if (this.isReadOnly) {
      return { kind: "deny", message: `${this.readOnlyPrefix()}: this tool is not allowed.` };
    }
    if (this.autonomy === "supervised" || action === "file_change") {
      return { kind: "ask", action, reason };
    }
    return ALLOW;
  }

  private readOnlyPrefix(): string {
    if (this.planning && !this.isReadOnly) return "Plan mode";
    return this.readOnly ? "This session is read-only" : "This session has read-only permissions";
  }

  private credentialsDenial(): AcpPolicyDecision {
    return {
      kind: "deny",
      message: this.readOnly
        ? "This session is read-only: CodeDen's own home and credential files are off limits. Act through CodeDen tools instead."
        : "This session has read-only permissions: CodeDen's own home and credential files are off limits. Report what you found instead.",
    };
  }

  private firstRisk(
    targets: readonly string[],
    classify: (target: string, ctx: RiskContext) => RiskAssessment,
  ): RiskAssessment {
    return mostSevere(targets.map((target) => classify(target, this.ctx)));
  }

  /** The level's gate, the same as the other providers'. */
  private gate(
    risk: RiskAssessment,
    supervisedAction?: ApprovalAction,
    alwaysRisky = false,
  ): AcpPolicyDecision {
    const codeden = touchesCodeden(risk);
    if (codeden && this.isReadOnly) return this.credentialsDenial();
    if (this.autonomy === "supervised") {
      if (risk.risky) return { kind: "ask", action: risk.action, reason: risk.reason };
      if (supervisedAction) {
        return {
          kind: "ask",
          action: supervisedAction,
          reason: "Supervised mode: every edit and command needs approval",
        };
      }
      return ALLOW;
    }
    if (!risk.risky) return ALLOW;
    const always = alwaysRisky || asksAtEveryLevel(risk);
    if (this.autonomy === "full" && risk.action !== "outside_worktree" && !always) return ALLOW;
    return { kind: "ask", action: risk.action, reason: risk.reason };
  }

  private key(call: AcpToolState, exact = false): string {
    const kind = typeof call.kind === "string" ? call.kind : "other";
    if (kind === "execute") {
      return `execute:${workdirOf(call, this.ctx.cwd)}\n${commandOf(call)}`;
    }
    const paths = pathsOf(call, this.ctx.cwd).sort().join("\n");
    const input = exact ? JSON.stringify(call.rawInput ?? null) : "";
    return `${kind}:${call.name ?? ""}:${paths || (call.title ?? "")}${input ? `\n${input}` : ""}`;
  }
}

/** The interpreter whose inline-code rules read an `eval` call's code: JavaScript by default. */
function evalBin(call: AcpToolState): string {
  const language = str(call.rawInput, "language")?.toLowerCase() ?? "";
  if (language.startsWith("py")) return "python";
  if (language.startsWith("ruby")) return "ruby";
  if (language.startsWith("php")) return "php";
  if (language.startsWith("perl")) return "perl";
  return "node";
}
