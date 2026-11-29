import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SubagentModelUsage, SubagentStats } from "@codeden/contracts";
import type { AcpExtensionHost } from "../acp/extensions";
import type { AcpToolFacts } from "../acp/items";
import type { AcpToolCall } from "../acp/protocol";
import type { AcpTaskReport, AcpTaskTranscript } from "../acp/subagents";
import { count, num, shorten, str } from "../util/text";

/**
 * OMP's `task` tool as a `subagent` card. OMP runs its subagents inside the same ACP session,
 * so the card comes from the parent's tool call (`rawInput` has the agent and task,
 * `rawOutput.details` has the results and usage) and its child transcript comes from OMP's own
 * session store, best effort:
 *
 *   <agent dir>/sessions/<project>/<timestamp>_<session id>.jsonl   the parent
 *   <agent dir>/sessions/<project>/<timestamp>_<session id>/<agent>.jsonl   one child
 *
 * The layout is checked against OMP 18.12.6–19.1.1. When the file is missing, unreadable or
 * larger than this reader's budget, the card still finishes with what the tool reported.
 */

const MAX_TRANSCRIPT_BYTES = 1_000_000;
const MAX_TRANSCRIPT_MESSAGES = 200;
const MAX_TRANSCRIPT_CHARS = 100_000;
const MAX_SESSION_DIRS = 500;
const MAX_SESSION_FILES = 2_000;

/** Observe a tool call: report its subagent card and hide the generic task tool row. */
export function observeOmpTask(
  call: AcpToolCall,
  host: AcpExtensionHost,
): AcpToolFacts | undefined {
  if (!isTaskCall(call)) return undefined;
  const input = taskInput(call.rawInput);
  const report: AcpTaskReport = { toolCallId: call.toolCallId, ...input };
  const done = call.status === "completed" || call.status === "failed";
  report.pending = !done;
  if (done) {
    const details = taskDetails(call.rawOutput);
    if (details) Object.assign(report, details);
    report.failed = call.status === "failed" || details?.failed === true;
    const transcript = transcriptFor(host, report);
    if (transcript) report.transcript = transcript;
  }
  return host.subagents.report(report, host.mapper, true) ? { hidden: true } : undefined;
}

/** Whether a call is OMP's `task` tool: its name, or the flat/batch input only it takes. */
export function isTaskCall(call: AcpToolCall): boolean {
  if (call.name === "task" || call.title === "task") return true;
  const input = record(call.rawInput);
  if (!input) return false;
  const batch = Array.isArray(input.tasks);
  return (typeof input.agent === "string" || batch) && (typeof input.task === "string" || batch);
}

interface TaskInput {
  agentType?: string;
  description?: string;
  prompt?: string;
}

