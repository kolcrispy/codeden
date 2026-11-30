import type { ApprovalBroker } from "../approvals";
import type { ResolvedCommand } from "../util/exec";
import type { AcpToolFacts, AcpToolState } from "./items";
import type { AcpEventMapper, ThreadCtx } from "./mapper";
import type { AcpPolicy } from "./policy";
import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  AcpInitializeResult,
  AcpPermissionRequest,
  AcpPermissionResult,
  AcpSessionSetup,
  AcpToolCall,
} from "./protocol";
import type { AcpSubagents } from "./subagents";

/** What a vendor extension can reach in its session. */
export interface AcpExtensionHost {
  readonly cwd: string;
  /** Extra environment the agent runs with (`SessionOptions.env`). */
  readonly env?: Record<string, string>;
  /** The agent's own session id, once `session/new` or `session/load` answered. */
  readonly agentSessionId: string | undefined;
  readonly broker: ApprovalBroker;
  /** CodeDen's approval policy for the session (§11.2), read live as the level changes. */
  readonly policy: AcpPolicy;
  /** The session's MCP server names, for recognising MCP tool calls. */
  readonly mcpServers: readonly string[];
  /** The thread the call came from: the root's, or a subagent's child thread. */
  readonly mapper: AcpEventMapper;
  /** The session's subagent runs. */
  readonly subagents: AcpSubagents;
  /** The agent runs subagents as child sessions (it accepted the `subagents` capability). */
  readonly childSessions: boolean;
  /** The running turn's context, if a turn runs. */
  ctx(): ThreadCtx | undefined;
  /** Plan mode is on. */
  readonly planning: boolean;
  /**
   * The user approved the plan: the agent leaves plan mode for the session's level, and
   * CodeDen hears `session.updated { planMode: false }`.
   */
  exitPlanMode(): Promise<void>;
}

/** A host from the session's parts; `planning` and `childSessions` are read live. */
export function extensionHost(parts: {
  cwd: string;
  env?: Record<string, string>;
  agentSessionId: string | undefined;
  broker: ApprovalBroker;
  policy: AcpPolicy;
  mcpServers: readonly string[];
  mapper: AcpEventMapper;
  subagents: AcpSubagents;
  childSessions: () => boolean;
  planning: () => boolean;
  exitPlanMode: () => Promise<void>;
}): AcpExtensionHost {
  return {
    cwd: parts.cwd,
    ...(parts.env ? { env: parts.env } : {}),
    agentSessionId: parts.agentSessionId,
    broker: parts.broker,
    policy: parts.policy,
    mcpServers: parts.mcpServers,
    mapper: parts.mapper,
    subagents: parts.subagents,
    get childSessions() {
      return parts.childSessions();
    },
    ctx: () => parts.mapper.ctx(),
    get planning() {
      return parts.planning();
    },
    exitPlanMode: parts.exitPlanMode,
  };
}

/**
 * An agent's vendor methods beyond ACP itself (`<vendor>/<method>`), plugged into the generic
 * session. Anything not handled is refused with JSON-RPC "method not found" (requests) or
 * ignored (notifications), which agents treat as an unsupported feature.
 */
