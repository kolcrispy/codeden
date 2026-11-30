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

/**
 * OMP's own tool approval (§11.2). Its extension UI has no approval dialog over ACP, so
 * `requestApproval` falls back to a select whose prompt starts `Allow tool: <tool>`; CodeDen
 * reads that narrow shape as the permission ask it is and decides it with the same policy as
 * `session/request_permission`. Commands and file changes prefer the open tool call OMP
 * reported (paths, command) and a complete target in the prompt, and otherwise leave the form
 * to the ordinary question path, so an unknown or truncated target still asks. `eval` is judged
 * from the language and code it shows, the way inline code is judged elsewhere; a truncated
 * code also leaves the question path. MCP tools (`mcp__<server>_<tool>`) are judged from the
 * name alone: CodeDen's own servers run without a question, other servers follow the permission
 * level like any other MCP call.
 */
interface ToolApproval {
  call: AcpToolState;
  /** The `tool_call` item the prompt gates, when CodeDen saw the call. */
  toolItemId?: string;
  allow: AcpElicitationValue;
  deny: AcpElicitationValue;
}

/** Tool names whose approval prompt CodeDen can judge as a command, code or a file change. */
const APPROVAL_KINDS: Record<string, "execute" | "edit" | "delete" | "move"> = {
  bash: "execute",
  shell: "execute",
  exec: "execute",
  edit: "edit",
  write: "edit",
  delete: "delete",
  move: "move",
  eval: "execute",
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
  if (!tool || (!Object.hasOwn(APPROVAL_KINDS, tool) && !MCP_TOOL.test(tool))) return undefined;
  const answers = approvalAnswers(req.requestedSchema);
  if (!answers) return undefined;
  if (tool === "eval") {
    const details = evalDetails(message);
    return details ? { ...evalApprovalCall(details, host), ...answers } : undefined;
  }
  const details = approvalDetails(message, host.cwd);
  if (!details.exact) return undefined;
  if (MCP_TOOL.test(tool)) {
    return { ...mcpApprovalCall(tool, host), ...answers };
  }
  const matched = approvalCall(tool, details, host);
  if (!matched) return undefined;
  const kind = matched.call.kind;
  if (kind !== "execute" && kind !== "edit" && kind !== "delete" && kind !== "move")
    return undefined;
  // A command with no readable command line is not something the policy can judge safely.
  if (kind === "execute" && !commandOf(matched.call).trim()) return undefined;
  return { ...matched, ...answers };
}

/** The MCP call OMP's prompt names, attached to the open tool call when OMP reported it. */
function mcpApprovalCall(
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
  details: ApprovalDetails,
  host: AcpExtensionHost,
): { call: AcpToolState; toolItemId?: string } | undefined {
  const kind = APPROVAL_KINDS[tool] as ToolApproval["call"]["kind"];
  const open = host.mapper.openTools();
  const named = open.filter((call) => call.name === tool);
  // A different tool's call is never judged from this prompt, even when it reports the same kind.
  const unnamed = open.filter((call) => !call.name && call.kind === kind);
  const candidates = named.length > 0 ? named : unnamed;
  const picked =
    candidates.length === 1 ? candidates[0] : disambiguate(candidates, details, host.cwd);
  if (picked) {
    return {
      call: enrich(picked, kind, tool, details),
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
): AcpToolState {
  const state: AcpToolState = {
    ...call,
    ...(call.name ? {} : { name: tool }),
    ...(call.kind ? {} : { kind }),
  };
  if (details.paths.length > 0) {
    state.locations = [
      ...(state.locations ?? []),
      ...details.paths.map((file) => ({ path: file })),
    ];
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

/** A call when OMP's tool_call update hasn't reached CodeDen: the prompt's own complete target. */
function synthesized(
  kind: AcpToolState["kind"],
  tool: string,
  details: ApprovalDetails,
): AcpToolState | undefined {
  const toolCallId = `omp-approval-${randomUUID()}`;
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
  /** Neither a target nor the command was truncated or summarized in the prompt. */
  exact: boolean;
}

/** The targets after `Allow tool:`: `File:`/`Path:` rows, a move, or one full command line. */
function approvalDetails(message: string, cwd: string): ApprovalDetails {
  const paths: string[] = [];
  let command: string | undefined;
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
  return { paths, command, exact };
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
  const { call, toolItemId } = approval;
  const decision = host.policy.decide(call);
  // CodeDen's own MCP tools run silently, like `session/request_permission`: no decision item.
  if (decision.kind === "allow" && host.policy.isTrusted(call)) {
    return { action: "accept", content: { value: approval.allow } };
  }
  const item = approvalItem(
    call,
    decision,
    { cwd: host.cwd, mcpServers: host.mcpServers },
    toolItemId,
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
  if (allowed && response.decision === "allow_session") host.policy.allowForSession(call);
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
