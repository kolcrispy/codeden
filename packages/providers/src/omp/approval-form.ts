import { randomUUID } from "node:crypto";
import path from "node:path";
import { approvalItem, permissionLevelName } from "../acp/approvals";
import type { AcpExtensionHost } from "../acp/extensions";
import { type AcpToolState, commandOf, pathsOf } from "../acp/items";
import type {
  AcpElicitationProperty,
  AcpElicitationRequest,
  AcpElicitationResult,
  AcpElicitationSchema,
  AcpElicitationValue,
} from "../acp/protocol";
import { str } from "../util/text";
import { ompMemoryRoots } from "./memory";
import { trustedToolCommand } from "./trusted-command";

/**
 * OMP's own tool approval (§11.2). Its extension UI has no approval dialog over ACP, so
 * `requestApproval` falls back to a select whose prompt starts `Allow tool: <tool>`; CodeDen
 * reads that narrow shape as the permission ask it is and decides it with the same policy as
 * `session/request_permission`. Commands and file changes prefer the open tool call OMP
 * reported (paths, command) and a complete target in the prompt; a truncated target or a
 * command with no readable line still leaves the form to the ordinary question path. `eval` is
 * judged from the language and code it shows, the way inline code is judged elsewhere; a
 * truncated code also leaves the question path. MCP tools (`mcp__<server>_<tool>`) are judged
 * from the name alone: CodeDen's own servers run without a question, other servers follow the
 * permission level like any other MCP call. OMP runs MCP tools as commands, so a bash form whose
 * whole command is one `mcp__<server>_<tool>` invocation of a trusted server is judged as that
 * MCP call too. Delegation and OMP's session stores are judged by name; its memory tools are
 * judged as writes to their local store, and an LSP rename always asks because the form names
 * only one of the files it may rewrite. Desktop and browser control always asks, because the
 * level alone can't prove an arbitrary action safe.
 */
interface ToolApproval {
  call: AcpToolState;
  /** The `tool_call` item the prompt gates, when CodeDen saw the call. */
  toolItemId?: string;
  allow: AcpElicitationValue;
  deny: AcpElicitationValue;
  /** Why the policy must ask at every level: the tool's action can't be judged from the form. */
  unproven?: string;
}

/**
 * OMP tool names whose approval prompt CodeDen can judge, and the call kind it judges them as.
 * `other` tools are decided by name alone (Full/Auto allow, Supervised asks, read-only
 * refuses); an edit is classified from the paths the tool call or the form names, plus OMP's
 * memory store for its memory tools. `eval` is judged from its code in AcpPolicy. A tool missing
 * here is still an approval when the form carries the Approve/Deny select: it is judged from the
 * command or files the form names, else by its name alone.
 */
const APPROVAL_KINDS: Record<string, "execute" | "edit" | "delete" | "move" | "other"> = {
  bash: "execute",
  shell: "execute",
  exec: "execute",
  edit: "edit",
  write: "edit",
  delete: "delete",
  move: "move",
  eval: "execute",
  // OMP 19.1.1 reports both as `other`, but names the files they edit (Paths: / File:).
  ast_edit: "edit",
  lsp: "edit",
  // A managed skill lives outside the worktree and the form names no target: the policy asks.
  manage_skill: "edit",
  // These write OMP's memory store outside the worktree; the store is judged like temp.
  learn: "edit",
  retain: "edit",
  memory_edit: "edit",
  // Delegation and OMP's session stores change no worktree file the form could name.
  task: "other",
  todo: "other",
  context_notes: "other",
  new_context: "other",
  goal: "other",
};

/** OMP's memory tools, whose form names no target: CodeDen judges their local store. */
const MEMORY_TOOLS: Record<string, true> = { learn: true, retain: true, memory_edit: true };

/** LSP actions that rewrite files the form's one `File:` row cannot list. */
const LSP_RENAMES: Record<string, true> = { rename: true, rename_file: true };

/** Tools whose action CodeDen can't verify: always ask, even at Full and Auto. */
const UNPROVEN_TOOLS: Record<string, string> = {
  browser: "OMP asks to drive a browser; CodeDen can't verify the action",
  computer: "OMP asks to control the desktop; CodeDen can't verify the action",
  "computer.control": "OMP asks to control the desktop; CodeDen can't verify the action",
};