/** The card's agent type, description and prompt from a flat or batch `task` input. */
function taskInput(raw: unknown): TaskInput {
  const input = record(raw);
  if (!input) return {};
  const tasks = Array.isArray(input.tasks) ? input.tasks.map(record).filter(isRecord) : [];
  const first = tasks[0] ?? input;
  const agents = [first, ...tasks]
    .map((task) => str(task, "agent")?.trim())
    .filter((agent): agent is string => !!agent);
  const prompt = str(first, "task")?.trim() ?? str(input, "task")?.trim();
  const name = str(first, "name")?.trim() ?? str(input, "name")?.trim();
  const agentType = [...new Set(agents)].join(", ") || "task";
  const description = name || (prompt ? shorten(prompt, 80) : undefined);
  return {
    ...(agentType ? { agentType } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

interface TaskDetails extends TaskInput {
  agentId?: string;
  summary?: string;
  failed?: boolean;
  stats?: SubagentStats;
}

/** The card's result, stats and failure from the tool call's `rawOutput.details`. */
function taskDetails(raw: unknown): TaskDetails | undefined {
  const root = record(raw);
  if (!root) return undefined;
  const details = record(root.details) ?? root;
  if (!details) return undefined;
  const results = array(details.results).map(record).filter(isRecord);
  const progress = array(details.progress).map(record).filter(isRecord);
  const outputs = results.flatMap((result) => {
    const text = str(result, "output")?.trim();
    return text ? [text] : [];
  });
  const summary = outputs.length > 0 ? cap(outputs.join("\n\n"), 8_000) : undefined;
  const failed = results.some((result) => {
    const exit = num(result, "exitCode");
    return (exit !== undefined && exit !== 0) || !!str(result, "error") || result.aborted === true;
  });
  const usage = modelUsage(results);
  const tokens = results.flatMap((result) => {
    const tokens = count(result.tokens);
    return tokens === undefined ? [] : [tokens];
  });
  const totalTokens =
    tokens.length > 0
      ? tokens.reduce((sum, value) => sum + value, 0)
      : usage.reduce(
          (sum, model) =>
            sum +
            model.inputTokens +
            model.outputTokens +
            model.cacheReadTokens +
            model.cacheWriteTokens,
          0,
        );
  const toolUses = sum(progress.map((entry) => count(entry.toolCount)));
  const durationMs =
    count(details.totalDurationMs) ??
    results.map((result) => count(result.durationMs)).find((value) => value !== undefined);
  const stats: SubagentStats = {
    ...(tokens.length > 0 || usage.length > 0 ? { totalTokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(usage.length > 0 ? { usage } : {}),
  };
  const agents = [...new Set(results.map((result) => str(result, "agent")?.trim()))].filter(
    (agent): agent is string => !!agent,
  );
  const first = results[0];
  const agentId = first ? str(first, "id")?.trim() : undefined;
  const prompt = first ? str(first, "task")?.trim() : undefined;
  const description = first ? str(first, "description")?.trim() : undefined;
  return {
    ...(agentId ? { agentId } : {}),
    ...(agents.length > 0 ? { agentType: agents.join(", ") } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(summary ? { summary } : {}),
    ...(failed ? { failed } : {}),
    ...(Object.values(stats).some((value) => value !== undefined) ? { stats } : {}),
  };
}

/** Tokens per model, from each result's usage and resolved model. */
function modelUsage(results: Record<string, unknown>[]): SubagentModelUsage[] {
  const usage: SubagentModelUsage[] = [];
  for (const result of results) {
    const raw = record(result.usage);
    if (!raw) continue;
    const inputTokens = num(raw, "input") ?? num(raw, "inputTokens") ?? 0;
    const outputTokens = num(raw, "output") ?? num(raw, "outputTokens") ?? 0;
    const cacheReadTokens = num(raw, "cacheRead") ?? num(raw, "cacheReadTokens") ?? 0;
    const cacheWriteTokens = num(raw, "cacheWrite") ?? num(raw, "cacheWriteTokens") ?? 0;
    if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) continue;
    const model = modelOf(result);
    const cost = record(raw.cost);
    const costUsd = num(raw, "costUsd") ?? num(cost, "total") ?? num(cost, "amount") ?? undefined;
    const reasoningTokens =
      num(raw, "reasoning") ?? num(raw, "reasoningTokens") ?? num(raw, "thinking");
    usage.push({
      ...(model ? { model } : {}),
      inputTokens: Math.round(inputTokens),
      outputTokens: Math.round(outputTokens),
      cacheReadTokens: Math.round(cacheReadTokens),
      cacheWriteTokens: Math.round(cacheWriteTokens),
      ...(reasoningTokens !== undefined ? { reasoningTokens: Math.round(reasoningTokens) } : {}),
      ...(costUsd !== undefined && costUsd >= 0 ? { costUsd } : {}),
    });
  }
  return usage;
}

function modelOf(result: Record<string, unknown>): string | undefined {
  const resolved = str(result, "resolvedModel")?.trim();
  if (resolved) return resolved.split(":")[0];
  const override = result.modelOverride;
  if (typeof override === "string") return override.trim() || undefined;
  if (Array.isArray(override)) return override.find((value) => typeof value === "string");
  return str(result, "model")?.trim() || undefined;
}

/** The child transcript OMP keeps next to the parent's session file, when it can be read. */
function transcriptFor(
  host: AcpExtensionHost,
  report: AcpTaskReport,
): AcpTaskTranscript[] | undefined {
  const sessionId = host.agentSessionId;
  if (!sessionId) return undefined;
  const root = rootSessionFile(sessionId, host.env);
  if (!root) return undefined;
  if (!report.agentId) return undefined;
  return readTranscript(root, report.agentId, report.prompt);
}

/** Find the parent session file by the id `session/new` returned. */
export function rootSessionFile(
  sessionId: string,
  env: Record<string, string> | undefined,
): string | undefined {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(sessionId)) return undefined;
  const agentDir =
    env?.PI_CODING_AGENT_DIR?.trim() ||
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    path.join(os.homedir(), ".omp", "agent");
  const sessions = path.join(agentDir, "sessions");
  let projects: string[];
  try {
    projects = readdirSync(sessions, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .slice(0, MAX_SESSION_DIRS)
      .map((entry) => path.join(sessions, entry.name));
  } catch {
    return undefined;
  }
  const suffixes = [`_${sessionId}.jsonl`, `${sessionId}.jsonl`];
  for (const project of projects) {
    let files: string[];
    try {
      files = readdirSync(project, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .slice(0, MAX_SESSION_FILES)
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    const found = files.find((name) => suffixes.some((suffix) => name.endsWith(suffix)));
    if (found) return path.join(project, found);
  }
  return undefined;
}

/** Read a child's session file into its assistant/user messages, best effort. */
export function readTranscript(
  root: string,
  agentId: string,
  prompt: string | undefined,
): AcpTaskTranscript[] | undefined {
  if (!root.endsWith(".jsonl")) return undefined;
  if (!agentId || path.basename(agentId) !== agentId || agentId.includes("..")) return undefined;
  const stem = root.slice(0, -6);
  const file = path.join(stem, `${agentId}.jsonl`);
  if (path.dirname(file) !== stem) return undefined;
  try {
    if (statSync(file).size > MAX_TRANSCRIPT_BYTES) return undefined;
  } catch {
    return undefined;
  }
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const wanted = normalize(prompt ?? "");
  const lines: AcpTaskTranscript[] = [];
  let chars = 0;
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    if (!message) continue;
    const role = str(message, "role");
    if (role !== "user" && role !== "assistant") continue;
    const text = messageText(message).trim();
    if (!text) continue;
    if (role === "user" && wanted && normalize(text) === wanted) continue;
    chars += text.length;
    if (chars > MAX_TRANSCRIPT_CHARS) break;
    lines.push({ role, text });
    if (lines.length >= MAX_TRANSCRIPT_MESSAGES) break;
  }
  return lines.some((line) => line.role === "assistant") ? lines : undefined;
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    const text = str(message, "text");
    return text ?? "";
  }
  return content
    .flatMap((block) => {
      const record = block as Record<string, unknown> | null;
      if (record?.type !== "text" || typeof record.text !== "string") return [];
      return [record.text];
    })
    .join("\n");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sum(values: (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length > 0 ? present.reduce((total, value) => total + value, 0) : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isRecord(value: Record<string, unknown> | undefined): value is Record<string, unknown> {
  return value !== undefined;
}