export interface AcpExtensions {
  /** Answer a vendor request. Returns undefined when this extension doesn't handle `method`. */
  request?(method: string, params: unknown, host: AcpExtensionHost): Promise<unknown> | undefined;
  /** Handle a vendor notification. */
  notification?(method: string, params: unknown, host: AcpExtensionHost): void;
  /**
   * Answer an `elicitation/create` form: an agent asks the user for structured input. Only agents
   * whose `clientCapabilities` advertise `elicitation.form` send one. Refusing a form
   * (`decline`/`cancel`) is always allowed; accepting it must answer with its content.
   */
  elicitation?(
    req: AcpElicitationRequest,
    host: AcpExtensionHost,
  ): Promise<AcpElicitationResult> | AcpElicitationResult;
  /**
   * What the agent's vendor fields (`_meta`) or its own conventions say about a tool call: the
   * MCP server and tool it calls, the folder a command runs in, or `hidden` when the extension
   * renders the call as its own item (a subagent card). Read for every `tool_call`,
   * `tool_call_update` and permission request. An MCP identity counts only for calls of kind
   * `other` (`mcpOf`): a command or an edit is judged as one whatever it reports.
   */
  toolCall?(call: AcpToolCall, host: AcpExtensionHost): AcpToolFacts | undefined;
  /**
   * Answer a permission request the agent's own way (a vendor's plan approval, say). Returns
   * undefined to leave it to CodeDen's policy (§11.2).
   */
  permission?(
    req: AcpPermissionRequest,
    call: AcpToolState,
    host: AcpExtensionHost,
  ): Promise<AcpPermissionResult> | undefined;
  /**
   * Extra `clientCapabilities` fields to advertise in `initialize` (vendor `_meta` flags), e.g.
   * the `subagents` opt-in that makes the agent run subagents as child sessions, or
   * `elicitation.form`.
   */
  clientCapabilities?: Record<string, unknown>;
}

/** How one ACP agent is driven: its command, auth method, modes and vendor extensions. */
export interface AcpAgentSpec {
  /** "Cursor": shown in errors and notices. */
  label: string;
  /** Arguments that start its ACP server, e.g. `["acp"]`. */
  args: readonly string[];
  /**
   * The login method `authenticate` runs after `initialize` (reusing the user's own login).
   * Without one, CodeDen never authenticates: the agent uses the login it already has.
   */
  authMethod?: string;
  /**
   * Checked before `authenticate` (while `initialize` runs): an error message when the
   * agent's login can't be used, so the session fails as "sign in again" instead of the agent
   * opening its own browser login, which CodeDen never starts on its own.
   */
  authGuard?: (exe: ResolvedCommand) => Promise<string | undefined>;
  /** Its mode ids: full tools, planning, and read-only (when it has them). */
  modes: { agent: string; plan?: string; readOnly?: string };
  /**
   * How a mode change goes over the wire: through the session's `mode` config option (default)
   * or `session/set_mode`. OMP advertises both and expects `session/set_mode` for plan mode.
   */
  modeSet?: "config" | "set_mode";
  /**
   * The session config option's category for reasoning effort (`thought_level` for agents that
   * expose thinking levels). Absent: the agent has no effort setting, and `configure` never
   * changes one.
   */
  effortOption?: string;
  /** The value `effort: null` (provider default) maps to, when the agent has one. */
  effortDefault?: string;
  /**
   * The vendor method that injects input into a running turn. Set only by agents that implement
   * the shared `_session/steering` extension; `ProviderSession.steer` is present when it is.
   */
  steering?: { method: string };
  /**
   * The slash command that compacts the conversation (e.g. `/compact`) and the vendor
   * notifications its progress arrives on. `ProviderSession.compact` is present when it is.
   */
  compact?: { command: string; startNotification: string; endNotification: string };
  extensions?: AcpExtensions;
  /**
   * The warning for the agent's own allow-list in the worktree, if it has one with rules: what
   * they list runs without the agent asking, so CodeDen never sees it (§11.2). Read when the
   * session starts and shown in its first turn.
   */
  allowListNotice?: (cwd: string) => string | undefined;
}

export interface AcpSessionConfig {
  executable: ResolvedCommand;
  spec: AcpAgentSpec;
  /** Folders outside the worktree where the agent keeps its own notes (OMP's memory store). */
  notesRoots?: readonly string[];
  /** The agent reported its session setup (models, modes): for the adapter's model list. */
  onSetup?: (setup: AcpSessionSetup, info: AcpInitializeResult) => void;
  startTimeoutMs?: number;
  interruptTimeoutMs?: number;
}