const APPROVAL_MESSAGE = /^Allow tool: (.+)$/;
/** OMP's names for MCP tools: `mcp__<server>_<tool>` (`__` when the tool name has `_` too). */
const MCP_TOOL = /^mcp__./;
/** OMP's labels for approving just this call; a grant ("Always Approve…") is never chosen. */
const APPROVE_ONCE: Record<string, true> = { Approve: true, "Approve Once": true };
const DENY = "Deny";
const TRUNCATED = /\[…\d+ch elided…\]$/;
/** Targets OMP resolves or rewrites before writing, so CodeDen can't judge the raw string. */
const UNSAFE_TARGET = /^(?:[a-z][a-z0-9+.-]*:\/\/|~|@|:|\\\\[?.]\\)/i;

function toolApproval(
  req: AcpElicitationRequest,
  host: AcpExtensionHost,
): ToolApproval | undefined {
  if (!host.ctx()) return undefined;
  const message = req.message ?? "";
  const tool = APPROVAL_MESSAGE.exec(message.split("\n", 1)[0]?.trim() ?? "")?.[1]?.trim();
  if (!tool) return undefined;
  const mcp = MCP_TOOL.test(tool);
  if (mcp) {
    const answers = approvalAnswers(req.requestedSchema);
    if (!answers) return undefined;
    const details = approvalDetails(message, host.cwd);
    if (!details.exact) return undefined;
    // OMP may have reported the command it runs as an `execute` call before asking; the form
    // names the MCP tool, so judge that call as the tool, not as the command.
    const named = namedApprovalCall(tool, host);
    return {
      ...named,
      call: { ...named.call, kind: "other", name: tool },
      ...answers,
    };
  }
  const unproven = Object.hasOwn(UNPROVEN_TOOLS, tool) ? UNPROVEN_TOOLS[tool] : undefined;
  if (unproven !== undefined) {
    const answers = approvalAnswers(req.requestedSchema);
    return answers ? { ...namedApprovalCall(tool, host), ...answers, unproven } : undefined;
  }
  const kind = Object.hasOwn(APPROVAL_KINDS, tool) ? APPROVAL_KINDS[tool] : undefined;
  const answers = approvalAnswers(req.requestedSchema);
  if (!answers) return undefined;
  // An `Allow tool: <name>` form with the Approve/Deny select is an approval whatever the tool:
  // one CodeDen has no mapping for is judged by the command or files the form names, else by its
  // name alone. A target the form can't show in full stays a question.
  if (kind === undefined) return nativeApproval(tool, message, answers, host);
  if (tool === "eval") {
    const details = evalDetails(message);
    return details ? { ...evalApprovalCall(details, host), ...answers } : undefined;
  }
  // These tools carry no target CodeDen classifies, so a form's payload lines can't make them
  // unreadable (a task description may itself contain a `Command:` line).
  if (kind === "other") {
    const matched = approvalCall(tool, kind, { paths: [], exact: true }, host);
    return matched ? { ...matched, ...answers } : undefined;
  }
  const details = approvalDetails(message, host.cwd);
  if (!details.exact) return undefined;
  // OMP's memory forms name no path: judge the local store the tool writes, not the tool name.
  const memory = Object.hasOwn(MEMORY_TOOLS, tool) ? ompMemoryRoots() : [];
  const matched = approvalCall(
    tool,
    kind,
    { ...details, paths: [...details.paths, ...memory] },
    host,
  );
  if (!matched) return undefined;
  // A command with no readable command line is not something the policy can judge safely.
  if (kind === "execute" && !commandOf(matched.call).trim()) return undefined;
  // OMP runs CodeDen's MCP tools as `mcp__…` commands, which the read-only allowlist refuses:
  // a form for exactly one such command is judged as the MCP tool, which runs silently.
  const toolCommand =
    kind === "execute" && details.command
      ? trustedToolCommand(details.command, (name) =>
          host.policy.isTrusted({ toolCallId: matched.call.toolCallId, name, kind: "other" }),
        )
      : undefined;
  if (toolCommand) {
    return {
      call: { toolCallId: matched.call.toolCallId, name: toolCommand, kind: "other" },
      ...answers,
    };
  }
  // A rename's workspace edit can reach files the form's one target doesn't name.
  const action = (str(matched.call.rawInput, "action") ?? details.action)?.toLowerCase();
  const lspUnproven =
    tool === "lsp" && action !== undefined && Object.hasOwn(LSP_RENAMES, action)
      ? "OMP asks for an LSP rename, which can rewrite files the form doesn't name"
      : undefined;
  return { ...matched, ...answers, ...(lspUnproven ? { unproven: lspUnproven } : {}) };
}

/**
 * An approval form for a native OMP tool CodeDen has no mapping for (`commit`, `debug`, ...):
 * judge the command or files the form names, else the tool's name alone (`opaque`, which the
 * policy decides by level). A truncated or unreadable target leaves the form a question.
 */
function nativeApproval(
  tool: string,
  message: string,
  answers: { allow: AcpElicitationValue; deny: AcpElicitationValue },
  host: AcpExtensionHost,
): ToolApproval | undefined {
  const details = approvalDetails(message, host.cwd);
  if (!details.exact) return undefined;
  if (details.command) {
    const matched = approvalCall(tool, "execute", details, host);
    if (!matched || !commandOf(matched.call).trim()) return undefined;
    return { ...matched, ...answers };
  }
  if (details.paths.length > 0) {
    const matched = approvalCall(tool, "edit", details, host);
    return matched ? { ...matched, ...answers } : undefined;
  }
  const named = namedApprovalCall(tool, host);
  return { ...named, call: { ...named.call, kind: "opaque" }, ...answers };
}

/** The call OMP's prompt names, attached to the open tool call when OMP reported it. */
function namedApprovalCall(
  tool: string,
  host: AcpExtensionHost,
): { call: AcpToolState; toolItemId?: string } {
  const open = host.mapper.openTools().filter((call) => call.name === tool);
  const picked = open.length === 1 ? open[0] : undefined;
  if (picked) {
    return { call: picked, toolItemId: host.mapper.toolItemId(picked.toolCallId) };
  }
  return {
    call: { toolCallId: `omp-approval-${randomUUID()}`, name: tool, title: tool, kind: "other" },
  };
}

interface EvalDetails {
  language?: string;
  code: string;
}

/** The language and complete code of OMP's `eval` prompt, or none when it can't be read in full. */
function evalDetails(message: string): EvalDetails | undefined {
  let language: string | undefined;
  let lines: string[] | undefined;
  for (const line of message.split("\n").slice(1)) {
    if (lines) {
      lines.push(line);
      continue;
    }
    const found = /^Language: (.*)$/.exec(line);
    if (found) {
      language = found[1]?.trim() || undefined;
      continue;
    }
    if (line === "Code:") {
      lines = [];
      continue;
    }
    // A compact summary (`Code: console.log(…) …`) doesn't carry the whole code.
    if (/^Code:/.test(line)) return undefined;
  }
  const code = lines?.join("\n").trimEnd() ?? "";
  if (!code.trim() || TRUNCATED.test(code)) return undefined;
  return { ...(language ? { language } : {}), code };
}

/** The eval call the prompt gates, attached to the open call when OMP reported the same code. */
function evalApprovalCall(
  details: EvalDetails,
  host: AcpExtensionHost,
): { call: AcpToolState; toolItemId?: string } {
  const open = host.mapper.openTools().filter((call) => call.name === "eval");
  const picked =
    open.find((call) => str(call.rawInput, "code") === details.code) ??
    (open.length === 1 ? open[0] : undefined);
  if (!picked) {
    return {
      call: {
        toolCallId: `omp-approval-${randomUUID()}`,
        name: "eval",
        kind: "execute",
        rawInput: {
          ...(details.language ? { language: details.language } : {}),
          code: details.code,
          command: details.code,
        },
      },
    };
  }
  const input = picked.rawInput;
  return {
    call: {
      ...picked,
      kind: "execute",
      rawInput: {
        ...(input && typeof input === "object" && !Array.isArray(input) ? input : {}),
        ...(details.language ? { language: details.language } : {}),
        code: details.code,
        command: details.code,
      },
    },
    toolItemId: host.mapper.toolItemId(picked.toolCallId),
  };
}

/** The allow-once and deny values of OMP's approval select, or nothing for any other form. */
function approvalAnswers(
  schema: AcpElicitationSchema | undefined,
): { allow: AcpElicitationValue; deny: AcpElicitationValue } | undefined {
  const properties = schema?.properties;
  if (!properties) return undefined;
  const names = Object.keys(properties);
  if (names.length !== 1) return undefined;
  const value = properties.value;
  if (!value) return undefined;
  if (value.type === "boolean") return { allow: true, deny: false };
  if (value.type !== "string") return undefined;
  const choices = choicesOf(value);
  const approve = choices.find((c) => Object.hasOwn(APPROVE_ONCE, c.label));
  const deny = choices.find((c) => c.label === DENY);
  if (!approve || !deny) return undefined;
  return { allow: approve.value, deny: deny.value };
}

function approvalCall(
  tool: string,
  kind: "execute" | "edit" | "delete" | "move" | "other",
  details: ApprovalDetails,
  host: AcpExtensionHost,
): { call: AcpToolState; toolItemId?: string } | undefined {
  const open = host.mapper.openTools();
  const named = open.filter((call) => call.name === tool);
  // A different tool's call is never judged from this prompt, even when it reports the same kind.
  // An `other` tool has no kind to match on, so only its own name can identify it.
  const unnamed = kind === "other" ? [] : open.filter((call) => !call.name && call.kind === kind);
  const candidates = named.length > 0 ? named : unnamed;
  const picked =
    candidates.length === 1 ? candidates[0] : disambiguate(candidates, details, host.cwd);
  if (picked) {
    return {
      call: enrich(picked, kind, tool, details, host.cwd),
      toolItemId: host.mapper.toolItemId(picked.toolCallId),
    };
  }
  const call = synthesized(kind, tool, details);
  return call ? { call } : undefined;
}

/** The candidate whose structured target the prompt names, when one of several matches. */
function disambiguate(
  candidates: AcpToolState[],
  details: ApprovalDetails,
  cwd: string,
): AcpToolState | undefined {
  if (candidates.length < 2) return undefined;
  const matched = candidates.filter((call) => {
    const known = pathsOf(call, cwd);
    if (known.some((target) => details.paths.some((named) => sameFile(target, named)))) return true;
    const command = commandOf(call).trim();
    return !!command && command === details.command;
  });
  return matched.length === 1 ? matched[0] : undefined;
}

/** The call as the policy reads it, with the prompt's own paths and command added. */
function enrich(
  call: AcpToolState,
  kind: AcpToolState["kind"],
  tool: string,
  details: ApprovalDetails,
  cwd: string,
): AcpToolState {
  const state: AcpToolState = {
    ...call,
    ...(call.name ? {} : { name: tool }),
    // OMP reports the remaining tools as `other`; the form's tool name is what classifies them.
    kind,
  };
  const paths = [...details.paths, ...rawPaths(call, cwd)];
  if (paths.length > 0) {
    state.locations = [...(state.locations ?? []), ...paths.map((file) => ({ path: file }))];
  }
  if (kind === "execute" && details.command) {
    // The prompt shows the command OMP is about to run, which may be revised after its tool_call.
    const input = state.rawInput;
    state.rawInput =
      input && typeof input === "object" && !Array.isArray(input)
        ? { ...(input as Record<string, unknown>), command: details.command }
        : { command: details.command };
  }
  return state;
}

/** Paths an edit call's raw input lists: `ast_edit`'s array, or an LSP file rename's destination. */
function rawPaths(call: AcpToolState, cwd: string): string[] {
  const input = call.rawInput as Record<string, unknown> | undefined;
  const paths = input?.paths;
  const found = Array.isArray(paths)
    ? paths.flatMap((value) =>
        typeof value === "string" && value.trim() !== "" ? [path.resolve(cwd, value)] : [],
      )
    : [];
  const destination = input?.new_name;
  if (
    call.name === "lsp" &&
    input?.action === "rename_file" &&
    typeof destination === "string" &&
    destination.trim() !== ""
  ) {
    found.push(path.resolve(cwd, destination));
  }
  return found;
}

/** A call when OMP's tool_call update hasn't reached CodeDen: the prompt's own targets, or none. */
function synthesized(
  kind: AcpToolState["kind"],
  tool: string,
  details: ApprovalDetails,
): AcpToolState | undefined {
  const toolCallId = `omp-approval-${randomUUID()}`;
  if (kind === "other") return { toolCallId, name: tool, kind, title: tool };
  if (kind === "execute") {
    return details.command
      ? {
          toolCallId,
          name: tool,
          kind,
          title: details.command,
          rawInput: { command: details.command },
        }
      : undefined;
  }
  if (details.paths.length === 0) return undefined;
  return {
    toolCallId,
    name: tool,
    kind,
    title: tool,
    locations: details.paths.map((file) => ({ path: file })),
  };
}

interface ApprovalDetails {
  paths: string[];
  command?: string;
  /** An `Action:` row (OMP's `lsp` form), when it names one. */
  action?: string;
  /** Neither a target nor the command was truncated or summarized in the prompt. */
  exact: boolean;
}

/** The targets after `Allow tool:`: `File:`/`Path:` rows, a move, or one full command line. */
function approvalDetails(message: string, cwd: string): ApprovalDetails {
  const paths: string[] = [];
  let command: string | undefined;
  let action: string | undefined;
  let exact = true;
  const add = (value: string) => {
    const target = value.trim();
    if (
      !target ||
      target === "(unknown)" ||
      target === "(missing)" ||
      TRUNCATED.test(target) ||
      UNSAFE_TARGET.test(target)
    ) {
      exact = false;
      return;
    }
    paths.push(path.resolve(cwd, target));
  };
  let payload = false;
  let sawCommand = false;
  for (const line of message.split("\n").slice(1)) {
    if (payload) break;
    // What follows a payload label is the file's content or an MCP tool's arguments, not targets.
    if (/^(?:Content|Code|Arguments):/.test(line)) {
      payload = true;
      continue;
    }
    const actionRow = /^Action: (.*)$/.exec(line);
    if (actionRow) {
      action = (actionRow[1] as string).trim() || undefined;
      continue;
    }
    const file = /^File: (.*)$/.exec(line);
    if (file) {
      add(file[1] as string);
      continue;
    }
    const target = /^Path: (.*)$/.exec(line);
    if (target) {
      add(target[1] as string);
      continue;
    }
    const move = /^Move: (.*?) → (.*)$/.exec(line);
    if (move) {
      add(move[1] as string);
      add(move[2] as string);
      continue;
    }
    // `ast_edit` lists every target on one line, separated by ", "; a shortened list asks.
    const listed = /^Paths: (.*)$/.exec(line);
    if (listed) {
      const text = (listed[1] as string).trim();
      if (!text) exact = false;
      else for (const target of text.split(/,\s+/)) add(target);
      continue;
    }
    const inline = /^Command: (.*)$/.exec(line);
    if (inline) {
      const text = (inline[1] as string).trim();
      // A line break inside the command is printed as a quoted block, whose first row is not it.
      if (!text || TRUNCATED.test(text) || (text.startsWith('"') && !text.endsWith('"'))) {
        exact = false;
      } else {
        command = text;
      }
      sawCommand = true;
      continue;
    }
    // A compound command's header and rows, or a wrapped multiline command: the full line isn't here.
    if (line.trim() === "Command:" || (sawCommand && /^\s+\S/.test(line))) exact = false;
  }
  return { paths, command, ...(action ? { action } : {}), exact };
}

function sameFile(a: string, b: string): boolean {
  const norm = (value: string) =>
    process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  return norm(a) === norm(b);
}

export async function answerToolApproval(
  req: AcpElicitationRequest,
  host: AcpExtensionHost,
): Promise<AcpElicitationResult | undefined> {
  const approval = toolApproval(req, host);
  return approval ? answerApproval(approval, host) : undefined;
}

async function answerApproval(
  approval: ToolApproval,
  host: AcpExtensionHost,
): Promise<AcpElicitationResult> {
  const ctx = host.ctx();
  if (!ctx) return { action: "cancel" };
  const { call, toolItemId, unproven } = approval;
  const decision = unproven ? host.policy.decideUnproven(call, unproven) : host.policy.decide(call);
  // CodeDen's own MCP tools run silently, like `session/request_permission`: no decision item.
  if (decision.kind === "allow" && host.policy.isTrusted(call)) {
    return { action: "accept", content: { value: approval.allow } };
  }
  // An unproven form with no call input names no action: a session grant can't be scoped.
  const sessionGrant = unproven === undefined || host.policy.canRemember(call);
  const item = approvalItem(
    call,
    decision,
    { cwd: host.cwd, mcpServers: host.mcpServers },
    toolItemId,
    sessionGrant,
  );
  if (decision.kind === "allow") {
    host.broker.record(ctx, {
      ...item,
      status: "completed",
      reason: `Allowed by the ${permissionLevelName(host.policy.level)} permission level`,
      decision: "allow_once",
      decidedBy: "policy",
    });
    return { action: "accept", content: { value: approval.allow } };
  }
  if (decision.kind === "deny") {
    host.broker.record(ctx, {
      ...item,
      status: "declined",
      reason: decision.message,
      decision: "deny",
      decidedBy: "policy",
    });
    return { action: "accept", content: { value: approval.deny } };
  }
  const response = await host.broker.request(ctx, item);
  if (response.kind === "cancel") return { action: "cancel" };
  const allowed = response.kind === "approval" && response.decision !== "deny";
  if (allowed && response.decision === "allow_session" && sessionGrant) {
    host.policy.allowForSession(call, unproven !== undefined);
  }
  return { action: "accept", content: { value: allowed ? approval.allow : approval.deny } };
}

/** The option's value and label, from `oneOf` or `enum`. */
export function choicesOf(property: AcpElicitationProperty): { value: string; label: string }[] {
  if (Array.isArray(property.oneOf)) {
    return property.oneOf
      .filter((option) => typeof option.const === "string")
      .map((option) => ({
        value: option.const,
        label: option.title?.trim() || option.const,
      }));
  }
  if (Array.isArray(property.enum)) {
    return property.enum.map((value, index) => ({
      value,
      label: property.enumNames?.[index]?.trim() || value,
    }));
  }
  return [];
}
